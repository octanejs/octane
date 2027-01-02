// A function as the child of a boundary may return what it renders, as it may in
// an element or in a component's `{children}`. An integration's `rootBoundary`
// passes the whole page that way.
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as ServerRT from 'octane/server';
import { createRoot, flushSync, hydrateRoot, type Root } from '../src/index.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

interface Props {
	name?: string;
	view?: number;
}
type Fixture = { App: any; log?: string[] };

let container: HTMLElement;
let root: Root | undefined;
const recovered = vi.fn();

function load(source: string, extension: string, dev: boolean, mode: 'client' | 'server') {
	return loadCompiledFixtureSource<Fixture>(source, {
		id: `/virtual/boundary-function-children.${extension}`,
		mode,
		compileOptions: { dev },
	});
}

/** Mount or hydrate the page. Its first input then holds typed text. */
function start(source: string, extension: string, dev: boolean, hydrate: boolean, props: Props) {
	const client = load(source, extension, dev, 'client');
	container = document.createElement('div');
	document.body.append(container);
	vi.spyOn(console, 'error').mockImplementation((...args) => recovered(...args));
	let input: HTMLInputElement | null = null;
	if (hydrate) {
		const server = load(source, extension, dev, 'server');
		container.innerHTML = ServerRT.renderToString(server.App, props).html;
		input = container.querySelector('input');
		root = hydrateRoot(container, client.App, props, { onRecoverableError: recovered });
	} else {
		root = createRoot(container);
		root.render(client.App, props);
	}
	flushSync(() => {});
	input ??= container.querySelector('input');
	if (input) input.value = 'typed';
	return {
		input,
		log: client.log,
		update: (next: Props) => flushSync(() => root!.render(client.App, next)),
	};
}

afterEach(() => {
	flushSync(() => root?.unmount());
	root = undefined;
	container.remove();
	vi.restoreAllMocks();
	recovered.mockReset();
});

describe.each([
	['tsrx', true],
	['tsrx', false],
	['tsx', true],
	['tsx', false],
] as const)('a function child in .%s, dev: %s', (extension, dev) => {
	const parents: [string, string][] = [
		['Suspense', 'fallback="wait"'],
		['ErrorBoundary', 'fallback="failed"'],
		['Hydrate', 'when={load()} split={false}'],
		['ViewTransition', ''],
	];
	const children = {
		'an element': '<b>{props.name}<input /></b>',
		'a component': '<Field name={props.name} />',
		'a list': '[<b key="1">{props.name}<input /></b>]',
		'an element or nothing': 'props.name === "Cleo" ? null : <b>{props.name}<input /></b>',
	};

	it.each(parents)('renders and updates what it returns in <%s>', (parent, attributes) => {
		for (const child of Object.values(children)) {
			for (const hydrate of [false, true]) {
				const any = extension === 'tsx' ? ': any' : '';
				const { input, update } = start(
					`import { ErrorBoundary, Hydrate, Suspense, ViewTransition } from 'octane';
					import { load } from 'octane/hydration';
					function Field({ name }${any}) { return <b>{name}<input /></b>; }
					export function App(props${any}) {
						return <main><${parent} ${attributes}>{() => ${child}}</${parent}></main>;
					}`,
					extension,
					dev,
					hydrate,
					{ name: 'Ada' },
				);
				expect(container.textContent).toBe('Ada');
				update({ name: 'Bob' });
				expect(container.textContent).toBe('Bob');
				expect(container.querySelector('input')).toBe(input);
				expect(input!.value).toBe('typed');
				expect(recovered).not.toHaveBeenCalled();
				if (child.includes('null')) {
					update({ name: 'Cleo' });
					expect(container.querySelector('b')).toBeNull();
					update({ name: 'Dan' });
					expect(container.textContent).toBe('Dan');
				}
				flushSync(() => root!.unmount());
				expect(container.textContent).toBe('');
				container.remove();
			}
		}
	});

	it.each(parents)('comes and goes between neighbors and in rows in <%s>', (parent, attributes) => {
		for (const [other, text] of [
			['null', ''],
			['<i>none</i>', 'none'],
		]) {
			for (const hydrate of [false, true]) {
				const any = extension === 'tsx' ? ': any' : '';
				const child = `<${parent} ${attributes}>
					{props.name === 'off' ? ${other} : () => <Field name={props.name} />}
				</${parent}>`;
				const { update } = start(
					`import { ErrorBoundary, Hydrate, Suspense, ViewTransition } from 'octane';
					import { load } from 'octane/hydration';
					function Field({ name }${any}) { return <b>{name}</b>; }
					export function App(props${any}) {
						return <main>
							<u>before </u>${child}<u> after</u>
							<ul>{['x', 'y'].map((row) => <li key={row}>{row}${child}</li>)}</ul>
						</main>;
					}`,
					extension,
					dev,
					hydrate,
					{ name: 'Ada' },
				);
				for (const name of ['Ada', 'off', 'Bob', 'off', 'Cleo']) {
					update({ name });
					const shown = name === 'off' ? text : name;
					expect(container.textContent).toBe(`before ${shown} afterx${shown}y${shown}`);
				}
				expect(recovered).not.toHaveBeenCalled();
				flushSync(() => root!.unmount());
				expect(container.textContent).toBe('');
				container.remove();
			}
		}
	});
});

