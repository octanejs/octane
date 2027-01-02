import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, flushSync, hydrateRoot } from '../../src/index.js';
import { renderToString } from 'octane/server';
import * as signals from 'octane/signals';
import { loadCompiledFixtureSource } from '../_server-fixture.js';

// A call or a property read that a component gets as a child belongs to the scope that
// renders it (docs/differences-from-react.md). In returned JSX the server has to follow
// that too, or hydration throws its page away.

const PRELUDE = `import { Activity, createContext, Suspense, use, useContext } from 'octane';
const Theme = createContext('none');
const Lang = createContext('none');
const theme = { get current() { return useContext(Theme); } };
const readTheme = () => useContext(Theme);
const readBoth = () => useContext(Theme) + '/' + useContext(Lang);
const never = new Promise<string>(() => {});
const wait = () => use(never);
const fail = (): string => { throw new Error('not shown'); };
function Box(props: { children?: any; title?: string }) @{ <div title={props.title}>{props.children}</div> }
function Pass(props: { children?: any }) { return <Box {...props} />; }
function Twice(props: { children?: any }) { return <div>{props.children}{props.children}</div>; }
function Inner(props: { children?: any }) { return <Theme value="inner">{props.children}</Theme>; }
function Closed(props: { open?: boolean; children?: any }) { return <div>{props.open ? props.children : 'closed'}</div>; }
`;

type Case = [name: string, markup: string, html: (name: string) => string];

const CHILDREN: Case[] = [
	['a call', '<Theme value={name}>{readTheme()}</Theme>', (name) => name],
	['a call in a condition', '<Theme value={name}>{name && readTheme()}</Theme>', (name) => name],
	['a getter', '<Theme value={name}>{theme.current}</Theme>', (name) => name],
	[
		'a call between other children',
		'<Theme value={name}><i />{readTheme()}<b>x</b></Theme>',
		(name) => `<i></i>${name}<b>x</b>`,
	],
	[
		'a call below a provider with a key',
		'<Theme key="k" value={name}>{readTheme()}</Theme>',
		(name) => name,
	],
	[
		'a call below a provider with a key and a spread',
		'<Theme key="k" {...{ value: name }}>{readTheme()}</Theme>',
		(name) => name,
	],
	[
		'a call below two providers',
		'<Lang value="en"><Theme value={name}>{readBoth()}</Theme></Lang>',
		(name) => `${name}/en`,
	],
	[
		'a call below Suspense in a provider',
		'<Theme value={name}><Suspense fallback="wait">{readTheme()}</Suspense></Theme>',
		(name) => name,
	],
	[
		'a call below a provider in Suspense',
		'<Suspense fallback="wait"><Theme value={name}>{readTheme()}</Theme></Suspense>',
		(name) => name,
	],
	[
		'a call below a provider in Activity',
		'<Activity mode="visible"><Theme value={name}>{readTheme()}</Theme></Activity>',
		(name) => name,
	],
	[
		'a call below a component that gives a context',
		'<Theme value={name}><Inner>{readTheme()}</Inner></Theme>',
		() => 'inner',
	],
	[
		'a call below a component that passes its children on',
		'<Theme value={name}><Pass>{readTheme()}</Pass></Theme>',
		(name) => `<div>${name}</div>`,
	],
	[
		'a call that the component shows twice',
		'<Twice>{name.toLowerCase()}</Twice>',
		(name) => `<div>${name.toLowerCase().repeat(2)}</div>`,
	],
	[
		'a call that the component does not show',
		'<Closed>{fail()}</Closed>',
		() => '<div>closed</div>',
	],
	[
		'rows',
		'<Theme value={name}>{[1, 2].map((row) => <i key={row}>{row + readTheme()}</i>)}</Theme>',
		(name) => `<i>1${name}</i><i>2${name}</i>`,
	],
	['a variable', '<Box title="t">{name}</Box>', (name) => `<div title="t">${name}</div>`],
];

