import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from './_helpers';
import { createRoot, flushSync, startTransition } from '../src/index.js';
import { getTransitionFallbackTimeout, setTransitionFallbackTimeout } from 'octane/internal/client';
import {
	BasketPage,
	DraftPage,
	HostedPage,
	LeavePage,
	NewsPage,
	NotePage,
	OrderPage,
	Page,
	PartsPage,
	StockPage,
} from './_fixtures/transition-failed-step.tsrx';

type Options = {
	hidden?: boolean;
	/** The @try has a @pending of its own. */
	pending?: boolean;
	/** The fallback of the @catch around the part, and of the one further out. */
	near: string | Error | Promise<string>;
	far?: string | Error;
	/** The one further out has a @try of its own. Its part fails, and so does its fallback. */
	inner?: Error;
	/** Another @try with a @pending is around the slow one, or around the part in it. */
	around?: boolean;
	inside?: boolean;
	/** Called by each slow component. */
	work?: () => void;
};

const roots: (() => void)[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	roots.splice(0).forEach((remove) => remove());
});

async function mountPage(options: Options, Component = Page, props = {}) {
	const container = document.body.appendChild(document.createElement('div'));
	const caught: string[] = [];
	const uncaught: string[] = [];
	const page = { ...options, parts: {} } as Options & {
		start: (update: () => void) => void;
		parts: Record<'picture' | 'rating' | 'stock', (failed: string) => void>;
		setBasket: (basket: string) => void;
		setNote: (note: string | Promise<string>) => void;
		setVisits: (visits: number) => void;
		setDetails: (details: string | Promise<string>) => void;
		setTitle: (title: string) => void;
		setPrice: (price: string) => void;
		setLines: (lines: (string | Promise<string> | null)[]) => void;
		setShelf: (name: string) => void;
		setMode: (mode: string) => void;
		leave: () => void;
	};
	const root = createRoot(container, {
		onCaughtError: (error) => caught.push((error as Error).message),
		onUncaughtError: (error) => uncaught.push((error as Error).message),
	});
	roots.push(() => (root.unmount(), container.remove()));
	await act(async () => root.render(Component, { ...props, page }));
	return {
		page,
		caught,
		uncaught,
		/** Fails in the first step of a transition, or in the one after it. */
		fail: (steps: number, first = () => page.setTitle('new')) =>
			act(async () => {
				// Each look at the clock uses up the time of a step.
				let now = 0;
				if (steps > 1) vi.spyOn(performance, 'now').mockImplementation(() => (now += 10));
				page.start(() => {
					if (steps > 1) first();
					page.setPrice('unknown');
				});
			}),
		visible: () =>
			[...container.querySelectorAll('p')]
				.filter((p) => p.style.display !== 'none')
				.map((p) => p.textContent)
				.join('')
				.trim(),
	};
}

