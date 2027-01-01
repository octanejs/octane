import { afterEach, describe, expect, it } from 'vitest';
import { compile } from '../src/compiler/index.js';
import { createRoot, hydrateRoot } from '../src/index.js';
import { renderToString } from '../src/server/index.js';
import { act } from './_helpers.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

// A hook without a dependency list follows every variable that it reads, also
// one that a `@switch` arm declares.

const dev = process.env['OCTANE_TEST_COMPILE_MODE'] !== 'prod';

const state = 'const [n, setN] = useState(0);';
const button = '<button onClick={() => setN(n + 1)}>add</button>';

function source(body: string, setup = '', module = ''): string {
	return `import { useCallback, useEffect, useEffectEvent, useImperativeHandle, useInsertionEffect, useLayoutEffect, useMemo, useRef, useState } from 'octane';
${module}
export function App({ kind, log }) @{
	${setup}
	<main>${body}</main>
}`;
}

const inCase = (body: string) => `@switch (kind) { @case 'a': { ${body} } }`;

// Each page logs `n` at first and again after the click, or shows it.
const pages: Record<string, string> = {
	useEffect: source(inCase(`${state} useEffect(() => { log(n); }); ${button}`)),
	useLayoutEffect: source(inCase(`${state} useLayoutEffect(() => { log(n); }); ${button}`)),
	useInsertionEffect: source(inCase(`${state} useInsertionEffect(() => { log(n); }); ${button}`)),
	useImperativeHandle: source(
		inCase(`${state} const handle = useRef(null);
			useImperativeHandle(handle, () => ({ n }));
			useEffect(() => { log(handle.current.n); }, null);
			${button}`),
	),
	useMemo: source(
		inCase(
			`${state} const text = useMemo(() => n); useEffect(() => { log(text); }, [text]); ${button}`,
		),
	),
	useCallback: source(
		inCase(
			`${state} const read = useCallback(() => n); useEffect(() => { log(read()); }, [read]); ${button}`,
		),
	),
	'a value made from the state': source(
		inCase(`${state} const value = { n }; useEffect(() => { log(value.n); }); ${button}`),
	),
	'a variable of the component and one of the arm': source(
		inCase(`${state} useEffect(() => { log(n + zero); }); ${button}`),
		'const zero = kind.length - 1;',
	),
	'a name that the component also uses': source(
		inCase(`${state} useEffect(() => { log(n); }); ${button}`),
		"const n = 'outer';",
	),
	'a name that the module also uses': source(
		inCase(`${state} useEffect(() => { log(n); }); ${button}`),
		'',
		"const n = 'outer';",
	),
	'a name that another arm also uses': source(
		`@switch (kind) {
			@case 'b': { const n = 'other'; <i>{n}</i> }
			@case 'a': { ${state} useEffect(() => { log(n); }); ${button} }
		}`,
	),
	'@default': source(
		`@switch (kind) {
			@case 'b': { <i>b</i> }
			@default: { ${state} useEffect(() => { log(n); }); ${button} }
		}`,
	),
	'@switch in @if': source(
		`@if (kind) { ${inCase(`${state} useEffect(() => { log(n); }); ${button}`)} }`,
	),
	'@if in @switch': source(
		inCase(`@if (kind) { ${state} useEffect(() => { log(n); }); ${button} }`),
	),
	'@switch in a row': source(
		`@for (const id of [1]; key id) { @switch (id) { @case 1: { ${state} useEffect(() => { log(n); }); ${button} } } }`,
	),
};

let host: HTMLElement;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(() => {
	root?.unmount();
	root = undefined;
	host?.remove();
});

function load(name: string, text: string, mode: 'client' | 'server') {
	return loadCompiledFixtureSource<{ App: any }>(text, {
		id: `switch-arm-dependencies-${name.replace(/\W+/g, '-')}.tsrx`,
		mode,
		compileOptions: { hmr: false, dev },
	}).App;
}

async function mount(name: string, text: string, hydrate: boolean): Promise<unknown[]> {
	const logged: unknown[] = [];
	const props = { kind: 'a', log: (value: unknown) => logged.push(value) };
	host = document.createElement('div');
	document.body.append(host);
	const App = load(name, text, 'client');
	if (hydrate) {
		host.innerHTML = renderToString(load(name, text, 'server'), props).html;
		const button = host.querySelector('button');
		await act(async () => {
			root = hydrateRoot(host, App, props);
		});
		expect(host.querySelector('button')).toBe(button);
	} else {
		root = createRoot(host);
		await act(async () => root!.render(App, props));
	}
	return logged;
}

const click = () => act(async () => host.querySelector('button')!.click());

describe.each([
	['rendered in the browser', false],
	['hydrated', true],
] as const)('hooks in a @switch arm, %s', (_name, hydrate) => {
	it.each(Object.entries(pages))('%s', async (name, text) => {
		const logged = await mount(name, text, hydrate);
		expect(logged).toEqual([0]);
		await click();
		expect(logged).toEqual([0, 1]);
	});

	it('does not run an effect again when nothing it reads has changed', async () => {
		const logged = await mount(
			'unchanged',
			source(
				inCase(`${state} const [fixed] = useState('fixed'); const ref = useRef('ref');
					const event = useEffectEvent(() => log(n));
					useEffect(() => { log(fixed); });
					useEffect(() => { log(ref.current); });
					useEffect(() => { event(); setN((value) => value); });
					${button}`),
			),
			hydrate,
		);
		expect(logged).toEqual(['fixed', 'ref', 0]);
		await click();
		expect(logged).toEqual(['fixed', 'ref', 0]);
	});
});

describe('Strong mode in a @switch arm', () => {
	const check = (hook: string, use: string) =>
		compile(
			`'use strong';
import { useMemo, useState } from 'octane';
export function App({ kind, zero }) @{
	<main>
		@switch (kind) {
			@case 'a': {
				const [n, setN] = useState(0);
				${hook}
				<button onClick={() => setN((value) => value + 1)}>{${use} as string}</button>
			}
		}
	</main>
}`,
			'/src/App.tsrx',
			{ mode: 'client', dev, hmr: false },
		);

	it.each([
		['OCTANE_STRONG_EXPLICIT_DEPENDENCIES', 8, 'const m = useMemo(() => n * 2, []);', 'm'],
		['OCTANE_STRONG_WRITE_ONLY_STATE', 7, '', 'kind'],
	])('reports %s at the right line', (code, line, hook, use) => {
		expect(() => check(hook, use)).toThrow(new RegExp(`App\\.tsrx:${line}:\\d+: \\[${code}\\]`));
	});

	it.each([
		['a list with every value', 'const m = useMemo(() => n * zero, [n, zero]);'],
		['a list with a field', 'const o = { n }; const m = useMemo(() => o.n * 2, [o.n]);'],
		['no list', 'const m = useMemo(() => n * zero);'],
	])('accepts %s', (_name, hook) => {
		expect(() => check(hook, 'm')).not.toThrow();
	});
});
