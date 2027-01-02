import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { installTestClock, type TestClock } from 'octane/testing';
import { mount, act } from './_helpers';
import { createRoot, flushSync, startTransition } from '../src/index.js';
import {
	setTransitionFallbackTimeout,
	getTransitionFallbackTimeout,
} from '../src/internal/client.js';
import {
	ListWithDetails,
	TimedEntangledSupersession,
	TimedHiddenDependentGroup,
	TimedHiddenRetrySupersession,
	TimedHiddenRejection,
	TimedNestedData,
	TimedNestedRefOrder,
	TimedResumeEffectRollback,
	TimedSuspendingFallback,
	TimeoutFallback,
	TransitionAddsNestedBoundary,
	TwoLists,
} from './_fixtures/transition-timeout.tsrx';
import { BasicSuspense } from './_fixtures/suspense.tsrx';
import {
	StandaloneStartTransition,
	TransitionBasics,
	UrgentSupersedesTransition,
} from './_fixtures/transitions.tsrx';

interface Deferred<T> {
	promise: Promise<T>;
	resolve: (v: T) => void;
	reject: (e: any) => void;
}
function deferred<T>(): Deferred<T> {
	let resolve!: (v: T) => void, reject!: (e: any) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function fulfilled<T>(value: T): Promise<T> & { status: string; value: T } {
	const promise = Promise.resolve(value) as Promise<T> & { status: string; value: T };
	promise.status = 'fulfilled';
	promise.value = value;
	return promise;
}

/** The text that shows, with a space between elements. */
function visibleText(node: Element): string {
	if ((node as HTMLElement).style.display === 'none') return '';
	return node.children.length === 0
		? node.textContent!
		: Array.from(node.children, visibleText).filter(Boolean).join(' ');
}

let clock: TestClock;

async function expectStandaloneTransitionHold(kind: 'root.render' | 'useState'): Promise<void> {
	const first = deferred<string>();
	const second = deferred<string>();
	const third = deferred<string>();
	const valueSelector = kind === 'root.render' ? '.resolved' : '#value';
	const fallbackSelector = kind === 'root.render' ? '.fallback' : '#fallback';
	let r!: ReturnType<typeof mount>;
	startTransition(() => {
		r =
			kind === 'root.render'
				? mount(BasicSuspense, { promise: first.promise })
				: mount(StandaloneStartTransition, {
						initialPromise: first.promise,
						nextPromise: second.promise,
					});
	});
	try {
		await clock.advance(400);
		expect(r.findAll(fallbackSelector)).toHaveLength(1);
		await act(() => first.resolve('first'));
		const content = r.find(valueSelector) as HTMLElement;
		expect(content.textContent).toBe('first');

		for (const step of [
			{ resource: second, elapsed: [2_999, 97_001], previous: 'first', next: 'second' },
			{ resource: third, elapsed: [100_000], previous: 'second', next: 'third' },
		]) {
			await act(() => {
				if (kind === 'root.render') {
					startTransition(() => r.update(BasicSuspense, { promise: step.resource.promise }));
				} else {
					r.update(StandaloneStartTransition, {
						initialPromise: first.promise,
						nextPromise: step.resource.promise,
					});
					r.click('#swap');
				}
			});
			for (const elapsed of step.elapsed) {
				await clock.advance(elapsed);
				expect(r.findAll(fallbackSelector)).toHaveLength(0);
				expect(r.find(valueSelector)).toBe(content);
				expect(content.isConnected).toBe(true);
				expect(content.style.display).toBe('');
				expect(content.textContent).toBe(step.previous);
			}

			await act(() => step.resource.resolve(step.next));
			expect(r.findAll(fallbackSelector)).toHaveLength(0);
			expect(r.find(valueSelector)).toBe(content);
			expect(content.textContent).toBe(step.next);
		}
	} finally {
		r.unmount();
	}
}

// The default transition hold has no time limit. A finite fallback timeout is
// an opt-in extension, covered with the same visible DOM and pending lifecycle.
describe('useTransition — transition-timeout fallback', () => {
	beforeEach(() => {
		clock = installTestClock();
	});
	afterEach(() => {
		clock.uninstall();
	});

	it('shows outer Suspense immediately when a finite-timeout fallback suspends', async () => {
		const previousTimeout = getTransitionFallbackTimeout();
		setTransitionFallbackTimeout(100);
		const primary = deferred<string>();
		const fallback = deferred<string>();
		let fallbackReady = false;
		const readFallback = () => {
			if (!fallbackReady) throw fallback.promise;
			return 'inner loading';
		};
		const r = mount(TimedSuspendingFallback, {
			promise: fulfilled('first'),
			readFallback,
		});
		try {
			const leaf = r.find('.leaf') as HTMLElement;
			expect(leaf.textContent).toBe('first');
			expect(leaf.style.display).toBe('');
			await act(() => {
				startTransition(() => {
					r.update(TimedSuspendingFallback, { promise: primary.promise, readFallback });
				});
			});
			await clock.advance(99);
			expect(r.find('.leaf')).toBe(leaf);
			expect(leaf.style.display).toBe('');
			expect(r.findAll('#timed-outer-fallback')).toHaveLength(0);

			// The timeout runs outside a render stack. Once the inner primary is
			// hidden, its suspending fallback must not start another transition hold
			// on that now-blank subtree; the outer fallback is urgent at this deadline.
			await clock.advance(1);
			expect(r.find('#timed-outer-fallback').textContent).toBe('outer loading');
			expect(leaf.isConnected).toBe(true);
			expect(leaf.style.display).toBe('none');
			expect(r.findAll('#timed-inner-fallback')).toHaveLength(0);

			await act(() => {
				fallbackReady = true;
				fallback.resolve('inner loading');
			});
			expect(r.findAll('#timed-outer-fallback')).toHaveLength(0);
			expect(r.find('#timed-inner-fallback').textContent).toBe('inner loading');
			expect(leaf.style.display).toBe('none');

			await act(() => primary.resolve('second'));
			expect(r.findAll('#timed-outer-fallback')).toHaveLength(0);
			expect(r.findAll('#timed-inner-fallback')).toHaveLength(0);
			expect(r.find('.leaf')).toBe(leaf);
			expect(leaf.style.display).toBe('');
			expect(leaf.textContent).toBe('second');
		} finally {
			r.unmount();
			setTransitionFallbackTimeout(previousTimeout);
		}
	});

	it('eventually swaps to @pending after the configured timeout AND restores try DOM on resolve', async () => {
		// OCTANE DIVERGENCE: applications can opt into a finite fallback timeout;
		// React's default transition shell retention has no such deadline.
		const prevTimeout = getTransitionFallbackTimeout();
		setTransitionFallbackTimeout(100);
		try {
			const initial = deferred<string>();
			initial.resolve('first');
			const next = deferred<string>();
			const readyRef = { current: null as Element | null };
			const r = mount(TimeoutFallback, {
				initialPromise: initial.promise,
				nextPromise: next.promise,
				readyRef,
				readyValue: 'second',
			});
			await act(() => {});
			const leaf = r.find('.leaf') as HTMLElement;
			expect(readyRef.current).toBeNull();
			expect(leaf.textContent).toBe('first');
			expect(r.find('#pending').textContent).toBe('0');
			expect(r.findAll('#fallback')).toHaveLength(0);

			// Kick off the transition — prior DOM stays mounted, pending=1, no fallback yet.
			await act(() => {
				r.click('#swap');
			});
			expect(r.find('.leaf').textContent).toBe('first');
			expect(r.find('#pending').textContent).toBe('1');
			expect(r.findAll('#fallback')).toHaveLength(0);

			// Advance time PAST the timeout — the runtime shows @pending while
			// keeping the committed primary connected and visually hidden.
			// isPending stays true (the transition is still in progress).
			await clock.advance(150);
			expect(r.find('.leaf')).toBe(leaf);
			expect(leaf.isConnected).toBe(true);
			expect(leaf.style.display).toBe('none');
			expect(r.find('#fallback').textContent).toBe('pending-shown');
			expect(r.find('#pending').textContent).toBe('1');

			// Promise resolves AFTER the fallback was shown — the hidden try-body
			// reveals with the resolved value AND isPending drops to false.
			await act(() => {
				next.resolve('second');
			});
			expect(r.findAll('#fallback')).toHaveLength(0);
			expect(r.find('.leaf')).toBe(leaf);
			expect(leaf.textContent).toBe('second');
			expect(leaf.style.display).toBe('');
			expect(readyRef.current).toBe(leaf);
			expect(r.find('#pending').textContent).toBe('0');
			r.unmount();
		} finally {
			setTransitionFallbackTimeout(prevTimeout);
		}
	});

	it('promise resolves BEFORE the timeout — fallback never shows, prior DOM kept all the way', async () => {
		// The fast-resolve path: the retry runs before the timeout fires, so
		// clearTimeout cancels the pending fallback swap.
		const prevTimeout = getTransitionFallbackTimeout();
		setTransitionFallbackTimeout(100);
		try {
			const initial = deferred<string>();
			initial.resolve('first');
			const next = deferred<string>();
			const readyRef = { current: null as Element | null };
			const r = mount(TimeoutFallback, {
				initialPromise: initial.promise,
				nextPromise: next.promise,
				readyRef,
				readyValue: 'second',
			});
			await act(() => {});
			expect(readyRef.current).toBeNull();

			await act(() => {
				r.click('#swap');
			});
			expect(r.find('.leaf').textContent).toBe('first');
			expect(r.find('#pending').textContent).toBe('1');

			// Resolve fast — well before the 100ms budget.
			await clock.advance(20); // 20ms < 100ms
			await act(() => next.resolve('second'));
			expect(r.findAll('#fallback')).toHaveLength(0);
			expect(r.find('.leaf').textContent).toBe('second');
			expect(readyRef.current).toBe(r.find('.leaf'));
			expect(r.find('#pending').textContent).toBe('0');

			// Advance past where the timeout WOULD HAVE fired — no fallback flicker.
			await clock.advance(200);
			expect(r.findAll('#fallback')).toHaveLength(0);
			r.unmount();
		} finally {
			setTransitionFallbackTimeout(prevTimeout);
		}
	});

	it('re-attaches a fallback-hidden child ref before its parent ref', async () => {
		const prevTimeout = getTransitionFallbackTimeout();
		setTransitionFallbackTimeout(100);
		try {
			const next = deferred<string>();
			const childRef = { current: null as Element | null };
			const parentObservations: boolean[] = [];
			const parentRef = (element: Element | null) => {
				if (element !== null) {
					parentObservations.push(childRef.current === element.querySelector('#nested-ref-child'));
				}
			};
			const r = mount(TimedNestedRefOrder as any, {
				initialPromise: fulfilled('first'),
				nextPromise: next.promise,
				childRef,
				parentRef,
			});
			await act(() => {});
			expect(parentObservations).toEqual([true]);
			parentObservations.length = 0;

			await act(() => r.click('#nested-ref-swap'));
			await clock.advance(150);
			expect(r.find('#nested-ref-fallback').textContent).toBe('loading');
			expect(childRef.current).toBeNull();

			await act(() => next.resolve('second'));
			expect(r.find('#nested-ref-parent').textContent).toBe('childsecond');
			expect(childRef.current).toBe(r.find('#nested-ref-child'));
			expect(parentObservations).toEqual([true]);
			r.unmount();
		} finally {
			setTransitionFallbackTimeout(prevTimeout);
		}
	});

	// act() renders the inner boundary once more by itself, so each way can hide a bug.
	describe.each([
		['in act()', true],
		['without act()', false],
	])('nested boundaries, %s', (_how, inAct) => {
		it.each([
			['the outer data arrives first', ['outer', 'inner'], 'outer inner', []],
			['the inner data arrives first', ['inner', 'outer'], 'outer inner', []],
			['the inner request fails', ['outer', 'error'], 'outer boom', ['boom']],
		] as const)('shows both after the timeout when %s', async (_name, order, shown, reported) => {
			const prevTimeout = getTransitionFallbackTimeout();
			setTransitionFallbackTimeout(100);
			const data = { outer: deferred<string>(), inner: deferred<string>() };
			const set = {} as Record<'outer' | 'inner', (promise: Promise<string>) => void>;
			const caught: string[] = [];
			const container = document.createElement('div');
			const root = createRoot(container, {
				onCaughtError: (error) => caught.push((error as Error).message),
			});
			const step = async (update: () => void) => {
				if (inAct) return act(update);
				update();
				await clock.settle();
			};
			try {
				await step(() => root.render(TimedNestedData, { set, initial: fulfilled('old') }));
				await step(() =>
					startTransition(() => {
						set.inner(data.inner.promise);
						set.outer(data.outer.promise);
					}),
				);
				await clock.advance(150);
				expect(visibleText(container)).toBe('outer loading');
				for (const next of order)
					await step(() => {
						if (next === 'error') data.inner.reject(new Error('boom'));
						else data[next].resolve(next);
					});
				expect(visibleText(container)).toBe(shown);
				expect(caught).toEqual(reported);
			} finally {
				root.unmount();
				setTransitionFallbackTimeout(prevTimeout);
			}
		});
	});

	it('reports an error once when the outer content gives the inner boundary failing data as it shows', async () => {
		const prevTimeout = getTransitionFallbackTimeout();
		setTransitionFallbackTimeout(100);
		const data = { outer: deferred<string>(), inner: deferred<string>() };
		const set = {} as Record<'outer' | 'inner', (promise: Promise<string>) => void>;
		const caught: string[] = [];
		const container = document.createElement('div');
		const root = createRoot(container, {
			onCaughtError: (error) => caught.push((error as Error).message),
		});
		const reason = new Error('boom');
		const failed = { status: 'rejected', reason, then() {} } as unknown as Promise<string>;
		const onShow = (text: string) => {
			if (text === 'outer') flushSync(() => set.inner(failed));
		};
		try {
			await act(() => root.render(TimedNestedData, { set, initial: fulfilled('old'), onShow }));
			await act(() =>
				startTransition(() => {
					set.inner(data.inner.promise);
					set.outer(data.outer.promise);
				}),
			);
			await clock.advance(150);
			expect(visibleText(container)).toBe('outer loading');
			await act(() => data.outer.resolve('outer'));
			await act(() => data.inner.resolve('inner'));
			expect(visibleText(container)).toBe('outer boom');
			expect(caught).toEqual(['boom']);
		} finally {
			root.unmount();
			setTransitionFallbackTimeout(prevTimeout);
		}
	});

	it('keeps already-visible content throughout a slow transition by default', async () => {
		// Per ReactSuspenseWithNoopRenderer-test.js:2570-2624 at
		// 6117d7cca4906492c51fe6a03381e35adfd86e7d. Elapsed time alone cannot
		// replace already-visible UI, including after 100000ms.
		const next = deferred<string>();
		const readyRef = { current: null as Element | null };
		const r = mount(TimeoutFallback, {
			initialPromise: fulfilled('first'),
			nextPromise: next.promise,
			readyRef,
			readyValue: 'second',
		});
		try {
			await act(() => {});
			const leaf = r.find('.leaf') as HTMLElement;
			await act(() => {
				r.click('#swap');
			});
			expect(r.find('.leaf')).toBe(leaf);
			expect(leaf.textContent).toBe('first');
			expect(r.find('#pending').textContent).toBe('1');

			for (const elapsed of [5_000, 95_000]) {
				await clock.advance(elapsed);
				expect(r.findAll('#fallback')).toHaveLength(0);
				expect(r.find('.leaf')).toBe(leaf);
				expect(leaf.isConnected).toBe(true);
				expect(leaf.style.display).toBe('');
				expect(leaf.textContent).toBe('first');
				expect(readyRef.current).toBeNull();
				expect(r.find('#pending').textContent).toBe('1');
			}

			// Eventually resolve — content swaps in cleanly.
			await act(() => {
				next.resolve('second');
			});
			expect(r.findAll('#fallback')).toHaveLength(0);
			expect(r.find('.leaf')).toBe(leaf);
			expect(leaf.textContent).toBe('second');
			expect(readyRef.current).toBe(leaf);
			expect(r.find('#pending').textContent).toBe('0');
		} finally {
			r.unmount();
		}
	});

	it('standalone startTransition holds root.render content through 100000ms and resolves', async () => {
		// ReactSuspenseWithNoopRenderer-test.js:2409, "top level render", at
		// 6117d7cca4906492c51fe6a03381e35adfd86e7d. The source is legacy-cache-gated;
		// ReactFiberWorkLoop.js:1356-1369 independently establishes the public hold.
		await expectStandaloneTransitionHold('root.render');
	});

	it('standalone startTransition holds useState content through 100000ms and resolves', async () => {
		// ReactSuspenseWithNoopRenderer-test.js:2453, "hooks", at the same pin.
		// Exercise the standalone function around a state setter, not useTransition.
		await expectStandaloneTransitionHold('useState');
	});

	it('lets an urgent update supersede a long-held transition without a late fallback', async () => {
		const next = deferred<string>();
		const r = mount(UrgentSupersedesTransition, {
			initialPromise: fulfilled('first'),
			transitionPromise: next.promise,
			urgentPromise: fulfilled('urgent'),
		});
		try {
			await act(() => r.click('#swap-trans'));
			await clock.advance(100_000);
			expect(r.find('#value').textContent).toBe('first');
			expect(r.findAll('#fallback')).toHaveLength(0);
			expect(r.find('#pending').textContent).toBe('1');

			await act(() => r.click('#swap-urgent'));
			expect(r.find('#value').textContent).toBe('urgent');
			expect(r.find('#pending').textContent).toBe('0');

			await act(() => next.resolve('superseded'));
			await clock.advance(100_000);
			expect(r.find('#value').textContent).toBe('urgent');
			expect(r.findAll('#fallback')).toHaveLength(0);
			expect(r.find('#pending').textContent).toBe('0');
		} finally {
			r.unmount();
		}
	});

	it('reveals long-held sibling boundaries together when every input is ready', async () => {
		const pendingA = deferred<string>();
		const pendingB = deferred<string>();
		const r = mount(TimedEntangledSupersession, {
			initialA: fulfilled('a1'),
			initialB: fulfilled('b1'),
			pendingA: pendingA.promise,
			pendingB: pendingB.promise,
		});
		try {
			await act(() => r.click('#entangle-both'));
			await clock.advance(100_000);
			expect(r.findAll('#entangled-a-fallback, #entangled-b-fallback')).toHaveLength(0);
			expect(r.find('#entangled-a').textContent).toBe('A:a1');
			expect(r.find('#entangled-b').textContent).toBe('B:b1');
			expect(r.find('#entangled-pending').textContent).toBe('1');

			await act(() => pendingA.resolve('a2'));
			expect(r.find('#entangled-a').textContent).toBe('A:a1');
			expect(r.find('#entangled-b').textContent).toBe('B:b1');
			expect(r.find('#entangled-pending').textContent).toBe('1');

			await act(() => pendingB.resolve('b2'));
			expect(r.find('#entangled-a').textContent).toBe('A:a2');
			expect(r.find('#entangled-b').textContent).toBe('B:b2');
			expect(r.findAll('#entangled-a-fallback, #entangled-b-fallback')).toHaveLength(0);
			expect(r.find('#entangled-pending').textContent).toBe('0');
		} finally {
			r.unmount();
		}
	});

	it.each(['initial mount', 'new nested boundary'] as const)(
		'shows a fallback for %s even during a transition',
		async (scenario) => {
			const next = deferred<string>();
			let r!: ReturnType<typeof mount>;
			startTransition(() => {
				r = mount(TransitionAddsNestedBoundary, {
					promise: next.promise,
					initiallyVisible: scenario === 'initial mount',
				});
			});
			try {
				await act(() => {});
				const shell = r.find('#nested-shell');
				if (scenario === 'new nested boundary') {
					expect(r.findAll('#nested-fallback')).toHaveLength(0);
					await act(() => r.click('#show-boundary'));
				}
				expect(r.find('#nested-shell')).toBe(shell);
				expect(r.find('#nested-fallback').textContent).toBe('loading nested content');
				expect(r.findAll('#outer-fallback')).toHaveLength(0);
				expect(r.find('#nested-pending').textContent).toBe('0');

				await clock.advance(100_000);
				expect(r.find('#nested-shell')).toBe(shell);
				expect(r.find('#nested-fallback').textContent).toBe('loading nested content');
				expect(r.findAll('#outer-fallback')).toHaveLength(0);

				await act(() => next.resolve('nested content'));
				expect(r.find('#nested-shell')).toBe(shell);
				expect(r.findAll('#nested-fallback')).toHaveLength(0);
				expect(r.find('.leaf').textContent).toBe('nested content');
				expect(r.find('#nested-pending').textContent).toBe('0');
			} finally {
				r.unmount();
			}
		},
	);

	it.each([Infinity, 100])(
		'does not revive an unmounted transition or leave later transitions pending (timeout: %s)',
		async (timeout) => {
			const prevTimeout = getTransitionFallbackTimeout();
			setTransitionFallbackTimeout(timeout);
			let r: ReturnType<typeof mount> | undefined;
			try {
				const next = deferred<string>();
				const readyRef = { current: null as Element | null };
				r = mount(TimeoutFallback, {
					initialPromise: fulfilled('first'),
					nextPromise: next.promise,
					readyRef,
					readyValue: 'second',
				});
				await act(() => r!.click('#swap'));
				expect(r.find('#pending').textContent).toBe('1');
				const container = r.container;
				r.unmount();
				r = undefined;
				await clock.advance(100_000);
				await act(() => next.resolve('second'));
				expect(container.innerHTML).toBe('');
				expect(readyRef.current).toBeNull();

				// Disposal must also release the transition's pending lifetime. A later
				// transition in another root cannot remain busy for removed content.
				r = mount(TransitionBasics);
				await act(() => r!.click('#bump-transition'));
				expect(r.find('#n').textContent).toBe('10');
				expect(r.find('#pending').textContent).toBe('idle');
			} finally {
				r?.unmount();
				setTransitionFallbackTimeout(prevTimeout);
			}
		},
	);

	it('keeps overlapping transition queues entangled after their fallbacks appear', async () => {
		const prevTimeout = getTransitionFallbackTimeout();
		setTransitionFallbackTimeout(100);
		try {
			const initialA = deferred<string>();
			const initialB = deferred<string>();
			const pendingA = deferred<string>();
			const pendingB = deferred<string>();
			initialA.resolve('a1');
			initialB.resolve('b1');
			await Promise.resolve();
			const replacementA = Promise.resolve('a3') as Promise<string> & {
				status?: string;
				value?: string;
			};
			replacementA.status = 'fulfilled';
			replacementA.value = 'a3';
			const readyRef = { current: null as Element | null };
			const commitLog: string[] = [];

			const r = mount(TimedEntangledSupersession as any, {
				initialA: initialA.promise,
				initialB: initialB.promise,
				pendingA: pendingA.promise,
				pendingB: pendingB.promise,
				replacementA,
				readyRef,
				log: commitLog,
			});
			await act(() => {});
			r.click('#entangle-both');
			expect(r.find('#entangled-pending').textContent).toBe('1');
			expect(r.find('#entangled-a').textContent).toBe('A:a1');
			expect(r.find('#entangled-b').textContent).toBe('B:b1');

			await clock.advance(150);
			expect(r.find('#entangled-a-fallback').textContent).toBe('A loading');
			expect(r.find('#entangled-b-fallback').textContent).toBe('B loading');

			// This transition overlaps A's queue from the still-pending fan-out.
			// It must not expose A's replacement until B can commit in the same reveal.
			r.click('#supersede-a');
			expect(r.find('#entangled-a-fallback').textContent).toBe('A loading');
			expect(r.find('#entangled-b-fallback').textContent).toBe('B loading');
			expect(r.find('#entangled-pending').textContent).toBe('1');
			expect(readyRef.current).toBeNull();
			expect(commitLog).toEqual([]);

			await act(() => {
				pendingB.resolve('b2');
			});
			expect(r.find('#entangled-a').textContent).toBe('A:a3');
			expect(r.find('#entangled-b').textContent).toBe('B:b2');
			expect(r.find('#entangled-pending').textContent).toBe('0');
			expect(readyRef.current).toBe(r.find('#entangled-a'));
			expect(commitLog).toEqual(['layout:a3']);
			r.unmount();
		} finally {
			setTransitionFallbackTimeout(prevTimeout);
		}
	});

	it('invalidates a staged boundary when fresher hidden inputs suspend again', async () => {
		// Only the latest overlapping transition may finish; resolving an older
		// sibling must expose no intermediate state.
		const prevTimeout = getTransitionFallbackTimeout();
		setTransitionFallbackTimeout(100);
		try {
			const initialA = fulfilled('a1');
			const initialB = fulfilled('b1');
			const pendingA = deferred<string>();
			const pendingA2 = deferred<string>();
			const pendingB = deferred<string>();
			const readyRef = { current: null as Element | null };
			const commitLog: string[] = [];
			const r = mount(TimedEntangledSupersession as any, {
				initialA,
				initialB,
				pendingA: pendingA.promise,
				pendingA2: pendingA2.promise,
				pendingB: pendingB.promise,
				replacementA: fulfilled('a3'),
				readyRef,
				log: commitLog,
			});
			await act(() => {});
			r.click('#entangle-both');
			await clock.advance(150);
			expect(r.find('#entangled-a-fallback').textContent).toBe('A loading');
			expect(r.find('#entangled-b-fallback').textContent).toBe('B loading');

			// A first proves a3 ready, then a newer transition replaces it with a4
			// which is pending. The old readiness must leave the global barrier.
			r.click('#supersede-a');
			r.click('#resuspend-a');
			await act(() => pendingB.resolve('b2'));
			expect(r.find('#entangled-a-fallback').textContent).toBe('A loading');
			expect(r.find('#entangled-b-fallback').textContent).toBe('B loading');
			expect(r.find('#entangled-pending').textContent).toBe('1');
			expect(readyRef.current).toBeNull();
			expect(commitLog).toEqual([]);

			await act(() => pendingA2.resolve('a4'));
			expect(r.find('#entangled-a').textContent).toBe('A:a4');
			expect(r.find('#entangled-b').textContent).toBe('B:b2');
			expect(r.find('#entangled-pending').textContent).toBe('0');
			r.unmount();
		} finally {
			setTransitionFallbackTimeout(prevTimeout);
		}
	});

	it('publishes fallback-hidden sibling refs and layouts after all reveal DOM in tree order', async () => {
		// Sibling boundaries reveal as one commit; lifecycle callbacks observe the
		// completed tree in source order.
		const prevTimeout = getTransitionFallbackTimeout();
		setTransitionFallbackTimeout(100);
		try {
			const pendingA = deferred<string>();
			const pendingB = deferred<string>();
			const lifecycle: string[] = [];
			const revealLog: string[] = [];
			const commitLog: string[] = [];
			let r: ReturnType<typeof mount>;
			const readB = (phase: string) => {
				const fallbackVisible = r.findAll('#entangled-b-fallback').length !== 0;
				lifecycle.push(
					phase + ':' + (fallbackVisible ? 'fallback' : r.find('#entangled-b').textContent),
				);
			};
			const readyRef = (element: Element | null) => {
				if (element !== null) readB('ref');
			};
			r = mount(TimedEntangledSupersession as any, {
				initialA: fulfilled('a1'),
				initialB: fulfilled('b1'),
				pendingA: pendingA.promise,
				pendingA2: deferred<string>().promise,
				pendingB: pendingB.promise,
				replacementA: fulfilled('a3'),
				readyRef,
				log: commitLog,
				revealLog,
				onLayout: () => readB('layout'),
			});
			await act(() => {});
			revealLog.length = 0;
			r.click('#entangle-both');
			await clock.advance(150);
			commitLog.length = 0;

			// Stage the right sibling first. The final commit still follows source
			// order A→B, and A's ref/layout cannot observe B's fallback.
			await act(() => pendingB.resolve('b2'));
			expect(revealLog).toEqual([]);
			await act(() => r.click('#supersede-a'));
			expect(lifecycle).toEqual(['ref:B:b2', 'layout:B:b2']);
			expect(revealLog).toEqual(['A', 'B']);
			expect(commitLog).toEqual(['layout:a3']);
			r.unmount();
		} finally {
			setTransitionFallbackTimeout(prevTimeout);
		}
	});

	it('keeps every fallback staged through a dependent hidden retry', async () => {
		// Resolving one layer of an overlapping transition cannot reveal an
		// intermediate screen while a dependent use waits.
		const prevTimeout = getTransitionFallbackTimeout();
		setTransitionFallbackTimeout(100);
		try {
			const initialA = fulfilled('a1');
			const initialB1 = fulfilled('old');
			const initialB2 = fulfilled('b1');
			const pendingA = deferred<string>();
			const pendingB1 = deferred<string>();
			const pendingB2 = deferred<string>();
			const refLog: string[] = [];
			const layoutLog: string[] = [];
			const readyRef = (element: Element | null) => refLog.push(element ? 'attach' : 'detach');
			const r = mount(TimedHiddenDependentGroup as any, {
				initialA,
				initialB1,
				pendingA: pendingA.promise,
				pendingB1: pendingB1.promise,
				secondFor: (key: string) => (key === 'old' ? initialB2 : pendingB2.promise),
				readyRef,
				log: layoutLog,
			});
			await act(() => {});
			r.click('#waterfall-start');
			await clock.advance(150);
			refLog.length = 0;
			layoutLog.length = 0;

			await act(() => pendingA.resolve('a2'));
			await act(() => pendingB1.resolve('next'));
			expect(r.find('#waterfall-a-fallback').textContent).toBe('A loading');
			expect(r.find('#waterfall-b-fallback').textContent).toBe('B loading');
			expect(r.find('#waterfall-pending').textContent).toBe('1');
			expect(refLog).toEqual([]);
			expect(layoutLog).toEqual([]);

			await act(() => pendingB2.resolve('b2'));
			expect(r.find('#waterfall-a').textContent).toBe('A:a2');
			expect(r.find('#waterfall-b').textContent).toBe('B:b2');
			expect(r.find('#waterfall-pending').textContent).toBe('0');
			expect(refLog).toEqual(['attach']);
			expect(layoutLog).toEqual(['layout:A:a2', 'layout:B:b2']);
			r.unmount();
		} finally {
			setTransitionFallbackTimeout(prevTimeout);
		}
	});

	it('commits catch refs and layouts when a fallback-hidden retry rejects', async () => {
		const prevTimeout = getTransitionFallbackTimeout();
		setTransitionFallbackTimeout(100);
		try {
			const rejected = deferred<string>();
			const refLog: string[] = [];
			const layoutLog: string[] = [];
			const catchRef = (element: Element | null) => {
				if (element !== null) refLog.push('attach:catch');
			};
			const r = mount(TimedHiddenRejection as any, {
				initialPromise: fulfilled('first'),
				rejectedPromise: rejected.promise,
				catchRef,
				log: layoutLog,
			});
			await act(() => {});
			r.click('#reject-swap');
			await clock.advance(150);
			expect(r.find('#rejection-fallback').textContent).toBe('loading');

			await act(() => rejected.reject(new Error('boom')));
			expect(r.find('#timeout-catch').textContent).toBe('boom');
			expect(r.find('#rejection-pending').textContent).toBe('0');
			expect(refLog).toEqual(['attach:catch']);
			expect(layoutLog).toEqual(['layout:catch']);
			r.unmount();
		} finally {
			setTransitionFallbackTimeout(prevTimeout);
		}
	});

	it('commits only the latest ref and insertion effect from superseded hidden retries', async () => {
		const prevTimeout = getTransitionFallbackTimeout();
		setTransitionFallbackTimeout(100);
		try {
			const initialTail = deferred<string>();
			const initialOther = deferred<string>();
			const firstPendingTail = deferred<string>();
			const pendingTailA = deferred<string>();
			const pendingTailB = deferred<string>();
			const pendingOther = deferred<string>();
			initialTail.resolve('tail:initial');
			initialOther.resolve('other:initial');
			const refLog: string[] = [];
			const effectLog: string[] = [];
			const refA = (value: Element | null) => refLog.push('A:' + (value ? 'attach' : 'detach'));
			const refB = (value: Element | null) => refLog.push('B:' + (value ? 'attach' : 'detach'));

			const r = mount(TimedHiddenRetrySupersession as any, {
				initialTail: initialTail.promise,
				initialOther: initialOther.promise,
				firstPendingTail: firstPendingTail.promise,
				pendingTailA: pendingTailA.promise,
				pendingTailB: pendingTailB.promise,
				pendingOther: pendingOther.promise,
				refA,
				refB,
				effectLog,
			});
			await act(() => {});
			const preservedNode = r.find('#hidden-retry-ref');
			expect(refLog).toEqual([]);
			expect(effectLog).toEqual(['setup:old']);

			r.click('#hide-hidden-retry');
			await clock.advance(150);
			expect(r.find('#hidden-retry-fallback').textContent).toBe('primary loading');
			expect(r.find('#hidden-retry-other-fallback').textContent).toBe('other loading');

			// Each retry mounts/updates the same ref-bearing node before a later
			// use() suspends. Neither speculative ref/effect may commit through the
			// visible fallback, and B supersedes A before the eventual reveal.
			r.click('#hidden-retry-a');
			expect(refLog).toEqual([]);
			expect(effectLog).toEqual(['setup:old']);
			r.click('#hidden-retry-b');
			expect(refLog).toEqual([]);
			expect(effectLog).toEqual(['setup:old']);

			await act(() => {
				pendingTailB.resolve('tail:b');
				pendingOther.resolve('other:ready');
			});
			expect(r.find('#hidden-retry-ref')).toBe(preservedNode);
			expect(r.find('#hidden-retry-ref').textContent).toBe('ref:b');
			expect(r.find('#hidden-retry-other').textContent).toBe('other:other:ready');
			expect(r.find('#hidden-retry-pending').textContent).toBe('0');
			expect(refLog).toEqual(['B:attach']);
			expect(effectLog).toEqual(['setup:old', 'cleanup:old', 'setup:b']);
			r.unmount();
		} finally {
			setTransitionFallbackTimeout(prevTimeout);
		}
	});

	it('rolls effect deps back when a held resume suspends again later in the tree', async () => {
		const prevTimeout = getTransitionFallbackTimeout();
		setTransitionFallbackTimeout(100);
		try {
			const initialA = deferred<string>();
			const initialB = deferred<string>();
			const pendingA = deferred<string>();
			const pendingB = deferred<string>();
			initialA.resolve('a1');
			initialB.resolve('b1');
			const log: string[] = [];
			const r = mount(TimedResumeEffectRollback as any, {
				initialA: initialA.promise,
				initialB: initialB.promise,
				pendingA: pendingA.promise,
				pendingB: pendingB.promise,
				log,
			});
			await act(() => {});
			expect(log).toEqual(['setup:old']);

			r.click('#resume-effect-swap');
			expect(r.find('#resume-effect-pending').textContent).toBe('1');
			expect(r.findAll('#resume-effect-fallback')).toHaveLength(0);

			// A's retry reaches the deps-changed effect, then B suspends later.
			// Its captured work is discarded and the old committed effect stays live.
			await act(() => pendingA.resolve('a2'));
			expect(log).toEqual(['setup:old']);
			expect(r.findAll('#resume-effect-fallback')).toHaveLength(0);

			// Replaying the same "new" deps after B resolves must still enqueue the
			// effect, proving the discarded retry did not advance the hook cell.
			await act(() => pendingB.resolve('b2'));
			expect(log).toEqual(['setup:old', 'cleanup:old', 'setup:new']);
			expect(r.find('#resume-effect-pending').textContent).toBe('0');
			r.unmount();
		} finally {
			setTransitionFallbackTimeout(prevTimeout);
		}
	});

	it('defaults to holding already-visible content without a fallback timeout', () => {
		expect(getTransitionFallbackTimeout()).toBe(Infinity);
	});
});

describe('useTransition — content behind the fallback of an outer boundary', () => {
	type Part = 'list' | 'details';

	beforeEach(() => {
		clock = installTestClock();
	});
	afterEach(() => {
		clock.uninstall();
	});

	/** Each change asks for new data, which `answer` delivers as 'list 1', 'list 2', ... */
	function mountList() {
		const data = new Map<string, Deferred<string>>();
		const count = { list: 0, details: 0 };
		const set = {} as Record<Part, (promise: Promise<string>) => void> & {
			start(change: () => void): void;
		};
		const r = mount(ListWithDetails as any, { set, initialPromise: fulfilled('old') });
		const change = (...parts: Part[]) => {
			for (const part of parts) {
				const next = deferred<string>();
				data.set(`${part} ${++count[part]}`, next);
				set[part](next.promise);
			}
		};
		return {
			transition: (...parts: Part[]) => set.start(() => change(...parts)),
			urgent: (...parts: Part[]) => flushSync(() => change(...parts)),
			async answer(...names: string[]) {
				for (const name of names) data.get(name)!.resolve(name);
				// Content behind a fallback can wait for the reveal budget.
				await clock.advance(400);
			},
			shown: () =>
				[...r.container.querySelectorAll<HTMLElement>('span')]
					.filter((span) => span.closest('[style*="none"]') === null)
					.map((span) => span.textContent)
					.join(', '),
			unmount: () => r.unmount(),
		};
	}

	it('keeps a transition that starts while the fallback shows', async () => {
		const page = mountList();
		page.urgent('list');
		page.transition('details');
		await clock.settle();
		expect(page.shown()).toBe('idle, list loading');
		await page.answer('list 1', 'details 1');
		expect(page.shown()).toBe('idle, list 1, details 1');
		page.unmount();
	});

	it('ends a transition whose update an urgent one replaced', async () => {
		const page = mountList();
		page.transition('details', 'list');
		await clock.settle();
		expect(page.shown()).toBe('busy, old, old');
		page.urgent('list');
		await clock.settle();
		for (const name of ['details 1', 'list 1', 'list 2']) await page.answer(name);
		expect(page.shown()).toBe('idle, list 2, details 1');
		page.unmount();
	});

	it('ends two transitions of one useTransition after the fallback showed', async () => {
		const previousTimeout = getTransitionFallbackTimeout();
		setTransitionFallbackTimeout(100);
		const start = { current: null! as (change: () => void) => void };
		const lists = [{}, {}] as { list(promise: Promise<string>): void }[];
		const data = [deferred<string>(), deferred<string>()];
		const r = mount(TwoLists, { start, lists, initialPromise: fulfilled('old') });
		try {
			for (const i of [0, 1]) await act(() => start.current(() => lists[i].list(data[i].promise)));
			await clock.advance(150);
			await act(() => data[0].resolve('one'));
			await act(() => data[1].resolve('two'));
			await clock.advance(400);
			expect(visibleText(r.container)).toBe('idle one two');
		} finally {
			setTransitionFallbackTimeout(previousTimeout);
			r.unmount();
		}
	});

	it('ends a transition that began to wait before the fallback showed', async () => {
		const page = mountList();
		page.transition('details');
		await clock.settle();
		expect(page.shown()).toBe('busy, old, old');
		page.urgent('list');
		await clock.settle();
		page.urgent('details');
		await clock.settle();
		expect(page.shown()).toBe('idle, list loading');
		await page.answer('list 1');
		expect(page.shown()).toBe('idle, list 1, details loading');
		await page.answer('details 2');
		expect(page.shown()).toBe('idle, list 1, details 2');
		page.unmount();
	});

	it('shows the fallback after the timeout and then waits without rendering', async () => {
		const previousTimeout = getTransitionFallbackTimeout();
		setTransitionFallbackTimeout(100);
		const page = mountList();
		try {
			page.transition('list', 'details');
			await clock.advance(50);
			expect(page.shown()).toBe('busy, old, old');
			// Each timeout used to start the next one, and the old content stayed.
			await clock.advance(1_000);
			expect(page.shown()).toBe('busy, list loading');
			await page.answer('list 1');
			expect(page.shown()).toBe('idle, list 1, details loading');
			await page.answer('details 1');
			expect(page.shown()).toBe('idle, list 1, details 1');
		} finally {
			page.unmount();
			setTransitionFallbackTimeout(previousTimeout);
		}
	});
});
