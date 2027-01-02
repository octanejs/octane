import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, startTransition } from 'octane';
import { setTransitionFallbackTimeout, getTransitionFallbackTimeout } from 'octane/internal/client';
import { act, mount, type MountResult } from '../_helpers.js';
import { installViewTransitionMocks } from './_helpers/view-transition-mocks.js';
import {
	DeferredSiblings,
	PropAndCounter,
	SeparateBoundaries,
	SeparateValuesPage,
	SharedBoundary,
	ThreeCounters,
	ValuesPage,
	type ValuesControls,
	ViewTransitionBoundaries,
	type TextCache,
} from './_fixtures/parallel-transitions.tsrx';

// Ports of React 19.3's parallel transitions (facebook/react#35392, enabled by
// #37290). Each startTransition outside an event or async Action gets its own
// lane; a lane renders and commits on its own, so a suspended transition no
// longer holds an unrelated one. Updates to the same queue stay entangled.

function createCache() {
	const entries = new Map<string, { promise: Promise<string>; resolve(): void }>();
	const entry = (key: string) => {
		let found = entries.get(key);
		if (found === undefined) {
			let resolve!: (value: string) => void;
			const promise = new Promise<string>((done) => (resolve = done));
			found = { promise, resolve: () => resolve(key) };
			entries.set(key, found);
		}
		return found;
	};
	const cache: TextCache = { read: (key) => entry(key).promise };
	// Keys resolve in order within one act, as data that lands together.
	const resolve = (...keys: string[]) =>
		act(() => {
			for (const key of keys) entry(key).resolve();
		});
	return { cache, resolve, arrive: (key: string) => entry(key).resolve() };
}

/** `pending|optimistic|text` for counter `name`. */
function counter(r: MountResult, name: string): string {
	const root = r.find(`.${name}`);
	return [
		root.querySelector('.pending')!.textContent,
		root.querySelector('.optimistic')!.textContent,
		root.querySelector('.text')!.textContent,
	].join('|');
}

// A failed assertion must not leave a held transition behind for the next test.
const mounted: MountResult[] = [];
afterEach(() => {
	for (const r of mounted.splice(0)) r.unmount();
});

async function mountCounters(App: typeof SeparateBoundaries) {
	const { cache, resolve, arrive } = createCache();
	const r = mount(App, { cache });
	mounted.push(r);
	await resolve('a: 0');
	await resolve('b: 0');
	expect(counter(r, 'a')).toBe('idle|0|a: 0');
	expect(counter(r, 'b')).toBe('idle|0|b: 0');
	return { r, resolve, arrive };
}

