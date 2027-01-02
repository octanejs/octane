// A component that is the whole content of a list row or branch. A slice of a
// transition ends right before it, and a later slice finds that it waits for data
// or fails.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createRoot, startTransition, type Root } from '../src/index.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

interface Api {
	render: (items: string) => void;
	/** All data arrives, also what nobody has asked for yet. */
	answer: () => void;
}

/** An item is a letter; a capital one waits for data. */
const items: Record<string, string> = {
	'a component that reads the data':
		'function Item({ id }) { const value = waits(id) ? use(load(id)) : id; return <li>{value}</li>; }',
	'a component in a component that reads the data':
		'function Value({ id }) { const value = waits(id) ? use(load(id)) : id; return <li>{value}</li>; } function Item({ id }) { return <Value id={id} />; }',
	'a component that chooses':
		'function Item({ id }) { return waits(id) ? <Data id={id} /> : <li>{id}</li>; }',
	'a component in a component that chooses':
		'function Choice({ id }) { return waits(id) ? <Data id={id} /> : <li>{id}</li>; } function Item({ id }) { return <Choice id={id} />; }',
	'a component in two components that chooses':
		'function Choice({ id }) { return waits(id) ? <Data id={id} /> : <li>{id}</li>; } function Outer({ id }) { return <Choice id={id} />; } function Item({ id }) { return <Outer id={id} />; }',
	'a component with an @if':
		'function Item({ id }) @{ @if (waits(id)) { <Data id={id} /> } @else { <li>{id}</li> } }',
	'a component with an element':
		'function Item({ id }) @{ <li>@if (waits(id)) { <Data id={id} /> } @else { <>{id as string}</> }</li> }',
};

const places: Record<string, string> = {
	'@for': '<ul>@for (const id of ids; key id) { <Item id={id} /> }</ul>',
	'.map()': '<ul>{ids.map((id) => <Item key={id} id={id} />)}</ul>',
	'@for between elements':
		'<ul><hr />@for (const id of ids; key id) { <Item id={id} /> }<hr /></ul>',
	'@if':
		'<ul>@if (ids[0]) { <Item id={ids[0]} /> }@if (ids[1]) { <Item id={ids[1]} /> }@if (ids[2]) { <Item id={ids[2]} /> }</ul>',
	conditions:
		'<ul>{ids[0] && <Item id={ids[0]} />}{ids[1] ? <Item id={ids[1]} /> : null}{ids[2] && <Item id={ids[2]} />}</ul>',
	'in front of a list':
		'<ul>@if (ids.length) { <><Item id={ids[0]} />@for (const id of ids.slice(1); key id) { <Item id={id} /> }</> }</ul>',
	'between two lists':
		'<ul>@if (ids.length) { <>@for (const id of ids.slice(0, 1); key id) { <Item id={id} /> }<Item id={ids[1] ?? "-"} />@for (const id of ids.slice(2); key id) { <Item id={id} /> }</> }</ul>',
	'children of a component': '<Box>@for (const id of ids; key id) { <Item id={id} /> }</Box>',
};

/** The items before and after an update. */
const updates: [before: string, after: string][] = [
	['b', 'FAb'],
	['b', 'bFA'],
	['f', 'BfA'],
	['', 'AB'],
	['Af', 'AfBC'],
];

