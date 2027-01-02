// A loading area inside another one. An update can suspend in the outer area
// before it reaches the inner one, which then still waits for the old data.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDataStore, read } from '../src/data/index.js';
import * as octaneData from '../src/data/octane.js';
import { act, createRoot, startTransition, type Root } from '../src/index.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

type Api = {
	setId(id: number): void;
	requests: string[];
	request(key: string): Promise<string>;
	answer(key: string): void;
	fail(key: string): void;
};

const PRELUDE = `import { createContext, memo, Suspense, use, useState, useSyncExternalStore } from 'octane';
const answers = new Map();
export const api = { requests: [], request, setId: null };
function request(key) {
	const entry = Promise.withResolvers();
	entry.promise.catch(() => {});
	api.requests.push(key);
	answers.set(key, [...(answers.get(key) ?? []), entry]);
	return entry.promise;
}
const cache = new Map();
function load(key) {
	if (!cache.has(key)) cache.set(key, request(key));
	return cache.get(key);
}
api.answer = (key) => { for (const entry of answers.get(key) ?? []) entry.resolve(key); };
api.fail = (key) => { for (const entry of answers.get(key) ?? []) entry.reject(new Error(key)); };
function Show({ name, id }) { const value = use(load(name + ' ' + id)); return <b>{value}</b>; }
function Fresh({ name, id }) { const value = use(request(name + ' ' + id)); return <b>{value}</b>; }
function First({ name, id }) { const [first] = useState(id); const value = use(load(name + ' ' + first)); return <b>{value}</b>; }
function Thrown({ name, id }) {
	const promise = load(name + ' ' + id);
	if (promise.value === undefined) throw promise.then((value) => { promise.value = value; });
	return <b>{promise.value}</b>;
}
const Id = createContext(0);
function Provider({ children }) { const [id, setId] = useState(1); api.setId = setId; return <Id value={id}>{children}</Id>; }
function ShowContext({ name }) { const id = use(Id); return <Show name={name} id={id} />; }
let stored = 1;
const listeners = new Set();
const subscribe = (listener) => { listeners.add(listener); return () => listeners.delete(listener); };
function ShowStore({ name }) { const id = useSyncExternalStore(subscribe, () => stored); return <Show name={name} id={id} />; }
function Own({ name }) { const [id, setId] = useState(1); api.setId = setId; return <Show name={name} id={id} />; }
function Inside({ children }) { const [id, setId] = useState(1); api.setId = setId; return children(id); }
`;
const ABOVE = (body: string) =>
	`export function App() { const [id, setId] = useState(1); api.setId = setId; return <main><Suspense fallback={<i>loading</i>}>${body}</Suspense></main>; }`;
const STATIC = (body: string, setup = '') =>
	`${setup}export function App() { return <main><Suspense fallback={<i>loading</i>}>${body}</Suspense></main>; }`;
const REVIEWS = (body: string) => `<Suspense fallback={<i>loading reviews</i>}>${body}</Suspense>`;

const STORE =
	'api.setId = (id) => { stored = id; for (const listener of [...listeners]) listener(); };\n';

/** Where the product number lives, and how the inner area reads it. */
const PAGES: Record<string, string> = {
	'state above both areas': ABOVE(
		`<section><Show name="product" id={id} />${REVIEWS('<Show name="reviews" id={id} />')}</section>`,
	),
	'state inside the outer area': STATIC(
		`<Product />`,
		`function Product() { const [id, setId] = useState(1); api.setId = setId; return <section><Show name="product" id={id} />${REVIEWS('<Show name="reviews" id={id} />')}</section>; }\n`,
	),
	'@try blocks': `function Product({ id }) @{
	<section>
		<Show name="product" id={id} />
		@try { <Show name="reviews" id={id} /> } @pending { <i>loading reviews</i> }
	</section>
}
export function App() @{
	const [id, setId] = useState(1);
	api.setId = setId;
	<main>@try { <Product id={id} /> } @pending { <i>loading</i> }</main>
}`,
	'hook state from the props': ABOVE(
		`<section><Show name="product" id={id} />${REVIEWS('<First name="reviews" id={id} />')}</section>`,
	),
	'a thrown promise': ABOVE(
		`<section><Show name="product" id={id} />${REVIEWS('<Thrown name="reviews" id={id} />')}</section>`,
	),
	'a context provider with children': STATIC(
		`<Provider><section><ShowContext name="product" />${REVIEWS('<ShowContext name="reviews" />')}</section></Provider>`,
	),
	'a store': STATIC(
		`<section><ShowStore name="product" />${REVIEWS('<ShowStore name="reviews" />')}</section>`,
		STORE,
	),
};

