// A context changes above a component that is skipped, and a reader below it throws.
// The boundary between the two takes that, as it does for any other update.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createRoot, startTransition, type Root } from '../src/index.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

type Api = {
	setUser(user: { name: string } | null): void;
	answer(key: string): void;
	tick(): void;
	rendered: string[];
};

const PRELUDE = `import { Activity, createContext, ErrorBoundary, memo, Suspense, use, useState } from 'octane';
export const api = { rendered: [] };
const User = createContext(null);
const answers = new Map();
function load(key) { if (!answers.has(key)) answers.set(key, Promise.withResolvers()); return answers.get(key).promise; }
api.answer = (key) => answers.get(key).resolve('orders of ' + key);
function Name() { const user = use(User); api.rendered.push('Name'); return <b>{user.name}</b>; }
function Greeting() { const user = use(User); return <u>{user ? 'hello' : 'bye'}</u>; }
function Orders() { const user = use(User); return <b>{use(load(user ? user.name : 'nobody'))}</b>; }
function Slow() { const end = performance.now() + 8; while (performance.now() < end) {} return null; }
function NameLater() { const user = use(User); return <p><Slow key={user ? 1 : 2} /><Initial user={user} /></p>; }
function Initial({ user }) { return <b>{user.name[0]}</b>; }
function Failing({ error }) { throw new Error('fallback of ' + error.name); }
function Provider({ children }) { const [user, setUser] = useState({ name: 'Ada' }); api.setUser = setUser; return <User value={user}>{children}</User>; }
`;
const CAUGHT = (body: string, fallback = '<i>failed</i>') =>
	`<ErrorBoundary fallback={${fallback}}>${body}</ErrorBoundary>`;
/** `Side` is skipped when the user changes: nothing it was given is different. */
const PAGE = (side: string) =>
	`${side}
export function App() {
	const [user, setUser] = useState({ name: 'Ada' });
	api.setUser = setUser;
	return <main><User value={user}><h1>shop</h1><Side /></User></main>;
}`;
const SIDE = (body: string) =>
	PAGE(`const Side = memo(function Side() { return <section>${body}</section>; });`);

// First in this file: only here no @catch has rendered before another renderer's page.
it('shows the fallback on a page inside another renderer', async () => {
	const passedOn: unknown[] = [];
	const { Hosted, api } = loadCompiledFixtureSource<{ Hosted: any; api: Api }>(
		`${PRELUDE.replace("'octane';", "'octane';\nimport { bindRendererRegionOwner } from 'octane/internal/client';")}${SIDE(CAUGHT('<Name />'))}
export function Hosted(props) @{ bindRendererRegionOwner(props); <App /> }`,
		{ id: '/virtual/hosted-boundary.tsrx', mode: 'client' },
	);
	const container = document.createElement('div');
	const root = createRoot(container);
	await act(async () =>
		root.render(Hosted, {
			[Symbol.for('octane.renderer-region.owner')]: {
				active: true,
				readContext: () => undefined,
				routeError: (error: unknown) => (passedOn.push(error), true),
				routeSuspense: () => false,
				registerDispose: () => () => {},
			},
		}),
	);
	expect(container.textContent).toBe('shopAda');
	await act(async () => api.setUser(null));
	expect(container.textContent).toBe('shopfailed');
	expect(passedOn).toEqual([]);
	root.unmount();
});

