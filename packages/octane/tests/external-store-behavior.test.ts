import { describe, it, expect, vi } from 'vitest';
import { act, mount, flushEffects } from './_helpers';
import { flushSync, startTransition } from '../src/index.js';
import { setIsOctaneActEnvironment } from '../src/internal/client.js';
import { createScope } from 'octane/signals';
import {
	CrossComponentStoreApp,
	HeldSelectionBoundary,
	HiddenRetryBoundary,
	makeStore,
	PairedStoreConsumer,
	RenderPhaseStoreConsumer,
	StoreConsumer,
	StorePriorityBoundary,
	KeyedConsumer,
	ThrowBoundary,
	SiblingApp,
} from './_fixtures/external-store-behavior.tsrx';

// A promise use() reads synchronously, as React does for a settled thenable.
function fulfilled<T>(value: T): Promise<T> {
	return Object.assign(Promise.resolve(value), { status: 'fulfilled', value });
}

function deferredValue<T>(value: T): { promise: Promise<T>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<T>((complete) => {
		resolve = () => complete(value);
	});
	return { promise, resolve };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((complete) => {
		resolve = complete;
	});
	return { promise, resolve };
}

// These consumers use inline selectors, matching common Zustand and query-store
// usage. The assertions stay at the public boundary: selected DOM state,
// subscription cleanup, error routing, and consistency during commit updates.
describe('useSyncExternalStore — live selectors and commit updates', () => {
	it('a real store change still updates the DOM', () => {
		const store = makeStore(1);
		const r = mount(StoreConsumer, { store });
		flushEffects();
		expect(r.find('.uc').textContent).toBe('1');

		flushSync(() => store.setState(42));
		flushEffects();
		expect(r.find('.uc').textContent).toBe('42');
		r.unmount();
	});

	it('uses the latest props-dependent selector when the store changes', () => {
		const store = makeStore({ a: 10, b: 10 });
		const r = mount(KeyedConsumer, { store, k: 'a' });
		flushEffects();
		expect(r.find('.kc').textContent).toBe('10');

		// Change the selector while both fields still have the same value.
		r.update(KeyedConsumer, { store, k: 'b' });
		flushEffects();
		expect(r.find('.kc').textContent).toBe('10');

		// Only the newly selected field changes. A stale selector would leave the
		// consumer showing 10 instead of the current value.
		flushSync(() => store.setState({ a: 10, b: 99 }));
		flushEffects();
		expect(r.find('.kc').textContent).toBe('99');
		r.unmount();
	});

	it('throw-after-read routes to @catch cleanly and does not loop', () => {
		const store = makeStore(5);
		const r = mount(ThrowBoundary, { store });
		flushEffects();
		expect(r.find('.tc').textContent).toBe('5');

		// A notify drives the snapshot negative → ThrowConsumer reads it then throws.
		flushSync(() => store.setState(-3));
		flushEffects();
		expect(r.find('.err').textContent).toBe('err:boom-3');
		// The throwing consumer unmounted and released its subscription.
		expect(store.listenerCount()).toBe(0);
		r.unmount();
	});

	it('a sibling layout effect mutating+notifying during commit converges without tearing', () => {
		const store = makeStore(0);
		const r = mount(SiblingApp, { store, to: 5 });
		flushEffects();
		// The consumer mounted reading 0, the sibling layout effect set the store to
		// 5 during the same commit; the consumer must converge to the final value.
		expect(r.find('.uc').textContent).toBe('5');
		r.unmount();
	});

	it('reads the latest values from both stores when their notifications share a render', () => {
		const first = makeStore(0);
		const second = makeStore(10);
		const r = mount(PairedStoreConsumer, { first, second });
		flushEffects();
		const output = r.find('#paired-store-value');
		expect(output.textContent).toBe('0:10');

		flushSync(() => {
			first.setState(1);
			second.setState(11);
			first.setState(2);
			second.setState(12);
		});
		expect(r.find('#paired-store-value')).toBe(output);
		expect(output.textContent).toBe('2:12');

		flushSync(() => {
			second.setState(13);
			first.setState(0);
		});
		expect(output.textContent).toBe('0:13');
		r.unmount();
		flushEffects();
		expect(first.listenerCount()).toBe(0);
		expect(second.listenerCount()).toBe(0);
	});

	it('replays a store change made after its snapshot was read during render', () => {
		const store = makeStore(0);
		const observations: Array<{ snapshot: number; current: number }> = [];
		const r = mount(RenderPhaseStoreConsumer, {
			store,
			observeCommit: (snapshot: number, current: number) => {
				observations.push({ snapshot, current });
			},
		});
		flushEffects();
		observations.length = 0;

		flushSync(() => store.setState(1));
		expect(r.find('#render-phase-store-value').textContent).toBe('value:2');
		expect(observations).toContainEqual({ snapshot: 2, current: 2 });
		// A layout effect must not observe the abandoned render's stale snapshot.
		expect(observations.every(({ snapshot, current }) => snapshot === current)).toBe(true);
		r.unmount();
	});

	it('external-store changes remain urgent inside transitions', async () => {
		const store = makeStore(0);
		const first = deferred();
		const next = deferred();
		const r = mount(StorePriorityBoundary, {
			store,
			firstPending: first.promise,
			nextPending: next.promise,
		});
		flushEffects();
		try {
			flushSync(() => startTransition(() => store.setState(1)));
			expect(r.find('#store-priority-value').textContent).toBe('value:0');
			expect(r.find('#store-priority-fallback').textContent).toBe('loading');

			await act(() => first.resolve());
			expect(r.find('#store-priority-value').textContent).toBe('value:1');
			expect(r.container.querySelector('#store-priority-fallback')).toBeNull();

			flushSync(() => {
				startTransition(() => store.setState(2));
				store.setState(3);
			});
			// The second notification is urgent before the transition gets to render.
			// It must show the fallback, not begin holding the previous screen.
			expect(r.find('#store-priority-fallback').textContent).toBe('loading');

			await act(() => next.resolve());
			expect(r.find('#store-priority-value').textContent).toBe('value:3');
			expect(r.container.querySelector('#store-priority-fallback')).toBeNull();
		} finally {
			r.unmount();
			flushEffects();
		}
	});

	describe('a root.render transition that suspends into a held boundary', () => {
		function heldSelection(k: 'a' | 'b' | 'c', pending: Promise<void>, tail = pending) {
			const store = makeStore({ a: 0, b: 0, c: 0 });
			let setCount!: (count: number) => void;
			const expose = (set: (count: number) => void) => (setCount = set);
			const props = { store, pending, tail, expose };
			const r = mount(HeldSelectionBoundary, { ...props, k });
			flushEffects();
			const render = (next: 'a' | 'b' | 'c') =>
				r.root.render(HeldSelectionBoundary, { ...props, k: next });
			const shown = () => [
				r.find('#held-selection-label').textContent,
				r.find('#held-selection-value').textContent,
			];
			const count = () => r.find('#held-selection-count').textContent;
			return { r, store, render, shown, setCount: (next: number) => setCount(next), count };
		}

		it('keeps the store selection of the screen it holds live', async () => {
			const pending = deferred();
			const { r, store, render, shown } = heldSelection('a', pending.promise);
			try {
				await act(() => startTransition(() => render('b')));
				// The whole root holds, including the content outside the boundary.
				expect(shown()).toEqual(['a', 'a:0']);

				// The held screen still selects `a`, so this notification must update it
				// in place rather than show the fallback for the transition's `b`.
				await act(() => store.setState({ a: 1, b: 0, c: 0 }));
				expect(shown()).toEqual(['a', 'a:1']);
				expect(r.container.querySelector('#held-selection-fallback')).toBeNull();

				await act(() => pending.resolve());
				expect(shown()).toEqual(['b', 'b:0']);
			} finally {
				r.unmount();
				flushEffects();
			}
		});

		it('keeps holding when the retried request suspends again', async () => {
			const pending = deferred();
			const tail = deferred();
			const { r, store, render, shown } = heldSelection('a', pending.promise, tail.promise);
			try {
				await act(() => startTransition(() => render('b')));
				await act(() => pending.resolve());
				expect(shown()).toEqual(['a', 'a:0']);

				await act(() => store.setState({ a: 1, b: 0, c: 0 }));
				expect(shown()).toEqual(['a', 'a:1']);
				expect(r.container.querySelector('#held-selection-fallback')).toBeNull();

				await act(() => tail.resolve());
				expect(shown()).toEqual(['b', 'b:0']);
			} finally {
				r.unmount();
				flushEffects();
			}
		});

		it('keeps a memoized transition update that rendered with the dropped request', async () => {
			const pending = deferred();
			const { r, render, shown, setCount, count } = heldSelection('a', pending.promise);
			try {
				// The root's render skips the memoized counter, which renders its own
				// update in the drain that drops the root request.
				await act(() => {
					startTransition(() => setCount(1));
					startTransition(() => render('b'));
				});
				expect(shown()).toEqual(['a', 'a:0']);

				await act(() => pending.resolve());
				expect(shown()).toEqual(['b', 'b:0']);
				expect(count()).toBe('1');
			} finally {
				r.unmount();
				flushEffects();
			}
		});

		it('lets a later urgent root.render replace the held request', async () => {
			const pending = deferred();
			const { r, render, shown } = heldSelection('a', pending.promise);
			try {
				await act(() => startTransition(() => render('b')));
				await act(() => render('c'));
				expect(shown()).toEqual(['c', 'c:0']);

				// The superseded request does not come back when its data arrives.
				await act(() => pending.resolve());
				expect(shown()).toEqual(['c', 'c:0']);
				expect(r.container.querySelector('#held-selection-fallback')).toBeNull();
			} finally {
				r.unmount();
				flushEffects();
			}
		});
	});

	it('warns when another rendering component notifies an already-pending store reader', () => {
		const store = makeStore(0);
		const r = mount(CrossComponentStoreApp, { store, next: null });
		flushEffects();
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			flushSync(() => {
				store.setState(1);
				r.root.render(CrossComponentStoreApp, { store, next: 2 });
			});
			expect(r.find('#pending-store-value').textContent).toBe('value:2');
			expect(
				error.mock.calls.some(([message]) =>
					String(message).includes('while rendering a different component'),
				),
			).toBe(process.env.NODE_ENV !== 'production');
		} finally {
			error.mockRestore();
			r.unmount();
			flushEffects();
		}
	});

	it('keeps the outside-act diagnostic for a changed store whose reader is already pending', () => {
		const store = makeStore(0);
		const r = mount(StoreConsumer, { store });
		flushEffects();
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			setIsOctaneActEnvironment(false);
			store.setState(1);
			error.mockClear();
			setIsOctaneActEnvironment(true);
			store.setState(2);
			expect(
				error.mock.calls.some(([message]) => String(message).includes('not wrapped in act')),
			).toBe(process.env.NODE_ENV !== 'production');

			setIsOctaneActEnvironment(false);
			flushSync(() => {});
			expect(r.find('.uc').textContent).toBe('2');
		} finally {
			setIsOctaneActEnvironment(false);
			error.mockRestore();
			r.unmount();
			flushEffects();
		}
	});
});