/** The text that is not hidden. */
function shown(node: Node): string {
	return Array.from(node.childNodes, (child) => {
		if (child.nodeType === 3) return (child as Text).data;
		if (child.nodeType !== 1 || (child as HTMLElement).style.display === 'none') return '';
		return shown(child) + (/^[bi]$/i.test(child.nodeName) ? '. ' : '');
	}).join('');
}

describe.each(['dev', 'prod'])('a loading area inside one that an update hides (%s)', (mode) => {
	let root: Root | undefined;
	let container: HTMLElement | undefined;
	let current: Api;
	function close() {
		root?.unmount();
		root = undefined;
		container?.remove();
	}
	afterEach(() => {
		vi.restoreAllMocks();
		close();
	});

	async function open(app: string, runtimeModules?: Record<string, unknown>) {
		const module = loadCompiledFixtureSource<{ App: any; api: Api }>(PRELUDE + app, {
			id: '/virtual/nested-areas.tsrx',
			mode: 'client',
			compileOptions: { dev: mode === 'dev' },
			runtimeModules,
		});
		const { api } = module;
		current = api;
		container = document.createElement('div');
		document.body.append(container);
		root = createRoot(container);
		await act(async () => root!.render(module.App));
		const page = () => shown(container!).trim();
		const step = async (run: () => void) => {
			await act(async () => run());
			return page();
		};
		return {
			api,
			page,
			container,
			to: (id: number) => step(() => api.setId(id)),
			answer: (...keys: string[]) => step(() => keys.forEach((key) => api.answer(key))),
			fail: (key: string) => step(() => api.fail(key)),
		};
	}

	for (const [name, app] of Object.entries(PAGES)) {
		it(`shows the reviews of the product that is open: ${name}`, async () => {
			const { to, answer } = await open(app);
			expect(await answer('product 1')).toBe('product 1. loading reviews.');
			expect(await to(2)).toBe('loading.');
			expect(await answer('product 2')).toBe('product 2. loading reviews.');
			// The old answer makes a context or store reader ask for the new one.
			expect(await answer('reviews 1')).toBe('product 2. loading reviews.');
			expect(await answer('reviews 2')).toBe('product 2. reviews 2.');
		});

		it(`ends loading when the old reviews arrive first: ${name}`, async () => {
			const { to, answer } = await open(app);
			await answer('product 1');
			await to(2);
			expect(await answer('reviews 1')).toBe('loading.');
			expect(await answer('product 2')).toBe('product 2. loading reviews.');
			expect(await answer('reviews 2')).toBe('product 2. reviews 2.');
		});

		it(`ignores an old request that fails: ${name}`, async () => {
			const { to, answer, fail } = await open(app);
			await answer('product 1');
			await to(2);
			await answer('product 2');
			expect(await fail('reviews 1')).toBe('product 2. loading reviews.');
			expect(await answer('reviews 2')).toBe('product 2. reviews 2.');
		});
	}

	it.each(Object.keys(PAGES))('shows the last of three products: %s', async (name) => {
		for (const between of [[], ['product 2'], ['product 2', 'reviews 1']]) {
			const { to, answer } = await open(PAGES[name]);
			await answer('product 1');
			await to(2);
			for (const key of between) await answer(key);
			await to(3);
			expect(await answer('product 3')).toBe('product 3. loading reviews.');
			expect(await answer('reviews 1', 'reviews 2')).toBe('product 3. loading reviews.');
			expect(await answer('reviews 3')).toBe('product 3. reviews 3.');
			close();
		}
	});

	// The store changes silently, because the component never appeared. `+` is an update of its own.
	it.each([
		['in the same component', '+2'],
		['in the same component', '+2+3'],
		['in the same component', '2+3'],
		['in a component below', '+2+3'],
		['in a component below', '2+3'],
	])('follows a store read %s with state of its own: %s', async (place, updates) => {
		const both = place === 'in the same component';
		const { api, to, answer } = await open(
			STATIC(
				'<Reviews />',
				`${STORE}function Reviews() { const [, setCount] = useState(0); api.update = () => setCount((n) => n + 1); ${both ? "const id = useSyncExternalStore(subscribe, () => stored); const value = use(load('reviews ' + id)); return <b>{value}</b>;" : 'return <ShowStore name="reviews" />;'} }\n`,
			),
		);
		for (const update of updates) {
			if (update === '+') await act(async () => (api as any).update());
			else await to(+update);
		}
		const last = `reviews ${updates.at(-1)}`;
		await answer(...new Set(api.requests));
		expect(api.requests).toContain(last);
		expect(await answer(last)).toBe(`${last}.`);
	});

	it('shows the new reviews as soon as they arrive, and nothing of the old ones after', async () => {
		const { to, answer } = await open(PAGES['state above both areas']);
		await answer('product 1');
		await to(2);
		await answer('product 2');
		expect(await answer('reviews 2')).toBe('product 2. reviews 2.');
		expect(await answer('reviews 1')).toBe('product 2. reviews 2.');
	});

	it('goes back to a product whose data is still on its way', async () => {
		const { to, answer, api } = await open(PAGES['state above both areas']);
		await answer('product 1');
		await to(2);
		expect(await to(1)).toBe('product 1. loading reviews.');
		await answer('product 2', 'reviews 2');
		expect(await answer('reviews 1')).toBe('product 1. reviews 1.');
		// Each once. The reviews of product 2 were asked for ahead of time, as in React.
		expect(api.requests).toEqual(['product 1', 'reviews 1', 'product 2', 'reviews 2']);
	});

	it('updates each of three areas and two beside each other', async () => {
		const { to, answer } = await open(
			ABOVE(
				`<section><Show name="product" id={id} />${REVIEWS(
					`<div><Show name="reviews" id={id} /><Suspense fallback={<i>loading photos</i>}><Show name="photos" id={id} /></Suspense></div>`,
				)}<Suspense fallback={<i>loading offers</i>}><Show name="offers" id={id} /></Suspense></section>`,
			),
		);
		expect(await answer('product 1', 'reviews 1')).toBe(
			'product 1. reviews 1. loading photos. loading offers.',
		);
		expect(await to(2)).toBe('loading.');
		expect(await answer('product 2')).toBe('product 2. loading reviews. loading offers.');
		expect(await answer('photos 1', 'offers 1')).toBe(
			'product 2. loading reviews. loading offers.',
		);
		expect(await answer('offers 2')).toBe('product 2. loading reviews. offers 2.');
		await answer('reviews 2');
		expect(await answer('photos 2')).toBe('product 2. reviews 2. photos 2. offers 2.');
	});

	it('shows data that arrives while the outer area waits for something else', async () => {
		const { to, answer, api } = await open(
			STATIC(
				`<section><Own name="product" /><div>${REVIEWS('<Show name="news" id={7} />')}</div></section>`,
			),
		);
		expect(await answer('product 1')).toBe('product 1. loading reviews.');
		expect(await to(2)).toBe('loading.');
		expect(await answer('news 7')).toBe('loading.');
		expect(await answer('product 2')).toBe('product 2. news 7.');
		expect(api.requests).toEqual(['product 1', 'news 7', 'product 2']);
	});

	it('shows data from an `octane/data` store whose server answers at once', async () => {
		const any = {
			'~standard': { version: 1, vendor: 'test', validate: (value: any) => ({ value }) },
		};
		const item = read({ name: 'item', output: any as any, input: any as any });
		const store = createDataStore({
			transport: async ({ input }) => ({
				ok: true,
				value: input === 'reviews 2' ? input : await current.request(input as string),
			}),
		});
		const { to, answer } = await open(
			`import { DataProvider, useRead } from 'octane/data/octane';
import { item, store } from 'store';
function Item({ name, id }) { const value = useRead(store.read(item, name + ' ' + id)); return <b>{value}</b>; }
export function App() {
	const [id, setId] = useState(1);
	api.setId = setId;
	return <DataProvider store={store}><Suspense fallback={<i>loading</i>}><section>
		<Item name="product" id={id} />${REVIEWS('<Item name="reviews" id={id} />')}
	</section></Suspense></DataProvider>;
}`,
			{ 'octane/data/octane': octaneData, store: { item, store } },
		);
		expect(await answer('product 1')).toBe('product 1. loading reviews.');
		expect(await to(2)).toBe('loading.');
		expect(await answer('product 2')).toBe('product 2. reviews 2.');
	});

	// A render that only repeats the last one gives a new object, but not a new value.
	it('loads below a memo component whose context is a new object in every render', async () => {
		const { to, answer, api } = await open(
			`const Reader = memo(function Reader() { const { id } = use(Id); return <Fresh name="reviews" id={id} />; });
function Reviews({ id }) { return <Id value={{ id }}><Reader /></Id>; }
${ABOVE('<Reviews id={id} />')}`,
		);
		expect(await answer('reviews 1')).toBe('reviews 1.');
		expect(await to(2)).toBe('loading.');
		expect(await answer('reviews 2')).toBe('reviews 2.');
		expect(api.requests.length).toBeLessThan(7);
	});

	// The component never appeared, so nothing tells it about the changes.
	it.each([
		['a store', 'function Around({ children }) { return children; }', 'ShowStore', STORE],
		[
			'a store that a provider passes on',
			'function Around({ children }) { const id = useSyncExternalStore(subscribe, () => stored); return <Id value={id}>{children}</Id>; }',
			'ShowContext',
			STORE,
		],
		[
			'a context provider',
			'function Around({ children }) { return <Provider>{children}</Provider>; }',
			'ShowContext',
			'',
		],
	])('shows the last product after quick clicks: %s', async (_name, around, reader, setup) => {
		const app = STATIC(
			`<Around>${REVIEWS(`<${reader} name="reviews" />`)}<Show name="product" id={1} /></Around>`,
			`${setup}${around}\n`,
		);
		for (const last of [2, 3, 4]) {
			for (const between of ['no answer', 'the oldest', 'the newest']) {
				const { to, answer, api, page } = await open(app);
				const answered = new Set(['product 1']);
				const next = (newest: boolean) => {
					const waiting = api.requests.filter((key) => !answered.has(key));
					const key = newest ? waiting.at(-1) : waiting[0];
					if (key !== undefined) answered.add(key);
					return key;
				};
				for (let id = 2; id <= last; id++) {
					await to(id);
					const key = between === 'no answer' ? undefined : next(between === 'the newest');
					if (key !== undefined) await answer(key);
				}
				await answer('product 1');
				for (let key = next(false); key !== undefined; key = next(false)) await answer(key);
				expect(page(), `${last - 1} clicks, ${between}`).toBe(`reviews ${last}. product 1.`);
				close();
			}
		}
	});

	// No cache, and something changes faster than the answers arrive.
	it.each([
		[
			'another provider of the same context',
			'<><Clock><i>0</i></Clock>',
			'<Id value={{ id }}><Reader /></Id>',
			'</>',
		],
		['the provider around the inner area', '<Clock>', REVIEWS('<Reader />'), '</Clock>'],
	])('loads while a clock ticks: %s', async (_name, before, inner, after) => {
		const { api, answer, page } = await open(
			`let time = 0;
api.tick = () => { time++; for (const listener of [...listeners]) listener(); };
function Clock({ children }) { const at = useSyncExternalStore(subscribe, () => time); return <Id value={{ id: 1, at }}>{children}</Id>; }
const Reader = memo(function Reader() { const { id } = use(Id); return <b>{use(request('reviews ' + id))}</b>; });
export function App() { const [id, setId] = useState(1); api.setId = setId; return <main>${before}<Suspense fallback={<i>loading</i>}>${inner}</Suspense>${after}</main>; }`,
		);
		let rounds = 0;
		while (!page().includes('reviews 1') && rounds < 20) {
			rounds++;
			await act(async () => (api as any).tick());
			await answer('reviews 1');
		}
		expect(page()).toContain('reviews 1');
		expect(rounds).toBeLessThan(6);
	});

	// More clicks than it follows while it waits: it shows what it has for a second.
	it.each(['nothing else happens', 'another click comes', 'the page goes away'])(
		'shows the last product when the clicks end: %s',
		async (name) => {
			const { to, answer, api, page } = await open(
				STATIC(`${REVIEWS('<ShowStore name="reviews" />')}<Show name="product" id={1} />`, STORE),
			);
			await answer('product 1');
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			const timers = vi.spyOn(globalThis, 'setTimeout');
			const pause = () => timers.mock.calls.findIndex((call) => call[1] === 1000);
			try {
				for (let id = 2; id <= 5; id++) {
					expect(pause()).toBe(-1);
					await to(id);
					await answer(`reviews ${id - 1}`);
				}
				expect(page()).toBe('reviews 4. product 1.');
				await act(async () => vi.advanceTimersByTime(900));
				expect(page()).toBe('reviews 4. product 1.');
				expect(vi.getTimerCount()).toBe(1);
				if (name === 'the page goes away') {
					const cancel = vi.spyOn(globalThis, 'clearTimeout');
					close();
					expect(cancel).toHaveBeenCalledWith(timers.mock.results[pause()].value);
					return;
				}
				if (name === 'another click comes') await to(6);
				else await act(async () => vi.advanceTimersByTime(200));
				expect(page()).toBe('loading reviews. product 1.');
				expect(vi.getTimerCount()).toBe(0);
				const last = name === 'another click comes' ? 6 : 5;
				await answer(`reviews ${last}`);
				expect(page()).toBe(`reviews ${last}. product 1.`);
				expect(vi.getTimerCount()).toBe(0);
				expect(api.requests.filter((key) => key === `reviews ${last}`)).toHaveLength(1);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it('keeps the request of an area that the update does not concern', async () => {
		const { to, answer, api } = await open(
			STATIC(
				`<section><Product /><div>${REVIEWS('<Fresh name="news" id={7} />')}</div></section>`,
				`function Product() { const [id, setId] = useState(1); api.setId = setId; return <p><Show name="product" id={id} />${REVIEWS('<Show name="reviews" id={id} />')}</p>; }\n`,
			),
		);
		// No cache: a render that does not keep the request asks again.
		const asked = () => api.requests.filter((key) => key === 'news 7').length;
		await answer('product 1');
		const before = asked();
		await to(2);
		await answer('product 2');
		expect(await answer('reviews 2')).toBe('product 2. reviews 2. loading reviews.');
		expect(asked()).toBe(before);
		expect(await answer('news 7')).toBe('product 2. reviews 2. news 7.');
	});

	// The render after an answer can stop at any component and go on in a later task.
	it.each(['state above both areas', 'state inside the outer area', 'a store'])(
		'shows the reviews of the open product when that render is split: %s',
		async (name) => {
			const app = PAGES[name].replace(
				/<Suspense fallback=\{<i>loading reviews.*?<\/Suspense>/,
				(reviews) => `${reviews}${reviews.replaceAll('reviews', 'offers')}`,
			);
			expect(app).toContain('loading offers');
			// The first transition on a page makes its renders divisible.
			startTransition(() => {});
			for (const [id, together] of [
				[2, false],
				[3, true],
			] as const) {
				for (let look = 0, ended = true; ended; look++) {
					const { to, answer, api, page } = await open(app);
					await answer('product 1');
					await to(2);
					let left = look;
					let now = performance.now();
					vi.spyOn(performance, 'now').mockImplementation(() => (left-- === 0 ? (now += 50) : now));
					// The answer alone, or the next update in the same moment.
					await act(async () => {
						api.answer('product 2');
						if (together) api.setId(id);
					});
					ended = left < 0;
					vi.restoreAllMocks();
					if (together) await answer(`product ${id}`);
					await answer('reviews 1', 'offers 1');
					const where = `split at look ${look}`;
					expect(page(), where).toBe(`product ${id}. loading reviews. loading offers.`);
					await answer(`reviews ${id}`, `offers ${id}`);
					expect(page(), where).toBe(`product ${id}. reviews ${id}. offers ${id}.`);
					close();
				}
			}
		},
	);

	it('keeps the state of an inner area that was already shown', async () => {
		const { to, answer, container } = await open(
			ABOVE(
				`<section><Show name="product" id={id} />${REVIEWS('<div><input /><Show name="reviews" id={id} /></div>')}</section>`,
			),
		);
		await answer('product 1', 'reviews 1');
		const input = container.querySelector('input')!;
		input.value = 'typed';
		expect(await to(2)).toBe('loading.');
		expect(await answer('product 2')).toBe('product 2. loading reviews.');
		expect(await answer('reviews 2')).toBe('product 2. reviews 2.');
		expect(container.querySelector('input')).toBe(input);
		expect(input.value).toBe('typed');

		// A second switch while the reviews of the first one are still on their way.
		await to(3);
		await answer('product 3');
		expect(await to(4)).toBe('loading.');
		expect(await answer('product 4')).toBe('product 4. loading reviews.');
		expect(await answer('reviews 3')).toBe('product 4. loading reviews.');
		expect(await answer('reviews 4')).toBe('product 4. reviews 4.');
		expect(container.querySelector('input')).toBe(input);
		expect(input.value).toBe('typed');
	});
});
