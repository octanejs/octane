// @vitest-environment jsdom
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, type ComponentBody, type Root } from 'octane';
import * as ServerRuntime from 'octane/server';
import * as EntryRuntime from '../src/client-entry-runtime.js';
import {
	createLayoutWrapper,
	createPropsWrapper,
	createRootBoundaryWrapper,
} from '../src/server/component-wrappers.js';
import {
	evaluateCompiledFixtureCode,
	loadCompiledFixtureSource,
} from '../../octane/tests/_server-fixture.js';
import { act } from '../../octane/tests/_helpers.js';

// The generator is a Node tool; keep Vite's browser URL transform out of it.
const require = createRequire(import.meta.url);
const { create_client_entry_source } =
	require('../src/codegen.js') as typeof import('../src/codegen.js');

// The server and the generated browser entry pass the page to the boundaries as a
// function. A page or layout written as `return <…>` returns what it renders.
const source = `import { createContext, use, useState } from 'octane';
let late: Promise<string>;
export function configure(value: Promise<string>) { late = value; }
const Theme = createContext('light');
function Providers({ children }) { return children; }
function Themed({ children }) { return <Theme value="dark">{children}</Theme>; }
function Profile({ name }) { return <p>{name as string}<input /></p>; }
function InProviders({ name }) {
	return <Providers><main>@if (name) { <label>{name as string}<input /></label> }</main></Providers>;
}
function InTheme({ name }) {
	return <Themed><main>@if (name) { <label>{name as string}<input /></label> }</main></Themed>;
}
function Returned({ name }) { return <Profile name={name} />; }
export function WrapperPage({ params }) @{ <InProviders name={params.name} /> }
export function ContextPage({ params }) @{ <InTheme name={params.name} /> }
export function ReturnedPage({ params }) @{ <Returned name={params.name} /> }
export function DirectPage({ params }) { return <InProviders name={params.name} />; }
export function CountPage() {
	const [count, setCount] = useState(0);
	return <label><button onClick={() => setCount(count + 1)}>Ada{count > 0 ? String(count) : ''}</button><input /></label>;
}
export function CountBodyPage() @{
	const [count, setCount] = useState(0);
	<label><button onClick={() => setCount(count + 1)}>{'Ada' + (count > 0 ? String(count) : '')}</button><input /></label>
}
function Part({ state }) {
	if (state === 'fail') throw new Error('part failed');
	return <i>{state === 'wait' ? use(late) : state}</i>;
}
export function StatePage() {
	const [state, setState] = useState('Ada');
	return <main>
		<input />
		<button class="fail" onClick={() => setState('fail')} />
		<button class="wait" onClick={() => setState('wait')} />
		<Part state={state} />
	</main>;
}
export function Layout({ children }) @{ <div>{children}</div> }
export function ReturnedLayout({ children }) { return <div>{children}</div>; }
export function Pending() { return <p>Loading</p>; }
export function Catch({ error, reset }) { return <button class="reset" onClick={reset}>{error.message}</button>; }`;

const PAGES = [
	'WrapperPage',
	'ContextPage',
	'ReturnedPage',
	'DirectPage',
	'CountPage',
	'CountBodyPage',
] as const;
type Page = (typeof PAGES)[number] | 'StatePage';
type Layout = 'Layout' | 'ReturnedLayout';
type Fixture = Record<Page | Layout | 'Pending' | 'Catch', ComponentBody> & {
	configure(value: Promise<string>): void;
};
type Kind = 'pending' | 'catch';
const BOUNDARIES: Record<string, Kind[]> = {
	'no root boundary': [],
	'a pending component': ['pending'],
	'a catch component': ['catch'],
	'both components': ['pending', 'catch'],
};
const EXPORTS = { pending: 'Pending', catch: 'Catch' } as const;

const cleanups: (() => void)[] = [];
function cleanUp() {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
}
afterEach(cleanUp);