describe.each(['dev', 'prod'])('a context above a skipped component (%s)', (mode) => {
	let root: Root | undefined;
	let container: HTMLElement | undefined;
	afterEach(() => {
		vi.restoreAllMocks();
		root?.unmount();
		root = undefined;
		container?.remove();
	});

	async function open(app: string, options?: Parameters<typeof createRoot>[1]) {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const { App, api } = loadCompiledFixtureSource<{ App: any; api: Api }>(PRELUDE + app, {
			id: '/virtual/skipped-boundary.tsrx',
			mode: 'client',
			compileOptions: { dev: mode === 'dev' },
		});
		container = document.createElement('div');
		document.body.append(container);
		root = createRoot(container, options);
		await act(async () => root!.render(App));
		const page = () =>
			container!.innerHTML.replaceAll(
				/<!--.*?-->| style=""|<(b|u)[^>]*display: none.*?<\/\1>/g,
				'',
			);
		const step = async (run: () => void) => {
			await act(async () => run());
			return page();
		};
		return { api, page, step };
	}

	it.each<[string, string, string]>([
		['an ErrorBoundary', SIDE(CAUGHT('<Name />')), '<i>failed</i>'],
		[
			'a @try block',
			PAGE(
				`const Side = memo(function Side() @{ <section>@try { <Name /> } @catch (error) { <i>failed</i> }</section> });`,
			),
			'<i>failed</i>',
		],
		[
			'a @try block with @pending',
			PAGE(
				`const Side = memo(function Side() @{ <section>@try { <Name /> } @pending { <i>loading</i> } @catch (error) { <i>failed</i> }</section> });`,
			),
			'<i>failed</i>',
		],
		[
			'a provider component with children, without memo',
			`function Side() { return <section>${CAUGHT('<Name />')}</section>; }
export function App() { return <main><Provider><h1>shop</h1><Side /></Provider></main>; }`,
			'<i>failed</i>',
		],
		['two boundaries', SIDE(CAUGHT(CAUGHT('<Name />'), '<i>too much</i>')), '<i>failed</i>'],
		[
			'a boundary whose fallback fails too',
			SIDE(CAUGHT(CAUGHT('<Name />', '(error) => <Failing error={error} />'))),
			'<i>failed</i>',
		],
		[
			'a loading area between the boundary and the reader',
			SIDE(CAUGHT('<Suspense fallback={<i>loading</i>}><Name /></Suspense>')),
			'<i>failed</i>',
		],
		[
			'readers before and after the boundary',
			SIDE(`<Greeting />${CAUGHT('<Name />')}<Greeting />`),
			'<u>bye</u><i>failed</i><u>bye</u>',
		],
		[
			'a reader that is skipped as well',
			`const KeptName = memo(Name);\n${SIDE(CAUGHT('<p><KeptName /></p>'))}`,
			'<i>failed</i>',
		],
	])('shows the fallback and keeps the page: %s', async (_name, app, side) => {
		const { api, page, step } = await open(app);
		const before = page();
		expect(before).toContain('<b>Ada</b>');
		const heading = container!.querySelector('h1');
		expect(await step(() => api.setUser(null))).toBe(
			`<main><h1>shop</h1><section>${side}</section></main>`,
		);
		expect(container!.querySelector('h1')).toBe(heading);
	});

	it('leaves what a visitor typed beside the boundary', async () => {
		const { api, step } = await open(SIDE(`<input />${CAUGHT('<Name />')}`));
		const input = container!.querySelector('input')!;
		input.focus();
		input.value = 'typed';
		expect(await step(() => api.setUser(null))).toContain('<i>failed</i>');
		expect(container!.querySelector('input')).toBe(input);
		expect(document.activeElement).toBe(input);
		expect(input.value).toBe('typed');
	});

	it('renders the reader once per change', async () => {
		const { api, step } = await open(SIDE(CAUGHT('<Name />')));
		api.rendered.length = 0;
		expect(await step(() => api.setUser({ name: 'Bo' }))).toContain('<b>Bo</b>');
		expect(api.rendered).toEqual(['Name']);
	});

	it('ignores another provider of the same context', async () => {
		const { api, page, step } = await open(
			`const Side = memo(function Side() { return <section>${CAUGHT('<Name />')}</section>; });
function Clock() { const [user, setUser] = useState({ name: 'tick' }); api.tick = () => setUser({ name: 'tock' }); return <User value={user}><Greeting /></User>; }
export function App() { return <main><Provider><Side /></Provider><Clock /></main>; }`,
		);
		api.rendered.length = 0;
		await step(() => api.tick());
		expect(api.rendered).toEqual([]);
		await step(() => api.setUser(null));
		const failed = page();
		expect(failed).toContain('<section><i>failed</i></section>');
		api.rendered.length = 0;
		expect(await step(() => api.tick())).toBe(failed);
		expect(api.rendered).toEqual([]);
	});

	it('leaves out the rest of content that failed', async () => {
		const { api, step } = await open(SIDE(CAUGHT('<Name /><Name />')));
		api.rendered.length = 0;
		expect(await step(() => api.setUser(null))).toContain('<i>failed</i>');
		expect(api.rendered).toEqual(['Name']);
	});

	it('reports only the error that is shown when a slow fallback fails', async () => {
		const reported: string[] = [];
		const { api, page, step } = await open(
			SIDE(
				CAUGHT(
					`<Greeting />${CAUGHT('<Name />', '(error) => <p><Slow /><Failing error={error} /></p>')}`,
				) + '<Greeting />',
			),
			{ onCaughtError: (error) => reported.push((error as Error).message) },
		);
		expect(page()).toContain('<b>Ada</b>');
		expect(await step(() => startTransition(() => api.setUser(null)))).toBe(
			'<main><h1>shop</h1><section><i>failed</i><u>bye</u></section></main>',
		);
		expect(reported).toEqual(['fallback of TypeError']);
	});

	it('gives the boundary an error of a later slice of a transition', async () => {
		const { api, page, step } = await open(
			SIDE(`<Greeting />${CAUGHT('<NameLater />')}<Greeting />`),
		);
		expect(page()).toContain('<b>A</b>');
		expect(await step(() => startTransition(() => api.setUser(null)))).toBe(
			'<main><h1>shop</h1><section><u>bye</u><i>failed</i><u>bye</u></section></main>',
		);
	});

	it('keeps the page while a transition waits for the reader', async () => {
		const { api, step } = await open(
			SIDE('<Suspense fallback={<i>loading</i>}><Orders /></Suspense><Greeting />'),
		);
		await step(() => api.answer('Ada'));
		const before = await step(() => startTransition(() => api.setUser(null)));
		expect(before).toContain('<b>orders of Ada</b><u>hello</u>');
		expect(await step(() => api.answer('nobody'))).toContain('<b>orders of nobody</b><u>bye</u>');
	});
});
