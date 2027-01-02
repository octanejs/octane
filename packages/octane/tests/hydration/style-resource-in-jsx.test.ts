// `<style href precedence>` belongs in the document's head, wherever the JSX has it.
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as ServerRT from 'octane/server';
import { act, createRoot, flushSync, hydrateRoot } from '../../src/index.js';
import { resetFloatResourceState } from '../../src/internal/client.js';
import { loadCompiledFixtureSource, type CompiledFixtureModule } from '../_server-fixture.js';

const forms = [
	['tsx', (body: string, setup = '') => `{ ${setup} return ${body}; }`],
	['tsrx', (body: string, setup = '') => `{ ${setup} return ${body}; }`],
	['tsrx', (body: string, setup = '') => `@{ ${setup} ${body} }`],
] as const;
const builds = forms.flatMap(([extension, render]) =>
	[true, false].map(
		(dev) => [`${render('…')} in .${extension}, dev: ${dev}`, extension, render, dev] as const,
	),
);

const style = '<style href={id} precedence="low">.a { color: red; }</style>';
const row = `<p>${style}<b>{name}</b></p>`;
const first = { id: 'one', name: 'Ada', on: true, note: () => '/a.css' };

let container: HTMLElement;

afterEach(() => {
	container.remove();
	document.head.replaceChildren();
	resetFloatResourceState();
	vi.restoreAllMocks();
});

const sheets = () =>
	[...document.head.querySelectorAll('style')].map(
		(sheet) => `${sheet.dataset['href']}: ${sheet.textContent!.trim()}`,
	);

function compile(
	[, extension, render, dev]: (typeof builds)[number],
	body: string,
	setup = '',
	splitParts: string[] = [],
) {
	const source = [
		`import { Hydrate } from 'octane';`,
		`import { load, never } from 'octane/hydration';`,
		`const line = (id, name) => ${row};`,
		`function Box({ children }) ${render('<section>{children}</section>')}`,
		`function Slot({ content }) ${render('<section>{content}</section>')}`,
		`export function App({ id, name, on, note }) ${render(body, setup)}`,
	].join('\n');
	const id = `/virtual/style-resource-in-jsx.${extension}`;
	const runtimeModules: Record<string, CompiledFixtureModule> = {};
	const load = (mode: 'client' | 'server', file = id) =>
		loadCompiledFixtureSource(source, {
			id: file,
			mode,
			compileOptions: { dev },
			runtimeModules,
		});
	for (const path of splitParts) {
		const part = `${id}?octane-hydrate=${path}`;
		runtimeModules[part.replace('/virtual', '.')] = load('client', part);
	}
	return {
		App: load('client')['App'],
		...ServerRT.renderToString(load('server')['App'], first, { headChannel: 'separate' }),
	};
}

/** Render on the server and hydrate. Returns how to update the page. */
function hydrate(...page: Parameters<typeof compile>) {
	const { App, html, head } = compile(...page);
	document.head.innerHTML = head ?? '';
	container = document.createElement('div');
	container.innerHTML = html;
	document.body.append(container);
	const served = [...document.querySelectorAll('style, b')];

	const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
	const recovered = vi.fn();
	const root = hydrateRoot(container, App, first, { onRecoverableError: recovered });
	flushSync(() => {});
	expect(recovered).not.toHaveBeenCalled();
	expect(errors).not.toHaveBeenCalled();
	expect([...document.querySelectorAll('style, b')]).toEqual(served);
	return {
		update: (props: object) => flushSync(() => root.render(App, { ...first, ...props })),
		unmount: () => root.unmount(),
	};
}