describe('a component that waits for data after a slice put it off', () => {
	let root: Root | undefined;
	let host: HTMLElement;

	const close = () => {
		vi.restoreAllMocks();
		root?.unmount();
		root = undefined;
		host?.remove();
	};
	afterEach(close);

	async function open(item: string, place: string, dev: boolean, first: string) {
		const { App, api } = loadCompiledFixtureSource<{ App: any; api: Api }>(
			`import { Suspense, use, useState } from 'octane';
export const api = {}; const data = {};
const load = (id) => (data[id] ??= Promise.withResolvers()).promise;
const waits = (id) => id !== id.toLowerCase();
api.answer = () => { for (const id of 'ABCF') { load(id); data[id].resolve('(' + id + ')'); } };
function Data({ id }) { const value = use(load(id)); return <li>{value}</li>; }
function Box({ children }) { return <ul>{children}</ul>; }
${items[item]}
function List({ ids }) @{ ${places[place]} }
export function App() {
	const [ids, setIds] = useState([...'${first}']);
	api.render = (next) => setIds([...next]);
	return <main><Suspense fallback={<em>loading</em>}><List ids={ids} /></Suspense></main>;
}`,
			{ id: '/virtual/put-off-component.tsrx', mode: 'client', compileOptions: { dev } },
		);
		host = document.createElement('div');
		document.body.append(host);
		root = createRoot(host);
		await act(async () => root!.render(App));
		return api;
	}
	const shown = () =>
		host
			.querySelector('main')!
			.innerHTML.replace(/<!--.*?-->/g, '')
			.replaceAll(' style=""', '');

	/** From `before` to `after`, with the slice that ends at each possible place. */
	async function check(
		item: string,
		place: string,
		before: string,
		after: string,
		{ dev = true, loading = false } = {},
	) {
		// A list leaves only its two comments.
		const rest = () => (place === '@for' ? host.innerHTML : shown());
		// The page that shows these items from the start.
		let api = await open(item, place, dev, after);
		await act(async () => api.answer());
		await act(async () => api.answer());
		const expected = shown();
		for (const id of after) expect(expected).toContain(id);
		await act(async () => api.render(''));
		const empty = rest();
		close();
		for (let look = 0, ended = true; ended; look++) {
			api = await open(item, place, dev, loading ? 'A' : before);
			// Octane renders in slices once the app has used a transition.
			await act(async () => startTransition(() => api.render(before)));
			if (!loading) await act(async () => api.render(after));
			expect(shown()).toContain('loading');
			let now = performance.now();
			let left = look;
			vi.spyOn(performance, 'now').mockImplementation(() => (left-- === 0 ? (now += 50) : now));
			if (loading) await act(async () => startTransition(() => api.render(after)));
			for (let i = 0; i < 3; i++) await act(async () => api.answer());
			ended = left < 0;
			expect(shown(), `slice ended at look ${look}`).toBe(expected);
			// What kept the place goes with the component.
			vi.restoreAllMocks();
			await act(async () => api.render(''));
			expect(rest(), `removed, slice ended at look ${look}`).toBe(empty);
			close();
		}
	}

	describe.each(Object.keys(items))('%s', (item) => {
		it.each(updates)('in a list, from "%s" to "%s"', (before, after) =>
			check(item, '@for', before, after),
		);
	});

	describe.each(Object.keys(places).slice(1))('in %s', (place) => {
		it.each(['a component that reads the data', 'a component in a component that chooses'])(
			'%s',
			async (item) => {
				await check(item, place, 'b', 'bFA');
				await check(item, place, '', 'AB');
				await check(item, place, 'b', 'ACF');
				await check(item, place, 'b', 'Axy');
			},
		);
	});

	describe.each(Object.keys(places))(
		'when a transition changes what is still loading, in %s',
		(place) => {
			it.each(Object.keys(items))('%s', (item) =>
				check(item, place, 'B', 'CAF', { loading: true }),
			);
		},
	);

	it.each(['@for', 'in front of a list'])(
		'keeps one place for it, however often a transition starts again, in %s',
		async (place) => {
			for (let look = 0, ended = true; ended; look++) {
				const api = await open('a component that chooses', place, true, 'b');
				await act(async () => startTransition(() => api.render('b')));
				const sizes: number[] = [];
				for (let i = 0; i < 6; i++) {
					let now = performance.now();
					let left = look;
					vi.spyOn(performance, 'now').mockImplementation(() => {
						if (left-- === 0) now += 50;
						return now;
					});
					await act(async () => startTransition(() => api.render('FAb')));
					ended = left < 0;
					sizes.push(host.innerHTML.split('<!--').length);
				}
				expect(new Set(sizes).size, `slice ended at look ${look}: ${sizes}`).toBe(1);
				close();
			}
		},
	);

	it.each(Object.keys(items))('in a production build: %s', (item) =>
		check(item, '@for', 'b', 'FAb', { dev: false }),
	);
});

