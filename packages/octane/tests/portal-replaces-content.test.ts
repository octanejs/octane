import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, flushSync, hydrateRoot, startTransition } from '../src/index.js';
import { renderToString } from 'octane/server';
import { mount } from './_helpers.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

interface Props {
	show: 'content' | 'portal' | 'nothing';
	target: Element | null;
	log: (entry: string) => void;
	keep: (node: Element | null) => void;
	until?: Promise<unknown>;
}

const BUILDS = [{ dev: true }, { dev: false }];

/** An element in returned JSX, and what goes around its content. */
const PLACES = {
	'beside an element': '{ return <><section>HOLE</section><u /></>; }',
	'in a list item': '{ return <ul>{[1].map((id) => <li key={id}>HOLE</li>)}</ul>; }',
	"in a template's list item": '@{ <ul>{[1].map((id) => <li key={id}>HOLE</li>)}</ul> }',
	'built by createElement': "{ return <>{createElement('p', null, VALUE)}<u /></>; }",
};

const CONTENTS = {
	'an element': { jsx: "<s ref={props.keep}>{'B'}</s>", html: '<s>B</s>' },
	text: { jsx: "'B'", html: 'B' },
	elements: { jsx: "<><s>{'B'}</s><i>{'C'}</i></>", html: '<s>B</s><i>C</i>' },
	'a list': { jsx: "['B', 'C'].map((name) => <s key={name}>{name}</s>)", html: '<s>B</s><s>C</s>' },
	'a component': { jsx: '<Plain />', html: '<s>B</s>' },
};

function load(
	build: { dev: boolean },
	place: string,
	content: string,
	mode: 'client' | 'server' = 'client',
) {
	const value = `props.show === 'portal' ? createPortal(<Count log={props.log} />, props.target) : props.show === 'content' ? ${content} : null`;
	const source = `import { createElement, createPortal, Suspense, use, useLayoutEffect, useState } from 'octane';
function Count(props) @{
 const [count, setCount] = useState(0);
 useLayoutEffect(() => {
  props.log('connect');
  return () => props.log('cleanup');
 }, []);
 <button onClick={() => setCount(count + 1)}>{\`count \${count}\`}</button>
}
function Plain() @{ <s>{'B'}</s> }
function Wait(props) @{ if (props.until) use(props.until); <span /> }
function Page(props) ${place.replace('HOLE', `{${value}}`).replace('VALUE', value)}
export function App(props) @{
 <main>
  <Page show={props.show} target={props.target} log={props.log} keep={props.keep} />
  <Suspense fallback="waits"><Wait until={props.until} /></Suspense>
 </main>
}`;
	const module = loadCompiledFixtureSource(source, {
		id: 'portal-replaces-content.tsrx',
		mode,
		compileOptions: { hmr: false, ...build },
	});
	return module['App'];
}

describe.each(BUILDS)('a portal that takes the place of other content, built with %o', (build) => {
	let target: HTMLElement;
	let other: HTMLElement;
	let log: string[];
	let props: Props;

	beforeEach(() => {
		[target, other] = [document.createElement('div'), document.createElement('div')];
		document.body.append(target, other);
		log = [];
		props = {
			show: 'content',
			target,
			log: (entry) => log.push(entry),
			keep: (node) => void log.push(node ? 'ref' : 'ref off'),
		};
	});
	afterEach(() => {
		target.remove();
		other.remove();
	});

	const inner = (root: Element) =>
		root.querySelector('section, li, p')!.innerHTML.replace(/<!--.*?-->/g, '');
	const press = () => flushSync(() => target.querySelector('button')!.click());

	describe.each(Object.entries(PLACES))('%s', (_place, place) => {
		it.each(Object.entries(CONTENTS))('removes %s and brings it back', (name, { jsx, html }) => {
			const App = load(build, place, jsx);
			const page = mount(App, props);
			try {
				expect(inner(page.container)).toBe(html);
				page.update(App, { ...props, show: 'portal' });
				expect([inner(page.container), target.textContent]).toEqual(['', 'count 0']);
				expect(log).toEqual(name === 'an element' ? ['ref', 'ref off', 'connect'] : ['connect']);
				press();

				page.update(App, { ...props, show: 'portal' });
				expect([inner(page.container), target.textContent]).toEqual(['', 'count 1']);
				page.update(App, { ...props, show: 'portal', target: other });
				expect([inner(page.container), target.textContent, other.textContent]).toEqual([
					'',
					'',
					'count 0',
				]);

				page.update(App, props);
				expect([inner(page.container), other.textContent]).toEqual([html, '']);
				page.update(App, { ...props, show: 'nothing' });
				expect(inner(page.container)).toBe('');
				page.update(App, { ...props, show: 'portal' });
				expect([inner(page.container), target.textContent]).toEqual(['', 'count 0']);
			} finally {
				page.unmount();
			}
			expect([target.childNodes.length, other.childNodes.length]).toEqual([0, 0]);
		});

		it('keeps the content while a transition waits', async () => {
			const App = load(build, place, CONTENTS['an element'].jsx);
			const page = mount(App, props);
			let open!: () => void;
			const until = new Promise<void>((resolve) => (open = resolve));
			try {
				const shown = page.container.querySelector('s');
				await act(async () =>
					startTransition(() => page.root.render(App, { ...props, show: 'portal', until })),
				);
				expect(page.container.querySelector('s')).toBe(shown);
				expect([inner(page.container), target.textContent, log]).toEqual(['<s>B</s>', '', ['ref']]);

				await act(async () => open());
				expect([inner(page.container), target.textContent]).toEqual(['', 'count 0']);
				expect(log).toEqual(['ref', 'ref off', 'connect']);
			} finally {
				page.unmount();
			}
		});

		it('removes what the server rendered', async () => {
			const container = document.createElement('div');
			const { jsx, html } = CONTENTS.elements;
			container.innerHTML = renderToString(load(build, place, jsx, 'server'), {
				...props,
				target: null,
			}).html;
			const App = load(build, place, jsx);
			let root!: ReturnType<typeof hydrateRoot>;
			await act(async () => {
				root = hydrateRoot(container, App, props);
			});
			try {
				expect(inner(container)).toBe(html);
				flushSync(() => root.render(App, { ...props, show: 'portal' }));
				expect([inner(container), target.textContent]).toEqual(['', 'count 0']);
			} finally {
				root.unmount();
			}
		});
	});

	it('leaves what another portal put into the element', () => {
		const App = load(build, PLACES['beside an element'], CONTENTS['an element'].jsx);
		const guest = loadCompiledFixtureSource(
			`import { createPortal } from 'octane';
export function Guest(props) @{ <div>{createPortal(<b>{'guest'}</b>, props.target)}</div> }`,
			{ id: 'guest.tsrx', mode: 'client', compileOptions: { hmr: false, ...build } },
		)['Guest'];
		const page = mount(App, props);
		const second = mount(guest, { target: page.container.querySelector('section') });
		try {
			expect(inner(page.container)).toBe('<s>B</s><b>guest</b>');
			page.update(App, { ...props, show: 'portal' });
			expect([inner(page.container), target.textContent]).toEqual(['<b>guest</b>', 'count 0']);
		} finally {
			second.unmount();
			page.unmount();
		}
	});
});