describe('parallel transitions', () => {
	it('commits a single suspended transition once its data resolves (control)', async () => {
		const { r, resolve } = await mountCounters(SeparateBoundaries);
		await act(() => r.click('.a .go'));
		expect(counter(r, 'a')).toBe('pending|saving|a: 0');
		await resolve('a: 1');
		expect(counter(r, 'a')).toBe('idle|1|a: 1');
	});

	// ReactTransition-test.js "when multiple transitions update different
	// queues, they entangle" (19.3 asserts independence despite the name).
	it.each([
		['separate boundaries', SeparateBoundaries],
		['one shared boundary', SharedBoundary],
	] as const)('commits an unrelated transition while another is suspended (%s)', async (_, App) => {
		const { r, resolve } = await mountCounters(App);
		await act(() => r.click('.a .go'));
		expect(counter(r, 'a')).toBe('pending|saving|a: 0');
		await act(() => r.click('.b .go'));
		expect(counter(r, 'b')).toBe('pending|saving|b: 0');

		// B's data arrives first: B commits on its own while A stays held.
		await resolve('b: 1');
		expect(counter(r, 'b')).toBe('idle|1|b: 1');
		expect(counter(r, 'a')).toBe('pending|saving|a: 0');

		await resolve('a: 1');
		expect(counter(r, 'a')).toBe('idle|1|a: 1');
		expect(counter(r, 'b')).toBe('idle|1|b: 1');
	});

	it('keeps a second transition on the same queue entangled with the first', async () => {
		const { r, resolve } = await mountCounters(SeparateBoundaries);
		await act(() => r.click('.a .go'));
		await act(() => r.click('.a .go'));
		expect(counter(r, 'a')).toBe('pending|saving|a: 0');

		// Only the latest state renders, so the first transition's data is never needed.
		await resolve('a: 2');
		expect(counter(r, 'a')).toBe('idle|2|a: 2');
	});

	it.each([
		['separate boundaries', SeparateBoundaries],
		['one shared boundary', SharedBoundary],
	] as const)(
		'does not wait for a suspended transition that resolves after a later one (%s)',
		async (_, App) => {
			const { r, resolve } = await mountCounters(App);
			await act(() => r.click('.a .go'));
			await act(() => r.click('.b .go'));

			// A's data arrives first: A commits while B stays held.
			await resolve('a: 1');
			expect(counter(r, 'a')).toBe('idle|1|a: 1');
			expect(counter(r, 'b')).toBe('pending|saving|b: 0');

			await resolve('b: 1');
			expect(counter(r, 'b')).toBe('idle|1|b: 1');
		},
	);

	it('commits a transition whose render pauses, while another one in its boundary waits', async () => {
		const { r, resolve, arrive } = await mountCounters(SharedBoundary);
		await act(() => r.click('.a .go'));
		await act(() => r.click('.b .go'));
		// Each look at the time uses up a render slice.
		let now = performance.now();
		vi.spyOn(performance, 'now').mockImplementation(() => (now += 5));
		try {
			arrive('a: 1');
			await vi.waitFor(() => expect(counter(r, 'a')).toBe('idle|1|a: 1'));
		} finally {
			vi.restoreAllMocks();
		}
		expect(counter(r, 'b')).toBe('pending|saving|b: 0');
		await resolve('b: 1');
		expect(counter(r, 'b')).toBe('idle|1|b: 1');
	});

	it('commits a transition that no longer waits, even if its boundary holds another one', async () => {
		const { cache, resolve } = createCache();
		const loaded = { status: 'fulfilled', value: 'b: 2', then() {} } as unknown as Promise<string>;
		const read = (key: string) => (key === 'b: 2' ? loaded : cache.read(key));
		const r = mount(ThreeCounters, { cache: { read } });
		mounted.push(r);
		await resolve('a: 0', 'b: 0', 'c: 0');
		// The second click on B replaces "b: 1", which never arrives.
		for (const name of ['a', 'b', 'c', 'b']) await act(() => r.click(`.${name} .go`));

		await resolve('a: 1');
		expect(counter(r, 'a')).toBe('idle|1|a: 1');
		expect(counter(r, 'b')).toBe('idle|2|b: 2');
		expect(counter(r, 'c')).toBe('pending|saving|c: 0');

		await resolve('c: 1');
		expect(counter(r, 'c')).toBe('idle|1|c: 1');
	});

	it('does not hold a hook transition behind an unrelated root.render transition', async () => {
		const { cache, resolve } = createCache();
		const r = mount(PropAndCounter, { cache, text: 'u: 0' });
		mounted.push(r);
		await resolve('u: 0', 'b: 0');
		await act(() => startTransition(() => r.root.render(PropAndCounter, { cache, text: 'u: 1' })));
		await act(() => r.click('.b .go'));
		expect(r.find('.u .text').textContent).toBe('u: 0');
		expect(counter(r, 'b')).toBe('pending|saving|b: 0');

		// B's data arrives first: B commits while the root.render transition holds.
		await resolve('b: 1');
		expect(counter(r, 'b')).toBe('idle|1|b: 1');
		expect(r.find('.u .text').textContent).toBe('u: 0');

		await resolve('u: 1');
		expect(r.find('.u .text').textContent).toBe('u: 1');
	});

	describe('with other updates while they wait', () => {
		async function open(Page: typeof ValuesPage) {
			const { cache, resolve, arrive } = createCache();
			const controls = { set: {} } as ValuesControls;
			const r = mount(Page, { cache, controls, root: '0' });
			mounted.push(r);
			const text = () =>
				r
					.findAll('i')
					.filter((node) => (node as HTMLElement).style.display !== 'none')
					.map((node) => node.textContent)
					.join(', ');
			return {
				controls,
				resolve,
				arrive,
				text,
				setRoot: (root: string) => r.root.render(Page, { cache, controls, root }),
				hide: (name: string) => flushSync(() => controls.set.hidden(name)),
			};
		}

		it('waits without end of renders for a deferred value in the same boundary', async () => {
			const { controls, resolve, text } = await open(ValuesPage);
			await act(() => controls.startA(() => controls.set.state('1')));
			await act(() => controls.startB(() => controls.set.other('1')));
			await act(() => controls.set.query('1'));
			const waiting = 'note A B, root 0, query 0, other 0, state 0';
			expect(text()).toBe(waiting);
			await resolve('state 1');
			expect(text()).toBe(waiting);
			await resolve('other 1');
			expect(text()).toBe(waiting);
			await resolve('query 1');
			expect(text()).toBe('note, root 0, query 1, other 1, state 1');
		});

		it('keeps the content when an urgent update follows the data of a deferred value', async () => {
			const { controls, arrive, text } = await open(ValuesPage);
			await act(() => controls.startA(() => controls.set.state('1')));
			await act(() => controls.set.query('1'));
			await act(() => controls.set.note('new note'));
			await act(async () => {
				arrive('query 1');
				for (let i = 0; i < 6; i++) await Promise.resolve();
				flushSync(() => controls.set.query('2'));
			});
			expect(text()).toBe('new note A, root 0, query 0, other 0, state 0');
		});

		it('ends a root.render whose boundary goes after a deferred value showed', async () => {
			const { controls, resolve, hide, setRoot, text } = await open(SeparateValuesPage);
			await act(() => controls.startA(() => setRoot('1')));
			await act(() => controls.set.query('1'));
			await resolve('query 1');
			expect(text()).toBe('note A, query 1, root 0');
			await act(() => hide('root'));
			expect(text()).toBe('note, query 1');
		});

		it('ends a transition whose component an urgent update removes', async () => {
			const { controls, hide, text } = await open(ValuesPage);
			await act(() => controls.startA(() => controls.set.state('1')));
			expect(text()).toBe('note A, root 0, query 0, other 0, state 0');
			await act(() => hide('state'));
			expect(text()).toBe('note, root 0, query 0, other 0');
		});

		it('ends a transition whose component goes while a root.render waits', async () => {
			const { controls, hide, setRoot, text } = await open(ValuesPage);
			await act(() => controls.startA(() => setRoot('1')));
			await act(() => controls.startB(() => controls.set.other('1')));
			expect(text()).toBe('note A B, root 0, query 0, other 0, state 0');
			await act(() => hide('other'));
			expect(text()).toBe('note A, root 0, query 0, state 0');
		});
	});

	describe('with a transition fallback timeout', () => {
		let previousTimeout: number;
		beforeEach(() => {
			vi.useFakeTimers({ shouldAdvanceTime: false });
			previousTimeout = getTransitionFallbackTimeout();
			setTransitionFallbackTimeout(100);
		});
		afterEach(() => {
			setTransitionFallbackTimeout(previousTimeout);
			vi.useRealTimers();
		});

		it('reveals a fallback-hidden boundary when an unrelated group commits with it', async () => {
			const { r, resolve } = await mountCounters(SeparateBoundaries);
			await act(() => r.click('.a .go'));
			await act(() => vi.advanceTimersByTime(150));
			expect(r.findAll('.fallback-a')).toHaveLength(1);
			await act(() => r.click('.b .go'));
			expect(counter(r, 'b')).toBe('pending|saving|b: 0');

			// A's hidden primary stages first, then B's visible hold: two ready groups.
			await resolve('a: 1', 'b: 1');
			expect(r.findAll('.fallback-a')).toHaveLength(0);
			expect(counter(r, 'a')).toBe('idle|1|a: 1');
			expect(counter(r, 'b')).toBe('idle|1|b: 1');
		});

		it.each(['a', 'b'])('keeps the fallback deadline when %s settles first', async (first) => {
			const { r, resolve } = await mountCounters(SharedBoundary);
			await act(() => r.click('.a .go'));
			await act(() => r.click('.b .go'));
			await act(() => vi.advanceTimersByTime(60));

			const other = first === 'a' ? 'b' : 'a';
			await resolve(`${first}: 1`);
			expect(counter(r, first)).toBe(`idle|1|${first}: 1`);
			expect(counter(r, other)).toBe(`pending|saving|${other}: 0`);

			// Settling one counter must not restart the boundary's budget.
			await act(() => vi.advanceTimersByTime(50));
			expect(r.findAll('.fallback')).toHaveLength(1);

			await resolve(`${other}: 1`);
			expect(r.findAll('.fallback')).toHaveLength(0);
			expect(counter(r, other)).toBe(`idle|1|${other}: 1`);
		});

		it('keeps the fallback deadline of three transitions when one settles', async () => {
			const { r, resolve } = await mountCounters(ThreeCounters);
			await resolve('c: 0');
			for (const name of ['a', 'b', 'c']) await act(() => r.click(`.${name} .go`));
			await act(() => vi.advanceTimersByTime(60));
			await resolve('a: 1');
			expect(counter(r, 'a')).toBe('idle|1|a: 1');
			expect(r.findAll('.fallback')).toHaveLength(0);

			await act(() => vi.advanceTimersByTime(50));
			expect(r.findAll('.fallback')).toHaveLength(1);

			await resolve('b: 1', 'c: 1');
			expect(r.findAll('.fallback')).toHaveLength(0);
			expect(counter(r, 'b')).toBe('idle|1|b: 1');
			expect(counter(r, 'c')).toBe('idle|1|c: 1');
		});

		it('keeps a transition pending when its deadline passes right before its turn', async () => {
			const { r, resolve } = await mountCounters(SharedBoundary);
			await act(() => r.click('.a .go'));
			await act(() => r.click('.b .go'));
			// A's data shows, and the next task would render B.
			const observer = new MutationObserver(() => {
				observer.disconnect();
				vi.advanceTimersByTime(100);
			});
			observer.observe(r.container, { characterData: true, childList: true, subtree: true });
			await resolve('a: 1');
			observer.disconnect();
			expect(r.findAll('.fallback')).toHaveLength(1);
			expect(r.find('.b .pending').textContent).toBe('pending');

			await resolve('b: 1');
			expect(r.findAll('.fallback')).toHaveLength(0);
			expect(counter(r, 'a')).toBe('idle|1|a: 1');
			expect(counter(r, 'b')).toBe('idle|1|b: 1');
		});

		it('shows no fallback after the deadline once every transition is on screen', async () => {
			const { cache, resolve } = createCache();
			const loaded = {
				status: 'fulfilled',
				value: 'b: 2',
				then() {},
			} as unknown as Promise<string>;
			const read = (key: string) => (key === 'b: 2' ? loaded : cache.read(key));
			const r = mount(SharedBoundary, { cache: { read } });
			mounted.push(r);
			await resolve('a: 0', 'b: 0');
			for (const name of ['a', 'b', 'b']) await act(() => r.click(`.${name} .go`));
			await resolve('a: 1');
			expect(counter(r, 'a')).toBe('idle|1|a: 1');
			expect(counter(r, 'b')).toBe('idle|2|b: 2');

			await act(() => vi.advanceTimersByTime(150));
			expect(r.findAll('.fallback')).toHaveLength(0);
		});

		it('keeps a waiting transition pending when a superseded thenable settles behind its fallback', async () => {
			const { r, resolve } = await mountCounters(SharedBoundary);
			await act(() => r.click('.a .go'));
			await act(() => r.click('.b .go'));
			await act(() => vi.advanceTimersByTime(150));
			expect(r.findAll('.fallback')).toHaveLength(1);

			// B's data alone cannot reveal the boundary, and A is still waiting. (Behind a
			// timeout fallback, A's optimistic value follows the optimistic revert rule
			// in actions.ts; this case pins only its pending state.)
			await resolve('b: 1');
			expect(r.findAll('.fallback')).toHaveLength(1);
			expect(r.find('.a .pending').textContent).toBe('pending');

			await resolve('a: 1');
			expect(r.findAll('.fallback')).toHaveLength(0);
			expect(counter(r, 'a')).toBe('idle|1|a: 1');
			expect(counter(r, 'b')).toBe('idle|1|b: 1');
		});

		it('reveals every ready group while a view transition defers one of them', async () => {
			const vt = installViewTransitionMocks();
			try {
				const { r, resolve } = await mountCounters(ViewTransitionBoundaries);
				await act(() => r.click('.a .go'));
				await act(() => r.click('.b .go'));
				await act(() => vi.advanceTimersByTime(150));
				expect(r.findAll('.fallback-a')).toHaveLength(1);
				expect(r.findAll('.fallback-b')).toHaveLength(1);

				// Each reveal now waits for its view transition's update callback.
				const updates: Array<() => unknown> = [];
				(document as any).startViewTransition = (input: any) => {
					updates.push(typeof input === 'function' ? input : input.update);
					const done = Promise.resolve();
					return { ready: done, finished: done, updateCallbackDone: done, skipTransition() {} };
				};
				await resolve('a: 1', 'b: 1');
				// Both reveals start their view transitions now: B's does not wait for A's.
				const started = updates.splice(0);
				expect(started).toHaveLength(2);
				await act(async () => {
					for (const update of started) await update();
				});
				expect(r.findAll('.fallback-a')).toHaveLength(0);
				expect(r.findAll('.fallback-b')).toHaveLength(0);
				expect(counter(r, 'a')).toBe('idle|1|a: 1');
				expect(counter(r, 'b')).toBe('idle|1|b: 1');
			} finally {
				vt.restore();
			}
		});
	});

	// ReactDeferredValue-test.js: a root holding its first render on a
	// useDeferredValue initial value also renders the final value. Whichever
	// attempt has all its data first commits. React 19.3 changed only these
	// cases' pre-warm logs; the committed output is the contract.
	describe('a deferred task spawned by a suspended root render', () => {
		async function mountDeferredSiblings() {
			const { cache, resolve } = createCache();
			const r = mount(DeferredSiblings, { cache });
			mounted.push(r);
			await act(() => {});
			expect(r.container.textContent).toBe('');
			// Each value loads, but each attempt still waits on its sibling.
			await resolve('Final');
			expect(r.container.textContent).toBe('');
			await resolve('Loading...');
			expect(r.container.textContent).toBe('');
			return { r, resolve };
		}

		// "if a suspended render spawns a deferred task that suspends on a
		// sibling, we can finish the original task if the original sibling loads
		// first": upstream's steps load the final value's sibling first.
		it('commits the deferred value when its sibling loads first', async () => {
			const { r, resolve } = await mountDeferredSiblings();
			await resolve('Sibling: Final');
			expect(r.container.textContent).toBe('Final Sibling: Final');

			// The initial value is no longer needed.
			await resolve('Sibling: Loading...');
			expect(r.container.textContent).toBe('Final Sibling: Final');
		});

		// "if a suspended render spawns a deferred task that suspends on a
		// sibling, we can switch to the deferred task without finishing the
		// original one": here the initial value's sibling loads first.
		it('commits the initial value first when its sibling loads first', async () => {
			const { r, resolve } = await mountDeferredSiblings();
			await resolve('Sibling: Loading...');
			expect(r.container.textContent).toBe('Loading... Sibling: Loading...');

			await resolve('Sibling: Final');
			expect(r.container.textContent).toBe('Final Sibling: Final');
		});
	});
});