describe('a transition that fails while another one waits for data', () => {
	async function mountNews(around: boolean) {
		let load!: (note: string) => void;
		const note = new Promise<string>((resolve) => (load = resolve));
		const news = await mountPage({ near: 'sorry:', around }, NewsPage);
		await act(async () => news.page.setNote('old note'));
		await act(async () => startTransition(() => news.page.setNote(note)));
		return { ...news, load: () => act(async () => load('new note')) };
	}

	// As in React 19.3, where transitions are independent. In React 19.2, the error waits too.
	it.each([1, 2])('shows its error if that one waits in a @try: step %i', async (steps) => {
		const { caught, fail, visible, load } = await mountNews(true);
		await fail(steps);
		expect(visible()).toBe('idle. old note. sorry: no price.');
		await load();
		expect(visible()).toBe('idle. new note. sorry: no price.');
		expect(caught).toEqual(['no price']);
	});

	it.each([1, 2])('waits with it if the whole page waits: step %i', async (steps) => {
		const { caught, fail, visible, load } = await mountNews(false);
		await fail(steps);
		expect(visible()).toBe('updating. old note. title old. price 10.');
		expect(caught).toEqual([]);
		await load();
		expect(visible()).toBe('idle. new note. sorry: no price.');
		expect(caught).toEqual(['no price']);
	});

	it('shows no error if an update repairs the part while the whole page waits', async () => {
		const { page, caught, fail, visible, load } = await mountNews(false);
		await fail(1);
		await act(async () => page.setPrice('12'));
		expect(visible()).toBe('idle. old note. title old. price 12.');
		await load();
		expect(visible()).toBe('idle. new note. title old. price 12.');
		expect(caught).toEqual([]);
	});

	it('reports its error once, when it shows, although updates render it again before', async () => {
		let load!: (note: string) => void;
		const note = new Promise<string>((resolve) => (load = resolve));
		const { page, caught, fail, visible } = await mountPage({ near: 'sorry:' }, DraftPage);
		await act(async () => page.setNote(note));
		await fail(1);
		await act(async () => page.setTitle('new'));
		await act(async () => page.setTitle('newest'));
		expect(visible()).toBe('updating. old note. title newest. price 10.');
		expect(caught).toEqual([]);
		await act(async () => load('new note'));
		expect(visible()).toBe('idle. new note. sorry: no price.');
		expect(caught).toEqual(['no price']);
	});
});