describe('a component that fails after a slice put it off', () => {
	let root: Root | undefined;
	let host: HTMLElement;

	const close = () => {
		vi.restoreAllMocks();
		root?.unmount();
		root = undefined;
		host?.remove();
	};
	afterEach(close);

	/** "X" fails in some way, the other letters don't. */
	const failures: Record<string, string> = {
		throws: "if (id === 'X') throw new Error('no X');",
		'waits, then throws': "if (id === 'X') { use(load()); throw new Error('no X'); }",
		'waits for data that fails': "if (id === 'X') use(load(true));",
		'unmounts the page and throws': "if (id === 'X') { api.unmount(); throw new Error('no X'); }",
	};
	const caught = (content: string, name: string) =>
		`@try { ${content} } @catch (error) { <i>{'${name}: ' + error.message}</i> }`;
	const lists: Record<string, string> = {
		'@catch around it': `<ul>@for (const id of ids; key id) { ${caught('<Item id={id} />', 'row')} }</ul>`,
		'@catch around the list': caught(
			'<ul>@for (const id of ids; key id) { <Item id={id} /> }</ul>',
			'list',
		),
		'two @catch': caught(
			`<ul>@for (const id of ids; key id) { <li>${caught('<Item id={id} />', 'row')}</li> }</ul>`,
			'list',
		),
		'no @catch':
			'<ul>@if (ids[0]) { <Item id={ids[0]} /> }@if (ids[1]) { <Item id={ids[1]} /> }</ul>',
	};

	/** The page after each step, and the errors nobody caught. A slice ends at look `look`. */
	async function run(failure: string, list: string, after: string, look: number) {
		const { App, api } = loadCompiledFixtureSource<{ App: any; api: any }>(
			`import { use, useState } from 'octane';
export const api = {}; const data = Promise.withResolvers(); data.promise.catch(() => {});
const load = (fails) => { api.answer = () => (fails ? data.reject(new Error('no X')) : data.resolve('x')); return data.promise; };
function Item({ id }) { ${failures[failure]} return <li>{id}</li>; }
function List({ ids }) @{ <>${lists[list]}</> }
export function App() { const [ids, setIds] = useState(['b']); api.render = (next) => setIds([...next]); return <main><List ids={ids} /></main>; }`,
			{
				id: '/virtual/put-off-component-fails.tsrx',
				mode: 'client',
				compileOptions: { dev: true },
			},
		);
		const uncaught: string[] = [];
		const pages: string[] = [];
		vi.spyOn(console, 'error').mockImplementation(() => {});
		host = document.createElement('div');
		// An unmount during a render empties the page at once, which the render-write check
		// forbids for a page in the document.
		if (!failure.startsWith('unmounts')) document.body.append(host);
		root = createRoot(host, { onUncaughtError: (error: any) => uncaught.push(error.message) });
		api.unmount = () => root!.unmount();
		const step = async (update: () => void) => {
			await act(async () => update()).catch((error) => uncaught.push(error.message));
			pages.push(host.innerHTML);
		};
		await step(() => root!.render(App));
		// Octane renders in slices once the app has used a transition.
		await step(() => startTransition(() => api.render('b')));
		let now = performance.now();
		let left = look;
		vi.spyOn(performance, 'now').mockImplementation(() => (left-- === 0 ? (now += 50) : now));
		await step(() => startTransition(() => api.render(after)));
		const ended = left < 0;
		await step(() => api.answer?.());
		await step(() => api.render('b'));
		close();
		return { pages, uncaught: new Set(uncaught), ended };
	}

	describe.each(Object.keys(lists))('%s', (list) => {
		it.each(Object.keys(failures))('%s', async (failure) => {
			for (const after of ['Xb', 'bX']) {
				const { ended: _, ...expected } = await run(failure, list, after, -1);
				const page = expected.pages.at(-2);
				if (failure.startsWith('unmounts')) expect(page).toBe('');
				else if (list !== 'no @catch') expect(page).toContain(': no X</i>');
				else expect(expected.uncaught).toEqual(new Set(['no X']));
				for (let look = 0, ended = true; ended; look++) {
					const { ended: more, ...result } = await run(failure, list, after, look);
					expect(result, `${after}, slice ended at look ${look}`).toEqual(expected);
					ended = more;
				}
			}
		});
	});
});