const content = (html: string) => html.replace(/<!--[^]*?-->/g, '');
const text = (html: string) => content(html).replace(/^<main>|<\/main>$/g, '');

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	vi.restoreAllMocks();
});

function load(markup: string, extension: string, dev: boolean) {
	const source = `${PRELUDE}export function App({ name, log }: any) { return <main>${markup}</main>; }`;
	const options = { id: `returned-jsx-call-child.${extension}`, compileOptions: { dev } };
	return {
		client: loadCompiledFixtureSource(source, { ...options, mode: 'client' }),
		server: loadCompiledFixtureSource(source, { ...options, mode: 'server' }),
	};
}

async function expectToHydrate(markup: string, html: Case[2], extension: string, dev: boolean) {
	const { client, server } = load(markup, extension, dev);
	const container = document.createElement('div');
	document.body.append(container);
	container.innerHTML = renderToString(server['App'], { name: 'A' }).html;
	expect(text(container.innerHTML)).toBe(html('A'));

	const elements = [...container.querySelectorAll('*')];
	const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
	const onRecoverableError = vi.fn();
	const root = hydrateRoot(container, client['App'], { name: 'A' }, { onRecoverableError });
	cleanups.push(() => (root.unmount(), container.remove()));
	await act(() => {});
	expect(onRecoverableError).not.toHaveBeenCalled();
	expect(errors).not.toHaveBeenCalled();
	expect(text(container.innerHTML)).toBe(html('A'));
	// The server's elements are still there, and no others.
	const kept = [...container.querySelectorAll('*')];
	expect(kept.length).toBe(elements.length);
	expect(kept.every((element, index) => element === elements[index])).toBe(true);

	flushSync(() => root.render(client['App'], { name: 'B' }));
	expect(text(container.innerHTML)).toBe(html('B'));
}

describe.each([true, false])('the child of a component in returned JSX (dev: %s)', (dev) => {
	describe.each(['tsx', 'tsrx'])('in .%s', (extension) => {
		it.each(CHILDREN)('hydrates with %s', (_name, markup, html) =>
			expectToHydrate(markup, html, extension, dev),
		);

		it('shows the fallback of the nearest Suspense while a call waits', () => {
			const markup = '<Suspense fallback={<i>wait</i>}>{wait()}</Suspense>';
			const { server } = load(markup, extension, dev);
			expect(text(renderToString(server['App'], { name: 'A' }).html)).toBe('<i>wait</i>');
		});
	});
});

// Keep this block last. A module that uses signals switches the server to giving every
// component an owner, for the rest of the file.
describe.each([true, false])('with signals in another module (dev: %s)', (dev) => {
	beforeAll(() => {
		loadCompiledFixtureSource(
			`import { signal$ } from 'octane/signals';
const count$ = signal$(3);
export function Count() { return <b>{count$.get()}</b>; }`,
			{
				id: 'count.tsx',
				mode: 'server',
				compileOptions: { dev },
				runtimeModules: { 'octane/signals': signals },
			},
		);
	});

	it.each([
		['a provider', '<Theme value={name}>{log(readTheme())}</Theme>', 'A', ['A']],
		[
			'a provider in a component',
			'<Theme value={name}><Box><Inner>{log(readTheme())}</Inner></Box></Theme>',
			'<div>inner</div>',
			['inner'],
		],
		['Suspense', '<Suspense fallback="wait">{log(1) && wait()}</Suspense>', 'wait', [1]],
		[
			'Suspense in a component',
			'<Box><Suspense fallback="wait">{log(1) && wait()}</Suspense></Box>',
			'<div>wait</div>',
			[1],
		],
		['a component that does not show it', '<Closed>{log(1)}</Closed>', '<div>closed</div>', []],
	])('calls a function below %s only where it renders', (_name, markup, html, calls) => {
		const seen: unknown[] = [];
		const log = (value: unknown) => (seen.push(value), value);
		const { server } = load(markup, 'tsx', dev);
		expect(text(renderToString(server['App'], { name: 'A', log }).html)).toBe(html);
		expect(seen).toEqual(calls);
	});
});