describe.each(builds)('a style resource, %s', (...build) => {
	// Guards, which worked before this file: 'a list', <Hydrate> in a condition, and <noscript>
	// without a fragment. In `@{ … }` also 'an element', 'a fragment' and 'the children of a
	// component'.
	const places: Array<[string, string, string?]> = [
		['an element', `<main>${row}</main>`],
		['a fragment', `<>${style}<b>{name}</b></>`],
		['a condition', `<main>{on && ${row}}</main>`],
		['the end of a text in a condition', `<main>{on && <p>{name}${style}<b /></p>}</main>`],
		['a fragment in a condition', `<main>{on && <>${style}<b>{name}</b></>}</main>`],
		['a list', `<main>{[name].map((key) => <p key={key}>${style}<b>{name}</b></p>)}</main>`],
		['a list of variables', `<main>{[name].map((key) => { const label = key; return <p key={key}>${style}<b>{label}</b></p>; })}</main>`], // prettier-ignore
		['the children of a component', `<Box>${style}<b>{name}</b></Box>`],
		['a component in a condition', `<main>{on && <Box>${style}<b>{name}</b></Box>}</main>`],
		['a prop', `<Slot content={${row}} />`],
		['a variable', '<main>{line}</main>', `const line = ${row};`],
		['a function of the module', '<main>{line(id, name)}</main>'],
		['an element with a key', `<main key="main">${row}</main>`],
		['an SVG', `<main><svg><g>${style}</g></svg><b>{name}</b></main>`],
		['an SVG in a condition', `<main>{on && <svg><g>${style}</g></svg>}<b>{name}</b></main>`],
		['an element with a spread', `<main><p {...{ title: id }}>${style}</p><b>{name}</b></main>`],
		['an element with a spread in a condition', `<main>{on && <p {...{ title: id }}>${style}</p>}<b>{name}</b></main>`], // prettier-ignore
		['an element whose spread has children', `<main><p {...{ children: 'no' }}>${style}</p><b>{name}</b></main>`], // prettier-ignore
	];
	if (build[1] === 'tsrx') {
		places.push(
			['a condition in an @if', `<main>@if (on) { <div>{on && ${row}}</div> }</main>`],
			['a block in a condition', `<main>{on && <p>@{ <>${style}<b>{name}</b></> }</p>}</main>`],
			['an SVG in an @for', `<main><svg>@for (const key of [name]; key key) { <g>${style}</g> }</svg><b>{name}</b></main>`], // prettier-ignore
		);
	}

	it.each(places)('goes from %s to the head, and stays', (_name, body, setup) => {
		const page = hydrate(build, body, setup);
		expect(sheets()).toEqual(['one: .a { color: red; }']);
		expect(container.querySelector('style')).toBe(null);
		expect(container.textContent).toBe('Ada');

		page.update({ id: 'two', name: 'Bob' });
		expect(container.textContent).toBe('Bob');
		expect(sheets()).toEqual(['one: .a { color: red; }', 'two: .a { color: red; }']);

		page.update({ on: false });
		page.unmount();
		expect(sheets()).toEqual(['one: .a { color: red; }', 'two: .a { color: red; }']);
	});

	if (build[1] === 'tsrx') {
		it('has a <meta> and a <link> with values beside it', () => {
			const tags = `<meta name="id" content={id} /><link rel="stylesheet" href={id} precedence="low" />`;
			const page = hydrate(
				build,
				`<main>{on && <p>@{ <>${tags}${style}<b>{name}</b></> }</p>}</main>`,
			);
			const values = () => [
				document.head.querySelector('meta')!.getAttribute('content'),
				...[...document.head.querySelectorAll('link[rel="stylesheet"]')].map((link) =>
					link.getAttribute('href'),
				),
			];
			expect(values()).toEqual(['one', 'one']);
			page.update({ id: 'two' });
			expect(values()).toEqual(['two', 'one', 'two']);
			page.unmount();
		});
	}

	it('reads the values of a stylesheet link that stays in its place once per render', () => {
		const link = '<link rel="stylesheet" href={note()} precedence="low" disabled />';
		const block = build[1] === 'tsrx' ? `@{ <>${link}<b>{name}</b></> }` : `${link}<b>{name}</b>`;
		const warnings = vi.spyOn(console, 'error').mockImplementation(() => {});
		const { App } = compile(build, `<main>{on && <p>${block}</p>}</main>`);
		warnings.mockClear();
		container = document.createElement('div');
		const root = createRoot(container);
		const note = vi.fn(first.note);
		flushSync(() => root.render(App, { ...first, note }));
		expect(note).toHaveBeenCalledTimes(1);
		flushSync(() => root.render(App, { ...first, name: 'Bob', note }));
		expect(note).toHaveBeenCalledTimes(2);
		expect(container.querySelector('link')!.getAttribute('href')).toBe('/a.css');
		// A template block reports why the link stays. Plain JSX doesn't.
		if (build[1] === 'tsrx') expect(warnings.mock.calls.length > 0).toBe(build[3]);
		root.unmount();
	});

	it('goes from a <Hydrate> in a condition to the head', async () => {
		const body = `<main>{on && <Hydrate when={load()}>${row}</Hydrate>}</main>`;
		const page = hydrate(build, body, '', ['0']);
		const served = [...document.querySelectorAll('style, b')];
		await act(() => {});
		expect(sheets()).toEqual(['one: .a { color: red; }']);
		expect([...document.querySelectorAll('style, b')]).toEqual(served);

		page.update({ id: 'two', name: 'Bob' });
		expect(container.textContent).toBe('Bob');
		expect(sheets()).toEqual(['one: .a { color: red; }', 'two: .a { color: red; }']);
		page.unmount();
	});

	it('goes from a <Hydrate> that never wakes up to the head', async () => {
		const body = `<main>{on && <Hydrate when={never()}><div>{on && ${row}}</div></Hydrate>}</main>`;
		const page = hydrate(build, body);
		await act(() => {});
		expect(container.textContent).toBe('Ada');
		page.unmount();
		expect(sheets()).toEqual(['one: .a { color: red; }']);
	});

	// Its CSS is for pages without scripts, so it must not apply to this one.
	const fallbacks: Array<[string, string]> = [
		['an element', `<noscript>${row}</noscript>`],
		['a fragment', `<noscript><>${style}<b>{name}</b></></noscript>`],
		['a fragment in an element', `<noscript><p><>${style}<b>{name}</b></></p></noscript>`],
		['a condition', `<noscript>{on && ${row}}</noscript>`],
		['a fragment in a condition', `<noscript>{on && <>${style}<b>{name}</b></>}</noscript>`],
		['a list', `<noscript>{[name].map((key) => <p key={key}>${style}<b>{name}</b></p>)}</noscript>`], // prettier-ignore
		['the children of a component', `<noscript><Box>${style}<b>{name}</b></Box></noscript>`],
		['a prop', `<noscript><Slot content={${row}} /></noscript>`],
		['the children attribute', `<noscript children={${row}} />`],
		['a spread', `<noscript {...{ children: ${row} }} />`],
	];

	it.each(fallbacks)('does not go from %s in a <noscript> to the head', (_name, fallback) => {
		for (const body of [`<main>${fallback}</main>`, `<main>{on && ${fallback}}</main>`]) {
			const { App, html, head } = compile(build, body);
			expect(html).toContain('Ada');
			expect(head ?? '').not.toContain('<style');

			container = document.createElement('div');
			const root = createRoot(container);
			flushSync(() => root.render(App, first));
			expect(container.textContent).toBe('Ada');
			flushSync(() => root.render(App, { ...first, id: 'two', name: 'Bob' }));
			expect(container.textContent).toBe('Bob');
			expect(sheets()).toEqual([]);
			root.unmount();
		}
	});
});