// Updates that reach a reader while a sibling holds its boundary on the fallback
// must still show when the boundary reveals, whatever sits between them.
describe('useSyncExternalStore — updates while a Suspense boundary is hidden', () => {
	type Shape = 'plain-wrapper' | 'memo-wrapper' | 'memo-reader';

	function hiddenRetry(shape: Shape, held: Promise<string> = fulfilled('held')) {
		const store = makeStore(0);
		const scope = createScope({ scopeKey: 'hidden-retry-' + shape });
		const n$ = scope.signal$('n', 1);
		let setCount!: (count: number) => void;
		const expose = (next: (count: number) => void) => {
			setCount = next;
		};
		const hold = deferred();
		const props = {
			store,
			n$,
			expose,
			ready: fulfilled('ready'),
			held,
			hold: hold.promise,
			shape,
			pending: null as Promise<void> | null,
		};
		const r = mount(HiddenRetryBoundary, props);
		flushEffects();
		const pending = deferred();
		return {
			r,
			store,
			hold,
			setN: (next: number) => n$.set(next),
			setCount: (next: number) => setCount(next),
			value: () => r.find('#hidden-retry-value').textContent,
			showsFallback: () => r.container.querySelector('#hidden-retry-fallback') !== null,
			async suspend() {
				await act(() => r.update(HiddenRetryBoundary, { ...props, pending: pending.promise }));
				expect(r.container.querySelector('#hidden-retry-fallback')).not.toBeNull();
				// The reader keeps its store subscription while the fallback shows.
				expect(store.listenerCount()).toBe(1);
			},
			async reveal() {
				await act(() => pending.resolve());
				expect(r.container.querySelector('#hidden-retry-fallback')).toBeNull();
			},
			dispose() {
				r.unmount();
				flushEffects();
				scope.dispose();
			},
		};
	}

	it.each<Shape>(['plain-wrapper', 'memo-wrapper', 'memo-reader'])(
		'shows a store change made while hidden (%s)',
		async (shape) => {
			const t = hiddenRetry(shape);
			try {
				expect(t.value()).toBe('1|0|0|ready');
				await t.suspend();
				await act(() => t.store.setState(1));
				await t.reveal();
				expect(t.value()).toBe('1|0|1|ready');
			} finally {
				t.dispose();
			}
		},
	);

	it.each<Shape>(['plain-wrapper', 'memo-wrapper', 'memo-reader'])(
		'shows a store change batched with an equal derived update while hidden (%s)',
		async (shape) => {
			const t = hiddenRetry(shape);
			try {
				await t.suspend();
				// The parity stays 1, so only the store change alters the output.
				await act(() => {
					t.setN(3);
					t.store.setState(1);
				});
				await t.reveal();
				expect(t.value()).toBe('1|0|1|ready');
			} finally {
				t.dispose();
			}
		},
	);

	it.each<Shape>(['plain-wrapper', 'memo-wrapper', 'memo-reader'])(
		'shows local state and a store change made while hidden (%s)',
		async (shape) => {
			const t = hiddenRetry(shape);
			try {
				await t.suspend();
				await act(() => {
					t.setCount(1);
					t.store.setState(1);
				});
				await t.reveal();
				expect(t.value()).toBe('1|1|1|ready');
			} finally {
				t.dispose();
			}
		},
	);

	// While the store holds 2 the reader reads another promise first, then
	// suspends. Reverting the store restores the committed inputs without
	// scheduling an update, so the reveal must not reuse that attempt's reads.
	it.each<Shape>(['plain-wrapper', 'memo-wrapper', 'memo-reader'])(
		'reveals current reads once the original data settles after a reverted store change suspended the retry (%s)',
		async (shape) => {
			const t = hiddenRetry(shape);
			try {
				await t.suspend();
				await act(() => t.store.setState(2));
				expect(t.showsFallback()).toBe(true);
				await act(() => t.store.setState(0));
				await t.reveal();
				expect(t.value()).toBe('1|0|0|ready');
			} finally {
				t.hold.resolve();
				t.dispose();
			}
		},
	);

	it.each<Shape>(['plain-wrapper', 'memo-wrapper', 'memo-reader'])(
		'reveals once the original data settles when the reverted read is still pending (%s)',
		async (shape) => {
			const held = deferredValue('held');
			const t = hiddenRetry(shape, held.promise);
			try {
				await t.suspend();
				await act(() => t.store.setState(2));
				expect(t.showsFallback()).toBe(true);
				await act(() => t.store.setState(0));
				await t.reveal();
				expect(t.value()).toBe('1|0|0|ready');
			} finally {
				held.resolve();
				t.hold.resolve();
				t.dispose();
			}
		},
	);

	it.each<Shape>(['plain-wrapper', 'memo-wrapper', 'memo-reader'])(
		'reveals current reads when its own data settles after a reverted store change (%s)',
		async (shape) => {
			const t = hiddenRetry(shape);
			try {
				// No sibling suspends: the store change alone shows the fallback.
				await act(() => t.store.setState(2));
				expect(t.showsFallback()).toBe(true);
				await act(() => t.store.setState(0));
				await act(() => t.hold.resolve());
				expect(t.showsFallback()).toBe(false);
				expect(t.value()).toBe('1|0|0|ready');
			} finally {
				t.dispose();
			}
		},
	);

	it.each<Shape>(['plain-wrapper', 'memo-wrapper', 'memo-reader'])(
		'shows a derived signal change made while hidden (%s)',
		async (shape) => {
			const t = hiddenRetry(shape);
			try {
				await t.suspend();
				await act(() => t.setN(2));
				await t.reveal();
				expect(t.value()).toBe('0|0|0|ready');
			} finally {
				t.dispose();
			}
		},
	);
});