describe.each([true, false])('a page below boundaries that are called directly, dev: %s', (dev) => {
	const hooks = `
		const [id] = useState(() => 'state');
		useEffect(() => { log.push('on ' + id); return () => { log.push('off ' + id); }; }, []);`;
	const pages = {
		'returned JSX': `function Page({ name, view }) { ${hooks}
			if (view === 0) return null;
			if (view === 1) return <main><input />{name}</main>;
			if (view === 2) return 'text';
			if (view === 3) return <Field name={name} />;
			if (view === 4) return [<i key="a">{name}</i>, <i key="b">b</i>];
			if (view === 5) return '';
			if (view === 6) return false;
			return <>{name}<input /></>;
		}`,
		'a guard before the body': `function Page({ name, view }) @{ ${hooks}
			if (view === 0) return null;
			if (view === 2) return <p>early</p>;
			if (view === 3) return <Field name={name} />;
			<main><input />{name}@if (view === 1) { <b>one</b> } @else { <s>other</s> }</main>
		}`,
		'a body': `function Page({ name, view }) @{ ${hooks}
			<main><input />{name}@if (view === 1) { <b>one</b> } @else { <s>other</s> }</main>
		}`,
		'a wrapper': `function Pass({ children }) { return children; }
		function Page({ name, view }) { ${hooks}
			return <Pass><main><input />@if (view > 2) { <b>{name}</b> }</main></Pass>;
		}`,
	};
	const boundary = (type: string, child: string, scope: string) =>
		`${type}({ fallback: 'fallback', children: (_props, childScope) => ${child} }, ${scope})`;
	const page = 'Page(props, childScope)';
	const roots = {
		Suspense: boundary('Suspense', page, 'scope'),
		ErrorBoundary: boundary('ErrorBoundary', page, 'scope'),
		'ErrorBoundary in Suspense': boundary(
			'Suspense',
			boundary('ErrorBoundary', page, 'childScope'),
			'scope',
		),
	};
	const sequences = [
		[1, 1, 1],
		[1, 3, 1, 4, 7, 5, 1],
		[0, 1, 0, 2, 3, 3],
		[6, 1, 6, 7, 2],
		[3, 3, 1, 5, 4],
	];

	/** Every state of the page: its content, its first input, its effects. */
	function trace(pageSource: string, call: string, hydrate: boolean, views: number[]) {
		const { input, log, update } = start(
			`import { ErrorBoundary, Suspense, useEffect, useState } from 'octane';
			export const log = [];
			function Field({ name }) { return <em><input />{name}</em>; }
			${pageSource}
			export function App(props, scope) { return ${call}; }`,
			'tsrx',
			dev,
			hydrate,
			{ name: 'n0', view: views[0] },
		);
		let previous = input;
		const states: string[] = [];
		const record = () => {
			const current = container.querySelector('input');
			states.push(
				[
					container.innerHTML.replace(/<!--.*?-->/g, ''),
					current === previous ? 'same input ' + current?.value : 'another input',
					...log!.splice(0),
				].join(' | '),
			);
			previous = current;
			if (current) current.value = 'typed';
		};
		record();
		views.slice(1).forEach((view, index) => {
			update({ name: 'n' + (index + 1), view });
			record();
		});
		flushSync(() => root!.unmount());
		states.push(container.textContent + log!.splice(0).join());
		container.remove();
		expect(recovered).not.toHaveBeenCalled();
		return states;
	}

	it.each(Object.entries(roots))('behaves as without a boundary in %s', (_name, call) => {
		for (const source of Object.values(pages)) {
			for (const views of sequences) {
				for (const hydrate of [false, true]) {
					expect(trace(source, call, hydrate, views)).toEqual(
						trace(source, 'Page(props, scope)', hydrate, views),
					);
				}
			}
		}
	});

	it.each(Object.entries(roots))(
		'keeps what a function drew before it returns in %s',
		(_name, call) => {
			for (const value of ['undefined', 'null', 'false', "''"]) {
				const { input, update } = start(
					`import { ErrorBoundary, Suspense } from 'octane';
				function Body({ name }) @{ <main><input />{name}</main> }
				function Page(props, scope) { Body(props, scope); return ${value}; }
				export function App(props, scope) { return ${call}; }`,
					'tsrx',
					dev,
					false,
					{ name: 'Ada' },
				);
				for (const name of ['Bob', 'Cleo']) {
					update({ name });
					expect(container.textContent).toBe(name);
					expect(container.querySelector('input')).toBe(input);
					expect(input!.value).toBe('typed');
				}
				flushSync(() => root!.unmount());
				container.remove();
			}
		},
	);

	it('says in development how to write a function that calls a component and returns JSX', () => {
		const { update } = start(
			`import { Suspense } from 'octane';
			function Title({ name }) @{ <h1>{name}</h1> }
			function Page(props, scope) { return props.name === 'Ada' ? Title(props, scope) : <b>{props.name}</b>; }
			export function App(props, scope) { return ${roots.Suspense}; }`,
			'tsrx',
			dev,
			false,
			{ name: 'Ada' },
		);
		expect(container.textContent).toBe('Ada');
		expect(recovered).not.toHaveBeenCalled();
		update({ name: 'Bob' });
		expect(recovered).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining('Return the component as JSX instead'),
		);
	});
});