// The results are those of React 19.2.7, unless a test says otherwise.
describe('a fallback mounted by a failed transition', () => {
	const cases = [true, false].flatMap((pending) =>
		[1, 2].map((steps) => ({
			name: `${pending ? 'own' : 'no'} @pending, step ${steps}`,
			pending,
			steps,
		})),
	);
	const everywhere = [true, false].flatMap((hidden) =>
		cases.map((c) => ({ ...c, name: `${hidden ? 'hidden tab' : 'visible'}, ${c.name}`, hidden })),
	);
	const near = new Error('fallback failed');
	const far = new Error('next fallback failed');

	function loading() {
		let load!: (text: string) => void;
		const text = new Promise<string>((resolve) => (load = resolve));
		return { text, load };
	}

	it.each(cases)('waits in a hidden tab: $name', async ({ pending, steps }) => {
		const { text, load } = loading();
		const { page, caught, uncaught, fail, visible } = await mountPage({
			hidden: true,
			pending,
			near: text,
		});
		await fail(steps);
		expect(uncaught).toEqual([]);
		expect(visible()).toBe('idle.');
		await act(async () => load('sorry:'));
		await act(async () => page.setMode('visible'));
		expect(visible()).toBe('idle. sorry: no price.');
		expect({ caught, uncaught }).toEqual({ caught: ['no price'], uncaught: [] });
	});

	it.each(cases)('waits on the visible page: $name', async ({ pending, steps }) => {
		const { text, load } = loading();
		const { uncaught, fail, visible } = await mountPage({ pending, near: text });
		await fail(steps);
		expect(uncaught).toEqual([]);
		expect(visible()).toBe('updating. title old. price 10.');
		await act(async () => load('sorry:'));
		expect(visible()).toBe('idle. sorry: no price.');
		expect(uncaught).toEqual([]);
	});

	it.each(cases)('ends when the visitor leaves while it waits: $name', async (options) => {
		const { page, uncaught, fail, visible } = await mountPage(
			{ ...options, near: loading().text },
			LeavePage,
		);
		await fail(options.steps);
		expect(visible()).toBe('updating. title old. price 10.');
		await act(async () => page.leave());
		expect(visible()).toBe('idle. next page.');
		expect(uncaught).toEqual([]);
	});

	it.each(cases)('lets an ordinary update through while it waits: $name', async (options) => {
		const { text, load } = loading();
		const { page, caught, uncaught, fail, visible } = await mountPage({ ...options, near: text });
		await fail(options.steps);
		await act(async () => page.setTitle('of a click'));
		expect(visible()).toBe('updating. title of a click. price 10.');
		await act(async () => load('sorry:'));
		expect(visible()).toBe('idle. sorry: no price.');
		expect(uncaught).toEqual([]);
		// Without a @pending, onCaughtError gets the error twice. React reports it once.
		if (options.pending) expect(caught).toEqual(['no price']);
	});

	it.each([1, 2].flatMap((steps) => [0, 1].map((visits) => ({ steps, visits }))))(
		'keeps the state of a part that waits next to it: step $steps, $visits visits',
		async ({ steps, visits }) => {
			const note = loading();
			const { text, load } = loading();
			const { page, uncaught, fail, visible } = await mountPage({ near: text }, NotePage);
			await act(async () => page.setNote(note.text));
			await fail(steps);
			if (visits) await act(async () => page.setVisits(visits));
			expect(visible()).toBe(`updating. visits ${visits}. loading note.`);
			await act(async () => note.load('note'));
			expect(visible()).toBe(`updating. visits ${visits}. title old. price 10. note.`);
			await act(async () => load('sorry:'));
			expect(visible()).toBe(`idle. visits ${visits}. sorry: no price.`);
			expect(uncaught).toEqual([]);
		},
	);

	it.each(['before', 'after'])(
		'an ordinary update repairs a part whose @catch waits, %s the data next to it is there',
		async (order) => {
			const note = loading();
			const { text, load } = loading();
			const { page, caught, uncaught, fail, visible } = await mountPage({ near: text }, NotePage);
			await act(async () => page.setNote(note.text));
			await fail(1);
			if (order === 'after') await act(async () => note.load('note'));
			await act(async () => page.setPrice('12'));
			expect(visible()).toContain(order === 'after' ? 'price 12. note.' : 'loading note.');
			await act(async () => note.load('note'));
			await act(async () => load('sorry:'));
			expect(visible()).toBe('idle. visits 0. title old. price 12. note.');
			expect({ caught, uncaught }).toEqual({ caught: [], uncaught: [] });
		},
	);

	/** The time of a step is up each time a fallback next to the part starts to render. */
	function runOutInFallback(page: Options) {
		let now = 0;
		vi.spyOn(performance, 'now').mockImplementation(() => now);
		const { near } = page;
		Object.defineProperty(page, 'near', { get: () => ((now += 10), near) });
	}

	it.each([true, false])(
		'waits on the visible page if the time runs out in it, own @pending: %s',
		async (pending) => {
			const { text, load } = loading();
			const { page, uncaught, fail, visible } = await mountPage({ pending, near: text });
			runOutInFallback(page);
			await fail(1);
			expect(visible()).toBe('updating. title old. price 10.');
			await act(async () => load('sorry:'));
			expect(visible()).toBe('idle. sorry: no price.');
			expect(uncaught).toEqual([]);
		},
	);

	it.each(cases)('a hidden tab holds nothing back: $name', async ({ pending, steps }) => {
		const { page, uncaught, fail, visible } = await mountPage(
			{ pending, near: loading().text },
			BasketPage,
		);
		await fail(steps, () => page.setBasket('full'));
		if (steps === 1) await act(async () => page.start(() => page.setBasket('full')));
		expect(visible()).toBe('idle. basket full.');
		expect(uncaught).toEqual([]);
	});

	it.each(['ordinary update', 'flushSync'])(
		'three slow parts fail one by one: %s',
		async (kind) => {
			let now = 0;
			vi.spyOn(performance, 'now').mockImplementation(() => now);
			const { text, load } = loading();
			const { page, uncaught, visible } = await mountPage(
				{ near: text, work: () => (now += 10) },
				PartsPage,
			);
			await act(async () =>
				page.start(() => {
					page.parts.stock('failed');
					page.parts.rating('failed');
					page.setBasket('full');
				}),
			);
			const update = kind === 'flushSync' ? flushSync : (run: () => void) => run();
			await act(async () => update(() => page.parts.picture('failed')));
			await act(async () => page.parts.stock('failed again'));
			await act(async () => load('sorry'));
			expect(uncaught).toEqual([]);
			expect(visible()).toBe('idle. basket full. no picture failed. sorry');
		},
	);

	// How long a component takes. After 5 seconds, a transition finishes without a pause.
	const slow = [0, 10, 6000];

	/** Mounts StockPage, and updates the basket and lets a part fail in one transition. */
	async function failSlowly(time: number, options: Options) {
		let now = 0;
		vi.spyOn(performance, 'now').mockImplementation(() => now);
		const mounted = await mountPage({ ...options, work: () => (now += time) }, StockPage);
		const { page } = mounted;
		await act(async () =>
			page.start(() => {
				page.setBasket('full');
				page.parts.stock('failed');
			}),
		);
		return mounted;
	}

	it.each(
		slow.flatMap((time) => [
			{ name: `${time} ms`, time, options: {} },
			{ name: `${time} ms, another @pending around it`, time, options: { around: true } },
			{ name: `${time} ms, another @pending inside it`, time, options: { inside: true } },
		]),
	)('shows a slow one when its data is there: $name', async ({ time, options }) => {
		const { text, load } = loading();
		const { caught, uncaught, visible } = await failSlowly(time, { near: text, ...options });
		expect(visible()).toContain('basket empty. stock. details. rating.');
		await act(async () => load('sorry'));
		expect(visible()).toBe('idle. basket full. no stock failed. sorry');
		expect({ caught, uncaught }).toEqual({ caught: ['stock failed'], uncaught: [] });
	});

	it.each(slow)('gives the error of a slow one to the next @catch: %i ms', async (time) => {
		const { caught, uncaught, visible } = await failSlowly(time, { near, far: 'sorry:' });
		expect(visible()).toBe('idle. basket full. sorry: fallback failed.');
		expect({ caught, uncaught }).toEqual({ caught: ['fallback failed'], uncaught: [] });
	});

	it.each(slow)('removes the root if a slow one and the next one fail: %i ms', async (time) => {
		const { caught, uncaught, visible } = await failSlowly(time, { near, far });
		expect({ caught, uncaught }).toEqual({ caught: [], uncaught: ['next fallback failed'] });
		expect(visible()).toBe('');
	});

	// React removes the root here.
	it.each(slow)('keeps the rest of the page without a next @catch: %i ms', async (time) => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		const { caught, uncaught, visible } = await failSlowly(time, { near });
		expect(visible()).toBe('idle. basket full.');
		expect({ caught, uncaught }).toEqual({ caught: [], uncaught: [] });
		expect(log).toHaveBeenCalledExactlyOnceWith(expect.any(String), near);
	});

	it.each(slow.flatMap((time) => [true, false].map((waits) => ({ time, waits }))))(
		'keeps what shows until a slow one has its data: $time ms, @pending shows: $waits',
		async ({ time, waits }) => {
			let now = 0;
			vi.spyOn(performance, 'now').mockImplementation(() => now);
			const { text, load } = loading();
			const { page, caught, uncaught, visible } = await mountPage(
				{ near: text, work: () => (now += time) },
				OrderPage,
			);
			if (waits)
				await act(async () => page.setLines(['title. ', 'price. ', new Promise(() => {})]));
			await act(async () => page.start(() => page.setLines(['new title. ', null, 'total. '])));
			expect(visible()).toMatch(waits ? /loading order\.$/ : /title\. price\. total\.$/);
			await act(async () => load('sorry:'));
			expect(visible()).toBe('idle. sorry: no price. total.');
			expect({ caught, uncaught }).toEqual({ caught: ['no price'], uncaught: [] });
		},
	);

	// React never shows @pending here, it has no such timeout.
	it('shows a slow one after a timeout showed @pending', async () => {
		let now = 0;
		vi.spyOn(performance, 'now').mockImplementation(() => now);
		const { text, load } = loading();
		const details = loading();
		const { page, caught, uncaught, visible } = await mountPage(
			{ near: text, work: () => (now += 10) },
			StockPage,
		);
		const timeout = getTransitionFallbackTimeout();
		setTransitionFallbackTimeout(1);
		try {
			await act(async () =>
				page.start(() => {
					page.setDetails(details.text);
					page.parts.rating('failed');
				}),
			);
			await vi.waitFor(() => expect(visible()).toContain('loading.'));
		} finally {
			setTransitionFallbackTimeout(timeout);
		}
		await act(async () => details.load('new details. '));
		await act(async () => load('sorry'));
		expect(visible()).toBe('idle. basket empty. no rating failed. sorry');
		expect({ caught, uncaught }).toEqual({ caught: ['rating failed'], uncaught: [] });
	});

	it.each(everywhere)('gives its own error to the next @catch: $name', async (c) => {
		const { page, uncaught, fail, visible } = await mountPage({ ...c, near, far: 'sorry:' });
		await fail(c.steps);
		if (c.hidden) await act(async () => page.setMode('visible'));
		expect(visible()).toBe('idle. sorry: fallback failed.');
		expect(uncaught).toEqual([]);
	});

	it.each(everywhere)('removes the root if the next one fails too: $name', async (c) => {
		const { caught, uncaught, fail, visible } = await mountPage({ ...c, near, far });
		await fail(c.steps);
		expect({ caught, uncaught }).toEqual({ caught: [], uncaught: ['next fallback failed'] });
		expect(visible()).toBe('');
	});

	// React removes the root in both cases below.
	it.each(everywhere)('keeps the rest of the page without a next @catch: $name', async (c) => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		// Other pages whose fallback failed or waited change nothing here.
		await (await mountPage({ ...c, near, far: 'sorry:' })).fail(c.steps);
		await failSlowly(10, { near: loading().text, around: true });
		const { uncaught, fail, visible } = await mountPage({ ...c, near });
		await fail(c.steps);
		expect(visible()).toBe('idle.');
		expect(uncaught).toEqual([]);
		expect(log).toHaveBeenCalledExactlyOnceWith(expect.any(String), near);
	});

	it.each([...cases, { name: 'ordinary update', pending: false, steps: 0 }])(
		'keeps it after a page inside another renderer passed an error on: $name',
		async ({ pending, steps }) => {
			vi.spyOn(console, 'error').mockImplementation(() => {});
			const passedOn: unknown[] = [];
			const hosted = await mountPage({ pending, near }, HostedPage, {
				[Symbol.for('octane.renderer-region.owner')]: {
					active: true,
					readContext: () => undefined,
					routeError: (error: unknown) => (passedOn.push(error), true),
					routeSuspense: () => false,
					registerDispose: () => () => {},
				},
			});
			if (steps) await hosted.fail(steps);
			else await act(async () => hosted.page.setPrice('unknown'));
			expect(passedOn).toEqual([near]);
			const { uncaught, fail, visible } = await mountPage({ near });
			await fail(1);
			expect(visible()).toBe('idle.');
			expect(uncaught).toEqual([]);
		},
	);

	it.each(cases)('keeps a next fallback in which both fail: $name', async (c) => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		const { uncaught, fail, visible } = await mountPage({ ...c, near, far: 'sorry:', inner: far });
		await fail(c.steps);
		expect(visible()).toBe('idle. sorry: fallback failed.');
		expect(uncaught).toEqual([]);
		expect(log).toHaveBeenCalledExactlyOnceWith(expect.any(String), far);
	});

	it.each([
		['', () => {}],
		[', and the time runs out in the first fallback', runOutInFallback],
	])(
		'keeps the rest of the page if both fail while the @try itself renders%s',
		async (_, start) => {
			const log = vi.spyOn(console, 'error').mockImplementation(() => {});
			const { page, uncaught, visible } = await mountPage({ near, far });
			start(page);
			await act(async () =>
				page.start(() => {
					page.setShelf('new');
					page.setPrice('unknown');
				}),
			);
			expect(visible()).toBe('idle.');
			expect(uncaught).toEqual([]);
			expect(log).toHaveBeenCalledExactlyOnceWith(expect.any(String), far);
		},
	);
});