async function hydratePage(page: Page, kinds: Kind[], dev: boolean, layout: Layout | null = null) {
	const id = '/src/root-boundary.tsrx';
	const load = (mode: 'client' | 'server') =>
		loadCompiledFixtureSource<Fixture>(source, {
			id,
			mode,
			compileOptions: { dev, hmr: false },
		});
	const server = load('server');
	const client = load('client');
	const pageProps = { params: { name: 'Ada' }, url: '/' };
	let body = layout
		? createLayoutWrapper(server[layout], server[page], pageProps)
		: createPropsWrapper(server[page], pageProps);
	if (kinds.length > 0) {
		body = createRootBoundaryWrapper(
			body,
			Object.fromEntries(kinds.map((kind) => [kind, server[EXPORTS[kind]]])),
			ServerRuntime,
		);
	}
	const container = document.createElement('div');
	container.id = 'root';
	container.innerHTML = ServerRuntime.renderToString(body).html;
	const data = document.createElement('script');
	data.id = '__octane_data';
	data.type = 'application/json';
	data.textContent = JSON.stringify({
		entry: '/module',
		exportName: page,
		...pageProps,
		...(layout ? { layout: '/layout' } : {}),
		rootBoundary: Object.fromEntries(
			kinds.map((kind) => [kind, { path: '/module', exportName: EXPORTS[kind] }]),
		),
	});
	document.body.append(container, data);
	cleanups.push(() => (container.remove(), data.remove()));

	const nodes = [...container.querySelectorAll('*')];
	const input = container.querySelector('input')!;
	input.value = 'typed';
	const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
	cleanups.push(() => errors.mockRestore());
	const recovered: unknown[] = [];
	let root: Root | undefined;
	cleanups.push(() => root?.unmount());
	evaluateCompiledFixtureCode(
		create_client_entry_source({ staticEntries: ['/module', '/layout'] }),
		'/generated/client-entry.js',
		'client',
		{
			[require.resolve('../src/client-entry-runtime.js')]: {
				...EntryRuntime,
				hydrateRoot: (
					...[target, content, props, options]: Parameters<typeof EntryRuntime.hydrateRoot>
				) =>
					(root = EntryRuntime.hydrateRoot(target, content, props, {
						...options,
						onRecoverableError: (error) => recovered.push(error),
					})),
			},
			'/module': client,
			...(layout ? { '/layout': { default: client[layout] } } : {}),
		},
	);
	await vi.waitFor(() => expect(root).toBeDefined());
	flushSync(() => {});
	expect(recovered).toEqual([]);
	expect(errors.mock.calls).toEqual([]);
	expect([...container.querySelectorAll('*')]).toEqual(nodes);
	expect(input.value).toBe('typed');
	expect(container.textContent).toBe('Ada');
	return { container, input, client, recovered, errors };
}

describe.each([false, true])('the generated entry, dev: %s', (dev) => {
	describe.each(Object.entries(BOUNDARIES))('with %s', (_name, kinds) => {
		it.each(PAGES)('keeps the server page and updates it: %s', async (page) => {
			for (const layout of [null, 'Layout', 'ReturnedLayout'] as const) {
				const { container, input } = await hydratePage(page, kinds, dev, layout);
				const button = container.querySelector('button');
				for (const count of button ? [1, 2] : []) {
					flushSync(() => button!.click());
					expect(container.textContent).toBe('Ada' + count);
				}
				expect(container.querySelector('input')).toBe(input);
				expect(input.value).toBe('typed');
				cleanUp();
			}
		});
	});

	it.each(['a catch component', 'both components'])(
		'shows %s when a part of the page fails, and its reset brings the page back',
		async (name) => {
			const { container, recovered } = await hydratePage('StatePage', BOUNDARIES[name], dev);
			for (let round = 0; round < 2; round++) {
				flushSync(() => container.querySelector<HTMLButtonElement>('.fail')!.click());
				expect(container.textContent).toBe('part failed');
				expect(container.querySelector('main')).toBeNull();
				flushSync(() => container.querySelector<HTMLButtonElement>('.reset')!.click());
				expect(container.textContent).toBe('Ada');
				expect(container.querySelectorAll('main')).toHaveLength(1);
			}
			expect(recovered).toEqual([]);
		},
	);

	it.each(['a pending component', 'both components'])(
		'shows the fallback of %s while a part of the page waits, and then the same page',
		async (name) => {
			const { container, input, client, recovered } = await hydratePage(
				'StatePage',
				BOUNDARIES[name],
				dev,
			);
			let resolve!: (value: string) => void;
			const late = new Promise<string>((done) => (resolve = done));
			client.configure(late);
			flushSync(() => container.querySelector<HTMLButtonElement>('.wait')!.click());
			expect(container.querySelector('p')?.textContent).toBe('Loading');
			await act(async () => {
				resolve('loaded');
				await late;
			});
			expect(container.textContent).toBe('loaded');
			expect(container.querySelector('input')).toBe(input);
			expect(input.value).toBe('typed');
			expect(recovered).toEqual([]);
		},
	);
});
