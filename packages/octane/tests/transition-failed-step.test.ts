import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from './_helpers';
import { createRoot, flushSync } from '../src/index.js';
import { BasketPage, HostedPage, Page, PartsPage } from './_fixtures/transition-failed-step.tsrx';

type Options = {
	hidden?: boolean;
	/** The @try has a @pending of its own. */
	pending?: boolean;
	/** The fallback of the @catch around the part, and of the one further out. */
	near: string | Error | Promise<string>;
	far?: string | Error;
	/** The one further out has a @try of its own. Its part fails, and so does its fallback. */
	inner?: Error;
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
		setTitle: (title: string) => void;
		setPrice: (price: string) => void;
		setShelf: (name: string) => void;
		setMode: (mode: string) => void;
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
		// React's isPending is true in all of them.
		expect(visible()).toBe(`${pending ? 'idle' : 'updating'}. title old. price 10.`);
		await act(async () => load('sorry:'));
		expect(visible()).toBe('idle. sorry: no price.');
		expect(uncaught).toEqual([]);
	});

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
		// Another page whose error did reach the next @catch changes nothing here.
		await (await mountPage({ ...c, near, far: 'sorry:' })).fail(c.steps);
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

	it('keeps the rest of the page if both fail while the @try itself renders', async () => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		const { page, uncaught, visible } = await mountPage({ near, far });
		await act(async () =>
			page.start(() => {
				page.setShelf('new');
				page.setPrice('unknown');
			}),
		);
		expect(visible()).toBe('idle.');
		expect(uncaught).toEqual([]);
		expect(log).toHaveBeenCalledExactlyOnceWith(expect.any(String), far);
	});
});
