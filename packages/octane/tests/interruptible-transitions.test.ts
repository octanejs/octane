import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	Suspense,
	act,
	createElement as h,
	createRoot,
	flushSync,
	memo,
	startTransition,
	use,
	useState,
	useTransition,
	type Root,
} from '../src/index.js';
import {
	enableNativeReadCollection,
	getTransitionFallbackTimeout,
	setTransitionFallbackTimeout,
} from '../src/runtime.js';
import {
	CatchDeferredSiblingApp,
	ComponentTreeApp,
	DeferredListApp,
	DeferredMemoRowsApp,
	DisjointSuspenseRevealApp,
	DisjointWorkReuseApp,
	FreshSuspenseRouteApp,
	GuardedSlicedListApp,
	HiddenRevealOriginApp,
	InsideSuspenseTransitionApp,
	IntraForMixedListApp,
	IntraForTryBoundaryApp,
	KeyedPrefixEdgeApp,
	MultiOriginDeferredApp,
	MultiOriginTransitionApp,
	NestedSuspenseSliceApp,
	OuterOriginErrorBoundaryApp,
	ParentOwnedAutoMemoApp,
	RootRequestOriginApp,
	ParentOwnedChildrenPassthroughApp,
	ParentOwnedContextMutationApp,
	ParentOwnedDeferredMemoApp,
	ParentOwnedEffectAndErrorBoundaryApp,
	ParentOwnedEnclosingErrorBoundaryApp,
	ParentOwnedRetiredMemoApp,
	ParentOwnedTransitionMemoApp,
	ParentOwnedUnmemoizedChildApp,
	PreemptedCondApp,
	PreemptedMemoOwnerApp,
	PreemptedProviderApp,
	PreemptedThemeReader,
	RemovedRevealApp,
	SlicedCatchCapturedWorkApp,
	SharedOwnerApp,
	SlicedTransitionApp,
	SlowSingleRootPairApp,
	SuspenseHiddenRevealApp,
	SuspenseSlicedUpdateApp,
	SuspenseWithCatchSiblingApp,
	TryOriginApp,
	TwoDeferredOriginsApp,
	TwoSiblingSuspenseApp,
	TwoSlowOriginsApp,
	UrgentPeerApp,
	type CatchDeferredSiblingControls,
	type DeferredMemoRowsControls,
	type DisjointWorkReuseControls,
	type HiddenRevealSliceControls,
	type IntraForControls,
	type KeyedPrefixEdgeControls,
	type MultiOriginControls,
	type ParentReuseControls,
	type PreemptedCondControls,
	type PreemptedMemoOwnerControls,
	type PreemptedProviderControls,
	type RemovedRevealControls,
	type SlicedListControls,
	type SuspenseSliceControls,
} from './_fixtures/interruptible-transitions.tsrx';

const RealMessageChannel = globalThis.MessageChannel;

function postTask(fn: () => void): void {
	const channel = new RealMessageChannel();
	channel.port1.onmessage = () => {
		channel.port1.close();
		channel.port2.close();
		fn();
	};
	channel.port2.postMessage(undefined);
}

function burnMs(ms: number): void {
	const end = performance.now() + ms;
	while (performance.now() < end) {
		// deliberate CPU work to cross the 5 ms cooperative slice budget
	}
}

// Slicing reads performance.now() twice over: a slice yields once its 5 ms
// budget is spent, and a transition older than 5 s stops slicing. On a loaded
// machine the OS can deschedule this process anywhere, so wall time moves the
// yield points and can expire a transition outright. Tests that assert where a
// slice yields run on this clock instead: it advances 0.01 ms per read, so the
// burn loops, and therefore every yield point, depend only on the work done.
function useVirtualClock(): (ms: number) => void {
	let now = 0;
	vi.spyOn(performance, 'now').mockImplementation(() => (now += 0.01));
	return (ms) => {
		now += ms;
	};
}

function nextTask(): Promise<void> {
	return new Promise((resolve) => postTask(resolve));
}

async function waitFor(predicate: () => boolean, maxTasks = 80): Promise<void> {
	for (let i = 0; i < maxTasks; i++) {
		if (predicate()) return;
		await nextTask();
	}
	throw new Error(`waitFor timed out after ${maxTasks} tasks`);
}

const roots: Array<{ root: Root; container: HTMLElement }> = [];

function mount<P extends Record<string, any>>(
	Comp: (props: P) => any,
	props: P,
): { root: Root; container: HTMLElement } {
	const container = document.createElement('div');
	document.body.appendChild(container);
	const root = createRoot(container);
	root.render(Comp, props);
	const handle = { root, container };
	roots.push(handle);
	return handle;
}

afterEach(() => {
	while (roots.length > 0) {
		const { root, container } = roots.pop()!;
		root.unmount();
		container.remove();
	}
	vi.restoreAllMocks();
});

describe('interruptible transitions', () => {
	it('time-slices a slow keyed @for transition across host tasks without tearing DOM', async () => {
		let controls!: SlicedListControls;
		const timeline: string[] = [];
		const commits: Array<{ input: string; query: string; pending: boolean; rows: number }> = [];
		const effects: string[] = [];
		let armedProbe = false;

		const { container } = mount(SlicedTransitionApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id) => {
				timeline.push(`row:${id}`);
				if (!armedProbe) {
					armedProbe = true;
					// Posted while the first slice is running; must run BEFORE commit if
					// the transition cooperatively yields between slices.
					postTask(() => {
						timeline.push(`interleaved-task:domRows=${container.querySelectorAll('li').length}`);
					});
				}
			},
			onCommit: (snap) => commits.push(snap),
			onEffect: (q) => effects.push(q),
		});

		await vi.waitFor(() => expect(effects).toEqual(['']));
		commits.length = 0;
		effects.length = 0;

		controls.startQuery('alpha');
		await waitFor(() => container.querySelectorAll('li').length === 16);

		const probeIndex = timeline.findIndex((entry) => entry.startsWith('interleaved-task:'));
		const lastRowIndex = timeline.lastIndexOf('row:15');
		expect(probeIndex).toBeGreaterThan(0);
		expect(probeIndex).toBeLessThan(lastRowIndex);
		// DOM must not show partial rows while paused between slices.
		expect(timeline[probeIndex]).toBe('interleaved-task:domRows=0');
		expect(container.querySelector('#status')!.textContent).toBe('idle');
		expect(container.querySelector('#query')!.textContent).toBe('alpha');
		expect(container.querySelectorAll('li')[15]!.textContent).toBe('alpha:15');
		// Pending cue commit + single atomic transition commit.
		expect(commits).toEqual([
			{ input: '', query: '', pending: true, rows: 0 },
			{ input: '', query: 'alpha', pending: false, rows: 16 },
		]);
		await vi.waitFor(() => expect(effects).toEqual(['alpha']));
	});

	it('preempts a paused transition on urgent controlled input without tearing and restarts cleanly', async () => {
		let controls!: SlicedListControls;
		const commits: Array<{ input: string; query: string; pending: boolean; rows: number }> = [];
		let preempted = false;
		let domDuringPreempt: { value: string; status: string | null; rows: number } | null = null;

		const { container } = mount(SlicedTransitionApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (_id, label) => {
				if (!preempted && label === 'a') {
					preempted = true;
					postTask(() => {
						const input = container.querySelector('#search') as HTMLInputElement;
						input.value = 'ab';
						input.dispatchEvent(new Event('input', { bubbles: true }));
						domDuringPreempt = {
							value: input.value,
							status: container.querySelector('#status')!.textContent,
							rows: container.querySelectorAll('li').length,
						};
					});
				}
			},
			onCommit: (snap) => commits.push(snap),
		});

		commits.length = 0;
		const input = container.querySelector('#search') as HTMLInputElement;
		input.value = 'a';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		// First keystroke commits urgent input + pending cue synchronously, never blocking on rows.
		expect(input.value).toBe('a');
		expect(container.querySelector('#status')!.textContent).toBe('pending');
		expect(container.querySelectorAll('li').length).toBe(0);

		await waitFor(
			() =>
				container.querySelector('#status')!.textContent === 'idle' &&
				container.querySelector('#query')!.textContent === 'ab',
		);

		expect(preempted).toBe(true);
		expect(domDuringPreempt).toEqual({ value: 'ab', status: 'pending', rows: 0 });
		expect(container.querySelectorAll('li').length).toBe(16);
		expect(container.querySelectorAll('li')[0]!.textContent).toBe('ab:0');
		expect(container.querySelectorAll('li')[15]!.textContent).toBe('ab:15');
		// Stale 'a' transition must never have committed its rows.
		expect(commits.some((c) => c.query === 'a' && c.rows > 0)).toBe(false);
		expect(commits[commits.length - 1]).toEqual({
			input: 'ab',
			query: 'ab',
			pending: false,
			rows: 16,
		});
	});

	it.each(['same props', 'changed first row', 'expired deadline', 'mixed styles'])(
		'keeps completed rows through edits in their parent (%s)',
		async (mode) => {
			const changesFirst = mode === 'changed first row';
			const mixed = mode === 'mixed styles';
			const advanceClock = useVirtualClock();
			let start!: (page: string) => void;
			const calls = new Array<number>(18).fill(0);
			const snapshots: unknown[] = [];
			const { container } = mount(SharedOwnerApp, {
				changesFirst,
				mode,
				start: (fn) => (start = fn),
				onRender: (id, label) => {
					if (!label.startsWith('new')) return;
					calls[id]++;
					if ((id === 3 || id === 9) && calls[id] === 1) {
						postTask(() => {
							input.value += 'x';
							input.dispatchEvent(new Event('input', { bubbles: true }));
							snapshots.push([echo.textContent, status.textContent, rows(), margins()]);
							if (mode === 'expired deadline' && id === 9) advanceClock(5000);
						});
					}
				},
			});
			const input = container.querySelector('input')!;
			const echo = container.querySelector('span')!;
			const status = container.querySelector('b')!;
			const rows = () => Array.from(container.querySelectorAll('li'), (li) => li.textContent);
			const expected = (page: string, draft: string) =>
				calls.map((_, id) => page + (changesFirst && id === 0 ? draft : '') + ':' + id);
			const margins = () =>
				Array.from(container.querySelectorAll('li'), (li) => li.style.marginTop);
			const styles = (value: string) =>
				calls.map((_, id) => (mixed && (id === 1 || id === 8) ? value : ''));
			const first = container.querySelector('li');
			start('new');
			await waitFor(() => status.textContent === 'new');
			expect(snapshots).toEqual(
				['x', 'xx'].map((draft) => [draft, 'pending', expected('old', draft), styles('2px')]),
			);
			expect(input.value).toBe('xx');
			expect(echo.textContent).toBe('xx');
			expect(rows()).toEqual(expected('new', 'xx'));
			expect(container.querySelector('li')).toBe(first);
			expect(margins()).toEqual(styles('8px'));
			if (mixed) expect(container.querySelectorAll('li')[8].style.paddingTop).toBe('7px');
			expect(calls).toEqual(calls.map((_, id) => (changesFirst && id === 0 ? 3 : 1)));

			start('old');
			await waitFor(() => status.textContent === 'old');
			expect(rows()).toEqual(expected('old', 'xx'));
			expect(margins()).toEqual(styles('2px'));
			if (mixed) expect(container.querySelectorAll('li')[8].style.paddingTop).toBe('');
		},
	);

	it.each([false, true])(
		'retries style-only and interleaved writes (superseded: %s)',
		async (replace) => {
			useVirtualClock();
			let start!: (page: string) => void;
			const calls = new Array<number>(18).fill(0);
			const { container } = mount(SharedOwnerApp, {
				mode: 'nested styles',
				start: (fn) => (start = fn),
				onRender: (id, label) => {
					if (label !== 'new' || ++calls[id] !== 1) return;
					if (id === 3 || id === 9)
						postTask(() => {
							const input = container.querySelector('input')!;
							input.value += 'x';
							input.dispatchEvent(new Event('input', { bubbles: true }));
							if (replace && id === 9) start('last');
						});
				},
			});
			start('new');
			const page = replace ? 'last' : 'new';
			await waitFor(() => container.querySelector('b')!.textContent === page);
			expect(container.querySelector('span')!.textContent).toBe('xx');
			if (!replace) expect(calls).toEqual(new Array(18).fill(1));
			const rows = container.querySelectorAll('li');
			expect(rows.length).toBe(18);
			rows.forEach((li, id) => {
				expect(li.title).toBe(id % 2 ? page : '');
				expect(li.style.marginTop).toBe(replace ? '2px' : '8px');
				expect(li.querySelector('div')!.style.marginTop).toBe(li.style.marginTop);
			});
		},
	);

	it.each(['style', 'state', 'replacement'])(
		'retries a shared parent with %s changes',
		async (mode) => {
			useVirtualClock();
			let start!: (page: string) => void;
			let interrupted = false;
			const { container } = mount(SharedOwnerApp, {
				mode,
				start: (fn) => (start = fn),
				onRender: (id, label) => {
					if (id !== 3 || label !== 'new' || interrupted) return;
					interrupted = true;
					postTask(() => {
						const input = container.querySelector('input')!;
						input.value = 'x';
						input.dispatchEvent(new Event('input', { bubbles: true }));
						if (mode === 'replacement') start('last');
						if (mode === 'state') container.querySelector('li')!.click();
					});
				},
			});
			start('new');
			const page = mode === 'replacement' ? 'last' : 'new';
			await waitFor(() => container.querySelector('b')!.textContent === page);
			expect(container.querySelector('span')!.textContent).toBe('x');
			const rows = container.querySelectorAll('li');
			expect(rows.length).toBe(18);
			rows.forEach((li, id) => {
				expect(li.textContent).toBe(page + (mode === 'state' && id === 0 ? 'x' : '') + ':' + id);
				if (mode === 'style') expect(li.style.marginTop).toBe('8px');
			});
		},
	);

	it.each(['retry', 'replace while paused', 'replace after rollback'])(
		'keeps the five-second limit for the same transition only (%s)',
		async (mode) => {
			let now = 0;
			vi.spyOn(performance, 'now').mockImplementation(() => (now += 0.01));
			let controls!: SlicedListControls;
			let attempts = 0;
			const observed: string[] = [];
			const { container } = mount(SlicedTransitionApp, {
				count: 16,
				workMs: 2,
				expose: (c) => (controls = c),
				onRowRender: (id) => {
					if (id !== 0) return;
					const attempt = ++attempts;
					postTask(() => {
						observed.push(container.querySelector('#query')!.textContent!);
						// Two unrelated edits, each less than five seconds apart.
						if (attempt > 2) return;
						now += 2600;
						if (attempt === 2 && mode === 'replace while paused') {
							controls.startQuery('new');
						} else {
							controls.setUrgent(String(attempt));
							if (attempt === 2 && mode === 'replace after rollback')
								queueMicrotask(() => controls.startQuery('new'));
						}
					});
				},
			});
			controls.startQuery('old');
			const final = mode === 'retry' ? 'old' : 'new';
			await waitFor(
				() => observed.length >= 3 && container.querySelector('#status')!.textContent === 'idle',
			);
			// Only the expired retry must finish before the next host task.
			expect(observed).toEqual(['', '', mode === 'retry' ? 'old' : '']);
			expect((container.querySelector('#search') as HTMLInputElement).value).toBe(
				mode === 'replace while paused' ? '1' : '2',
			);
			expect(Array.from(container.querySelectorAll('li'), (row) => row.textContent)).toEqual(
				Array.from({ length: 16 }, (_, id) => `${final}:${id}`),
			);
		},
	);

	it('supersedes a paused transition with a newer startTransition without committing stale work', async () => {
		let controls!: SlicedListControls;
		const commits: Array<{ input: string; query: string; pending: boolean; rows: number }> = [];
		let superseded = false;

		const { container } = mount(SlicedTransitionApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (_id, label) => {
				if (!superseded && label === 'first') {
					superseded = true;
					postTask(() => controls.startQuery('second'));
				}
			},
			onCommit: (snap) => commits.push(snap),
		});

		commits.length = 0;
		controls.startQuery('first');
		await waitFor(
			() =>
				container.querySelector('#status')!.textContent === 'idle' &&
				container.querySelector('#query')!.textContent === 'second',
		);

		expect(superseded).toBe(true);
		expect(commits.some((c) => c.query === 'first')).toBe(false);
		expect(container.querySelectorAll('li').length).toBe(16);
		expect(container.querySelectorAll('li')[0]!.textContent).toBe('second:0');
		expect(container.querySelectorAll('li')[15]!.textContent).toBe('second:15');
	});

	it('applies every component a preempted transition updated, not only the one that yielded', async () => {
		let controls!: MultiOriginControls;
		let preempted = false;
		let domDuringPreempt: Record<string, string | null> | null = null;
		const text = (id: string) => container.querySelector(`#${id}`)!.textContent;

		const { container } = mount(MultiOriginTransitionApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (_id, label) => {
				if (!preempted && label === 'next') {
					preempted = true;
					// Runs between slices, after the labels rendered in the paused attempt.
					postTask(() => {
						controls.setUrgent('typed');
						// Queued after the update's microtask flush.
						queueMicrotask(() => {
							domDuringPreempt = {
								urgent: text('origin-urgent'),
								status: text('origin-status'),
								label0: text('origin-label-0'),
							};
						});
					});
				}
			},
		});

		// Every screen the user could see once the transition starts.
		const screens = new Set<string>();
		const observer = new MutationObserver(() =>
			screens.add(`${text('origin-status')} ${text('origin-label-0')} ${text('origin-label-1')}`),
		);
		observer.observe(container, { subtree: true, childList: true, characterData: true });
		controls.startQuery('next');
		await waitFor(() => preempted && text('origin-status') === 'idle');
		observer.disconnect();

		expect(preempted).toBe(true);
		// isPending stays on until every update the transition carried has committed.
		expect([...screens].filter((screen) => screen.startsWith('idle'))).toEqual(['idle next next']);
		// The urgent update commits alone; the transition stays pending and unapplied.
		expect(domDuringPreempt).toEqual({ urgent: 'typed', status: 'pending', label0: 'init' });
		// The restarted transition applies every update it carried, as React rebases
		// and retries an interrupted transition.
		expect(text('origin-label-0')).toBe('next');
		expect(text('origin-label-1')).toBe('next');
		expect(container.querySelectorAll('#origin-rows li')[15]!.textContent).toBe('next:15');
		expect(text('origin-urgent')).toBe('typed');
	});

	it('restarts a preempted transition in the order its origins rendered', async () => {
		let controls!: MultiOriginControls;
		let preempted = false;
		const commits: string[] = [];
		const text = (id: string) => container.querySelector(`#${id}`)!.textContent;

		const { container } = mount(MultiOriginTransitionApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onCommit: (id, query) => commits.push(`${id}:${query}`),
			onRowRender: (_id, label) => {
				if (!preempted && label === 'next') {
					preempted = true;
					postTask(() => controls.setUrgent('typed'));
				}
			},
		});

		controls.startQuery('next');
		await waitFor(() => preempted && text('origin-status') === 'idle');

		expect(preempted).toBe(true);
		// The labels rendered before the panel that yielded, so their effects run first,
		// in tree order, as in a transition nothing interrupted.
		expect(commits.filter((commit) => commit.endsWith(':next'))).toEqual([
			'0:next',
			'1:next',
			'-1:next',
		]);
	});

	it('commits every component a paused transition updated when flushSync drains it', async () => {
		let controls!: MultiOriginControls;
		let preempted = false;
		let domDuringPreempt: Record<string, string | null> | null = null;
		const text = (id: string) => container.querySelector(`#${id}`)!.textContent;

		const { container } = mount(MultiOriginTransitionApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (_id, label) => {
				if (!preempted && label === 'next') {
					preempted = true;
					postTask(() => {
						flushSync(() => controls.setUrgent('typed'));
						domDuringPreempt = {
							urgent: text('origin-urgent'),
							status: text('origin-status'),
							label0: text('origin-label-0'),
						};
					});
				}
			},
		});

		controls.startQuery('next');
		await waitFor(() => preempted && text('origin-status') === 'idle');

		// flushSync finishes the paused transition with the urgent update, in one commit.
		expect(domDuringPreempt).toEqual({ urgent: 'typed', status: 'idle', label0: 'next' });
		expect(text('origin-label-0')).toBe('next');
		expect(text('origin-label-1')).toBe('next');
		expect(container.querySelectorAll('#origin-rows li')[15]!.textContent).toBe('next:15');
	});

	it('applies every deferred value a preempted useDeferredValue render carried', async () => {
		let controls!: MultiOriginControls;
		let preempted = false;
		let domDuringPreempt: Record<string, string | null> | null = null;
		const text = (id: string) => container.querySelector(`#${id}`)!.textContent;

		const { container } = mount(MultiOriginDeferredApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (_id, label) => {
				if (!preempted && label === 'next') {
					preempted = true;
					postTask(() => {
						controls.setUrgent('typed');
						queueMicrotask(() => {
							domDuringPreempt = {
								urgent: text('origin-urgent'),
								label0: text('deferred-origin-label-0'),
								row0: container.querySelector('#deferred-origin-rows li')!.textContent,
							};
						});
					});
				}
			},
		});

		const screens: string[] = [];
		const observer = new MutationObserver(() => screens.push(container.textContent!));
		observer.observe(container, { subtree: true, childList: true, characterData: true });
		controls.startQuery('next');
		await waitFor(
			() => container.querySelectorAll('#deferred-origin-rows li')[15]?.textContent === 'next:15',
		);
		await nextTask();
		observer.disconnect();

		expect(preempted).toBe(true);
		// The urgent update commits over the committed deferred values.
		expect(domDuringPreempt).toEqual({ urgent: 'typed', label0: 'init', row0: 'init:0' });
		expect(text('origin-urgent')).toBe('typed');
		expect(text('deferred-origin-label-0')).toBe('next');
		expect(text('deferred-origin-label-1')).toBe('next');
		// The restarted labels render as deferred passes again, so the detail they
		// mount never shows its initial value.
		expect(text('deferred-origin-detail-0')).toBe('detail-next');
		expect(screens.some((screen) => screen.includes('placeholder'))).toBe(false);
	});

	it('applies a transition origin finished in a resumed slice when a later origin is preempted', async () => {
		let controls!: MultiOriginControls;
		let preempted = false;
		let domDuringPreempt: Record<string, string | null> | null = null;
		const text = (id: string) => container.querySelector(`#${id}`)!.textContent;

		const { container } = mount(TwoSlowOriginsApp, {
			count: 8,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (_id, label) => {
				// The first panel has yielded and finished in a resumed slice by now.
				if (!preempted && label === 'b-next') {
					preempted = true;
					postTask(() => {
						controls.setUrgent('typed');
						queueMicrotask(() => {
							domDuringPreempt = {
								urgent: text('origin-urgent'),
								a: container.querySelectorAll('#slow-origin-a li')[7]!.textContent,
								b: container.querySelector('#slow-origin-b li')!.textContent,
							};
						});
					});
				}
			},
		});

		controls.startQuery('next');
		await waitFor(
			() => container.querySelectorAll('#slow-origin-b li')[7]?.textContent === 'b-next:7',
		);
		await nextTask();

		expect(preempted).toBe(true);
		expect(domDuringPreempt).toEqual({ urgent: 'typed', a: 'a-init:7', b: 'b-init:0' });
		expect(text('origin-urgent')).toBe('typed');
		expect(container.querySelectorAll('#slow-origin-a li')[7]!.textContent).toBe('a-next:7');
	});

	it('applies a preempted root.render transition', async () => {
		let setUrgent!: (value: string) => void;
		let preempted = false;
		let domDuringPreempt: Record<string, string | null> | null = null;
		const text = (id: string) => container.querySelector(`#${id}`)!.textContent;
		const props = {
			count: 16,
			workMs: 2,
			exposeUrgent: (fn: (value: string) => void) => (setUrgent = fn),
			onRowRender: (_id: number, label: string) => {
				if (!preempted && label === 'next') {
					preempted = true;
					postTask(() => {
						setUrgent('typed');
						queueMicrotask(() => {
							domDuringPreempt = {
								urgent: text('origin-urgent'),
								label: text('root-origin-label'),
							};
						});
					});
				}
			},
		};
		const { root, container } = mount(RootRequestOriginApp, { ...props, query: 'init' });
		await nextTask();

		startTransition(() => root.render(RootRequestOriginApp, { ...props, query: 'next' }));
		await waitFor(
			() =>
				preempted &&
				container.querySelectorAll('#root-origin-rows li')[15]?.textContent === 'next:15',
		);
		await nextTask();

		expect(domDuringPreempt).toEqual({ urgent: 'typed', label: 'init' });
		expect(text('root-origin-label')).toBe('next');
		expect(container.querySelectorAll('#root-origin-rows li')[15]!.textContent).toBe('next:15');
		expect(text('origin-urgent')).toBe('typed');
	});

	it('keeps a preempted transition origin inside a resolved @try at transition priority', async () => {
		let controls!: MultiOriginControls;
		const renders: string[] = [];
		let domDuringPreempt: Record<string, string | null> | null = null;
		const text = (id: string) => container.querySelector(`#${id}`)!.textContent;

		const { container } = mount(TryOriginApp, {
			workMs: 12,
			expose: (c) => (controls = c),
			onRender: (query) => renders.push(query),
		});
		await nextTask();
		renders.length = 0;

		controls.startQuery('next');
		// The slow wrapper yields before the boundary renders the origin.
		postTask(() => {
			controls.setUrgent('typed');
			queueMicrotask(() => {
				domDuringPreempt = {
					urgent: text('origin-urgent'),
					status: text('origin-status'),
					label: text('try-origin-label'),
				};
			});
		});
		await waitFor(() => text('try-origin-label') === 'next' && text('origin-status') === 'idle');

		expect(domDuringPreempt).toEqual({ urgent: 'typed', status: 'pending', label: 'init' });
		// The urgent update does not render the origin with its stale state; the
		// restarted transition renders it once, with the new state.
		expect(renders).toEqual(['next']);
	});

	it('reveals a preempted hidden boundary whose transition origin is inside it', async () => {
		let controls!: MultiOriginControls;
		let resolveGate!: (value: string) => void;
		const promise = new Promise<string>((resolve) => (resolveGate = resolve));
		const renders: string[] = [];
		let preempted = false;
		let domDuringPreempt: Record<string, string | null> | null = null;
		const text = (id: string) => container.querySelector(`#${id}`)?.textContent ?? null;
		const hidden = (id: string) =>
			(container.querySelector(`#${id}`) as HTMLElement).closest('[style*="none"]') !== null;

		const { container } = mount(HiddenRevealOriginApp, {
			promise,
			count: 12,
			workMs: 2,
			expose: (c) => (controls = c),
			onRender: (query) => renders.push(query),
			onRowRender: () => {
				if (!preempted && renders.includes('next')) {
					preempted = true;
					postTask(() => {
						controls.setUrgent('typed');
						queueMicrotask(() => {
							domDuringPreempt = {
								urgent: text('origin-urgent'),
								pending: text('hidden-origin-pending'),
							};
						});
					});
				}
			},
		});
		await waitFor(() => text('hidden-origin-pending') === 'loading');

		resolveGate('ok');
		controls.startQuery('next');
		await waitFor(() => preempted);
		// The reveal waits out the fallback's minimum display time.
		await vi.waitFor(() => expect(text('hidden-origin-pending')).toBeNull());

		// The fallback stays up while the replay is preempted: nothing flashes.
		expect(domDuringPreempt).toEqual({ urgent: 'typed', pending: 'loading' });
		expect(text('hidden-origin-label')).toBe('next');
		expect(hidden('hidden-origin-label')).toBe(false);
		expect(text('hidden-origin-gate')).toBe('ok');
		expect(container.querySelectorAll('#hidden-origin-rows li').length).toBe(12);
	});

	it('renders every origin of a paused transition in the drain of a newer transition that supersedes it', async () => {
		let controls!: MultiOriginControls;
		let superseded = false;
		const screens = new Set<string>();
		const text = (id: string) => container.querySelector(`#${id}`)!.textContent;

		const { container } = mount(MultiOriginTransitionApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (_id, label) => {
				if (!superseded && label === 'next') {
					superseded = true;
					// A newer transition that touches none of the paused origins.
					postTask(() => startTransition(() => controls.setUrgent('typed')));
				}
			},
		});
		const observer = new MutationObserver(() =>
			screens.add(
				`${text('origin-label-0')} ${text('origin-label-1')} ${
					container.querySelector('#origin-rows li')!.textContent
				}`,
			),
		);
		observer.observe(container, { subtree: true, childList: true, characterData: true });
		controls.startQuery('next');
		await waitFor(() => superseded && text('origin-status') === 'idle');
		observer.disconnect();

		expect(text('origin-urgent')).toBe('typed');
		// The transition lands in one commit: no screen mixes old labels with new rows.
		expect([...screens].filter((screen) => screen.endsWith('next:0'))).toEqual([
			'next next next:0',
		]);
	});

	it('restarts a deferred origin finished in a resumed slice as a deferred pass when a later origin is preempted', async () => {
		let controls!: MultiOriginControls;
		let preempted = false;
		const screens: string[] = [];
		const text = (id: string) => container.querySelector(`#${id}`)?.textContent ?? null;

		const { container } = mount(TwoDeferredOriginsApp, {
			count: 8,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (_id, label) => {
				// The first panel has yielded and finished in a resumed slice by now.
				if (!preempted && label === 'b-next') {
					preempted = true;
					postTask(() => controls.setUrgent('typed'));
				}
			},
		});

		const observer = new MutationObserver(() => screens.push(container.textContent!));
		observer.observe(container, { subtree: true, childList: true, characterData: true });
		controls.startQuery('next');
		await waitFor(() => preempted && text('deferred-origin-detail-11') === 'detail-next');
		await nextTask();
		observer.disconnect();

		expect(text('origin-urgent')).toBe('typed');
		expect(text('deferred-origin-detail-10')).toBe('detail-next');
		expect(container.querySelectorAll('#deferred-slow-a li')[7]!.textContent).toBe('a-next:7');
		// Both panels render again as deferred passes, so the details they mount
		// adopt their final value.
		expect(screens.some((screen) => screen.includes('placeholder'))).toBe(false);
	});

	it('time-slices useDeferredValue and lets urgent input commit between slices', async () => {
		const commits: Array<{ input: string; deferred: number }> = [];
		let typed = false;
		let domDuringTyping: { value: string; deferred: string | null; rows: number } | null = null;

		const { container } = mount(DeferredListApp, {
			count: 16,
			workMs: 2,
			onRowRender: () => {
				if (!typed) {
					typed = true;
					postTask(() => {
						const input = container.querySelector('#deferred-input') as HTMLInputElement;
						input.value = 'hi';
						input.dispatchEvent(new Event('input', { bubbles: true }));
						domDuringTyping = {
							value: input.value,
							deferred: container.querySelector('#deferred-count')!.textContent,
							rows: container.querySelectorAll('li').length,
						};
					});
				}
			},
			onCommit: (snap) => commits.push(snap),
		});

		expect(container.querySelector('#deferred-count')!.textContent).toBe('0');
		await waitFor(() => container.querySelectorAll('li').length === 16);

		expect(typed).toBe(true);
		expect(domDuringTyping).toEqual({ value: 'hi', deferred: '0', rows: 0 });
		expect((container.querySelector('#deferred-input') as HTMLInputElement).value).toBe('hi');
		expect(container.querySelector('#deferred-count')!.textContent).toBe('16');
		expect(container.querySelectorAll('li')[15]!.textContent).toBe('def:15');
	});

	it('isolates paused transitions across independent roots when another root has urgent work', async () => {
		let controls!: SlicedListControls;
		let setPeer!: (n: number) => void;
		const peerCommits: number[] = [];
		let row0Renders = 0;
		let triggeredPeer = false;

		const rootA = mount(SlicedTransitionApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id) => {
				if (id === 0) row0Renders++;
				if (!triggeredPeer) {
					triggeredPeer = true;
					postTask(() => setPeer(42));
				}
			},
		});

		const rootB = mount(UrgentPeerApp, {
			expose: (fn) => (setPeer = fn),
			onCommit: (n) => peerCommits.push(n),
		});

		await nextTask();
		peerCommits.length = 0;
		controls.startQuery('iso');
		await waitFor(() => rootA.container.querySelectorAll('li').length === 16);

		expect(triggeredPeer).toBe(true);
		expect(rootB.container.querySelector('#peer')!.textContent).toBe('42');
		expect(peerCommits).toEqual([42]);
		// Root A's paused slice was NOT preempted/restarted by root B's urgent update.
		expect(row0Renders).toBe(1);
	});

	it('time-slices compiled component-slot trees and commits atomically', async () => {
		let setLabel!: (next: string) => void;
		const timeline: string[] = [];
		const commits: string[] = [];
		let armed = false;

		const { container } = mount(ComponentTreeApp, {
			workMs: 3,
			expose: (fn) => (setLabel = fn),
			onCardRender: (id) => {
				timeline.push(`card:${id}`);
				if (!armed) {
					armed = true;
					postTask(() => {
						timeline.push(`task:cards=${container.querySelectorAll('[data-card]').length}`);
					});
				}
			},
			onCommit: (label) => commits.push(label),
		});

		await nextTask();
		commits.length = 0;
		setLabel('v2');
		await waitFor(() => container.querySelectorAll('[data-card]').length === 8);

		const taskIndex = timeline.findIndex((e) => e.startsWith('task:'));
		const lastCardIndex = timeline.lastIndexOf('card:7');
		expect(taskIndex).toBeGreaterThan(0);
		expect(taskIndex).toBeLessThan(lastCardIndex);
		expect(timeline[taskIndex]).toBe('task:cards=0');
		expect(commits).toEqual(['v2']);
		expect(container.querySelectorAll('[data-card]')[7]!.textContent).toBe('v2#7');
	});

	it('time-slices keyed @for update reconciliation while preserving survivor DOM node identity', async () => {
		let controls!: SlicedListControls;
		const initial = Array.from({ length: 16 }, (_, id) => ({ id, label: 'v1' }));
		const timeline: string[] = [];
		let armed = false;

		const { container } = mount(SlicedTransitionApp, {
			count: 16,
			workMs: 2,
			initialItems: initial,
			expose: (c) => (controls = c),
			onRowRender: (id, label) => {
				if (label !== 'v2') return;
				timeline.push(`update:${id}`);
				if (!armed) {
					armed = true;
					postTask(() => {
						timeline.push(`task:first=${container.querySelectorAll('li')[0]!.textContent}`);
					});
				}
			},
		});

		const survivorNodes = new Map<number, Element>();
		for (const el of container.querySelectorAll('li')) {
			survivorNodes.set(Number(el.getAttribute('data-id')), el);
		}

		// Update all 16 items with reversed middle + 2 additions + 2 removals.
		const nextItems = [
			...Array.from({ length: 14 }, (_, i) => ({ id: i, label: 'v2' })),
			{ id: 100, label: 'v2' },
			{ id: 101, label: 'v2' },
		];
		controls.setItems(nextItems, true);
		await waitFor(() => container.querySelectorAll('li')[0]!.textContent === 'v2:0');

		const taskIndex = timeline.findIndex((e) => e.startsWith('task:'));
		const lastUpdateIndex = timeline.lastIndexOf('update:101');
		expect(taskIndex).toBeGreaterThan(0);
		expect(taskIndex).toBeLessThan(lastUpdateIndex);
		// Committed DOM still showed v1 while the update was paused mid-slice.
		expect(timeline[taskIndex]).toBe('task:first=v1:0');
		const finalNodes = [...container.querySelectorAll('li')];
		expect(finalNodes.length).toBe(16);
		for (let id = 0; id < 14; id++) {
			expect(finalNodes[id]).toBe(survivorNodes.get(id));
			expect(finalNodes[id]!.textContent).toBe(`v2:${id}`);
		}
		expect(finalNodes[14]!.textContent).toBe('v2:100');
		expect(finalNodes[15]!.textContent).toBe('v2:101');
	});

	it('drains a paused transition synchronously on flushSync', async () => {
		let controls!: SlicedListControls;
		let flushed = false;

		const { container } = mount(SlicedTransitionApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: () => {
				if (!flushed) {
					flushed = true;
					postTask(() => {
						flushSync(() => {});
						expect(container.querySelectorAll('li').length).toBe(16);
						expect(container.querySelector('#status')!.textContent).toBe('idle');
					});
				}
			},
		});

		controls.startQuery('sync');
		await waitFor(() => container.querySelectorAll('li').length === 16);
		expect(flushed).toBe(true);
		expect(container.querySelector('#query')!.textContent).toBe('sync');
	});

	it('drains a sliced transition completely inside act()', async () => {
		useVirtualClock();
		let controls!: SlicedListControls;
		const { container } = mount(SlicedTransitionApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
		});

		await act(async () => {
			controls.startQuery('acted');
		});

		expect(container.querySelector('#status')!.textContent).toBe('idle');
		expect(container.querySelector('#query')!.textContent).toBe('acted');
		expect(container.querySelectorAll('li').length).toBe(16);
	});

	it('discards a paused transition cleanly if the root unmounts mid-slice', async () => {
		let controls!: SlicedListControls;
		let unmounted = false;
		let rendersAfterUnmount = 0;
		const handle = mount(SlicedTransitionApp, {
			count: 20,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: () => {
				if (unmounted) {
					rendersAfterUnmount++;
					return;
				}
				postTask(() => {
					if (unmounted) return;
					unmounted = true;
					handle.root.unmount();
				});
			},
		});

		controls.startQuery('bye');
		await waitFor(() => unmounted);
		// Let any scheduled host tasks settle.
		await nextTask();
		await nextTask();
		await nextTask();

		expect(handle.container.innerHTML).toBe('');
		expect(rendersAfterUnmount).toBe(0);
	});

	it('catches a render error thrown in a later slice via an enclosing @try/@catch boundary', async () => {
		let trigger!: (label: string) => void;
		const rendered: number[] = [];

		const { container } = mount(GuardedSlicedListApp, {
			count: 16,
			workMs: 2,
			failAt: 10,
			expose: (fn) => (trigger = fn),
			onRowRender: (id) => rendered.push(id),
		});

		trigger('boom');
		await waitFor(() => container.querySelector('#caught') !== null);

		expect(container.querySelector('#caught')!.textContent).toBe('row 10 boom');
		expect(container.querySelectorAll('li').length).toBe(0);
		expect(rendered).toContain(0);
		expect(rendered).not.toContain(10);
	});

	it('drops a deferred sibling when a catch-only @try catches a throw in the same slice', async () => {
		useVirtualClock();
		let controls!: CatchDeferredSiblingControls;
		const deferredRenders: boolean[] = [];
		const uncaught: unknown[] = [];
		const container = document.createElement('div');
		document.body.appendChild(container);
		const root = createRoot(container, { onUncaughtError: (error) => uncaught.push(error) });
		roots.push({ root, container });
		root.render(CatchDeferredSiblingApp, {
			workMs: 8,
			expose: (c: CatchDeferredSiblingControls) => (controls = c),
			onDeferredRender: (failing: boolean) => deferredRenders.push(failing),
		});
		await waitFor(() => container.querySelector('#later') !== null);

		// The lead spends the slice budget, so the slice defers DeferredSibling, and
		// SyncThrower throws in the same pass. The catch arm replaces the body, so
		// the deferred render must not run later outside the boundary.
		controls.fail();
		await waitFor(() => container.querySelector('#caught') !== null || uncaught.length !== 0);
		for (let i = 0; i < 6; i++) await nextTask();

		expect(uncaught).toEqual([]);
		expect(container.querySelector('#caught')!.textContent).toBe('sync sibling failed');
		expect(deferredRenders).toEqual([false]);
	});

	it('flushes an urgent update to a second root queued behind a yielding transition', async () => {
		let controlsA!: SlicedListControls;
		let controlsB!: SlicedListControls;
		let urgentSent = false;
		let urgentCommittedWhileAPaused = false;

		const handleA = mount(SlicedTransitionApp, {
			count: 24,
			workMs: 2,
			expose: (c) => (controlsA = c),
			onRowRender: () => {
				if (!urgentSent) {
					urgentSent = true;
					postTask(() => {
						controlsB.setUrgent('urgent-b');
						queueMicrotask(() => {
							if (
								(handleB.container.querySelector('#search') as HTMLInputElement).value ===
									'urgent-b' &&
								handleB.container.querySelector('#status')!.textContent === 'pending' &&
								handleA.container.querySelectorAll('li').length === 0
							) {
								urgentCommittedWhileAPaused = true;
							}
						});
					});
				}
			},
		});
		const handleB = mount(SlicedTransitionApp, {
			count: 6,
			workMs: 1,
			expose: (c) => (controlsB = c),
		});

		controlsA.startQuery('alpha');
		controlsB.startQuery('beta');

		await waitFor(
			() =>
				handleA.container.querySelectorAll('li').length === 24 &&
				handleB.container.querySelectorAll('li').length === 6 &&
				handleA.container.querySelector('#status')!.textContent === 'idle' &&
				handleB.container.querySelector('#status')!.textContent === 'idle',
		);

		expect(urgentSent).toBe(true);
		expect(urgentCommittedWhileAPaused).toBe(true);
		expect((handleB.container.querySelector('#search') as HTMLInputElement).value).toBe('urgent-b');
		expect(handleB.container.querySelector('#query')!.textContent).toBe('beta');
	});

	it('disposing a paused root does not drop another root’s queued transition or falling edge', async () => {
		let controlsA!: SlicedListControls;
		let controlsB!: SlicedListControls;
		let unmountedA = false;

		const handleA = mount(SlicedTransitionApp, {
			count: 24,
			workMs: 2,
			expose: (c) => (controlsA = c),
			onRowRender: () => {
				if (!unmountedA) {
					postTask(() => {
						if (unmountedA) return;
						unmountedA = true;
						handleA.root.unmount();
					});
				}
			},
		});
		const handleB = mount(SlicedTransitionApp, {
			count: 6,
			workMs: 1,
			expose: (c) => (controlsB = c),
		});

		controlsA.startQuery('alpha');
		controlsB.startQuery('beta');

		await waitFor(
			() =>
				unmountedA &&
				handleB.container.querySelectorAll('li').length === 6 &&
				handleB.container.querySelector('#status')!.textContent === 'idle',
		);

		expect(handleA.container.innerHTML).toBe('');
		expect(handleB.container.querySelector('#query')!.textContent).toBe('beta');
		expect(handleB.container.querySelector('#status')!.textContent).toBe('idle');
	});

	it('time-slices a transition updating an already-mounted Suspense boundary from outside', async () => {
		let controls!: SuspenseSliceControls;
		const timeline: string[] = [];
		let armed = false;

		const { container } = mount(SuspenseSlicedUpdateApp, {
			count: 20,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id, label) => {
				if (label !== 'next') return;
				timeline.push(`row:${id}`);
				if (!armed) {
					armed = true;
					postTask(() => {
						timeline.push(`task:rows=${container.querySelectorAll('li').length}`);
						controls.setUrgent('u1');
					});
				}
			},
		});

		expect(container.querySelectorAll('li')[0]!.textContent).toBe('init:0');
		controls.startQuery('next');

		await waitFor(
			() =>
				container.querySelectorAll('li').length === 20 &&
				container.querySelector('#status')!.textContent === 'idle',
		);

		const taskIndex = timeline.findIndex((e) => e.startsWith('task:'));
		const lastRowIndex = timeline.lastIndexOf('row:19');
		expect(taskIndex).toBeGreaterThan(0);
		expect(taskIndex).toBeLessThan(lastRowIndex);
		expect(timeline[taskIndex]).toBe('task:rows=1');
		expect(container.querySelector('#urgent')!.textContent).toBe('u1');
		expect(container.querySelector('#query')!.textContent).toBe('next');
		expect(container.querySelector('#pending')).toBeNull();
	});

	it('time-slices a transition triggered inside a visible Suspense boundary and preempts on urgent input', async () => {
		let controls!: SuspenseSliceControls;
		const timeline: string[] = [];
		let armed = false;
		let urgentCommittedMidSlice = false;

		const { container } = mount(InsideSuspenseTransitionApp, {
			count: 20,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id, label) => {
				if (label !== 'inner') return;
				timeline.push(`row:${id}`);
				if (!armed) {
					armed = true;
					postTask(() => {
						if (!container.isConnected) return;
						timeline.push(`task:rows=${container.querySelectorAll('li').length}`);
						controls.setUrgent('u1');
						queueMicrotask(() => {
							if (!container.isConnected) return;
							if (
								container.querySelector('#urgent')!.textContent === 'u1' &&
								container.querySelectorAll('li').length === 1
							) {
								urgentCommittedMidSlice = true;
							}
						});
					});
				}
			},
		});

		controls.startQuery('inner');
		await waitFor(
			() =>
				container.querySelectorAll('li').length === 20 &&
				container.querySelector('#status')!.textContent === 'idle',
		);

		const taskIndex = timeline.findIndex((e) => e.startsWith('task:'));
		const lastRowIndex = timeline.lastIndexOf('row:19');
		expect(taskIndex).toBeGreaterThan(0);
		expect(taskIndex).toBeLessThan(lastRowIndex);
		expect(timeline[taskIndex]).toBe('task:rows=1');
		expect(urgentCommittedMidSlice).toBe(true);
		expect(container.querySelector('#urgent')!.textContent).toBe('u1');
	});

	it('holds a visible Suspense transition cleanly when a later slice suspends and commits on resolve', async () => {
		let controls!: SuspenseSliceControls;
		let resolveData!: (value: string) => void;
		const deferred = new Promise<string>((r) => (resolveData = r));
		const timeline: string[] = [];
		let armed = false;

		const { container } = mount(SuspenseSlicedUpdateApp, {
			count: 20,
			workMs: 2,
			suspendAt: 12,
			expose: (c) => (controls = c),
			onRowRender: (id, label) => {
				if (label !== 'slow') return;
				timeline.push(`row:${id}`);
				if (!armed) {
					armed = true;
					postTask(() => {
						if (!container.isConnected) return;
						timeline.push(`task:rows=${container.querySelectorAll('li').length}`);
					});
				}
			},
		});

		controls.startQuery('slow', deferred);
		await waitFor(() => timeline.includes('row:11'));
		await nextTask();
		await nextTask();

		const taskIndex = timeline.findIndex((e) => e.startsWith('task:'));
		const row11Index = timeline.indexOf('row:11');
		expect(taskIndex).toBeGreaterThan(0);
		expect(taskIndex).toBeLessThan(row11Index);
		expect(timeline[taskIndex]).toBe('task:rows=1');
		expect(container.querySelector('#status')!.textContent).toBe('pending');
		expect(container.querySelector('#query')!.textContent).toBe('init');
		expect(container.querySelectorAll('li').length).toBe(1);
		expect(container.querySelectorAll('li')[0]!.textContent).toBe('init:0');
		expect(container.querySelector('#pending')).toBeNull();

		resolveData('ok');
		await waitFor(
			() =>
				container.querySelectorAll('li').length === 20 &&
				container.querySelector('#status')!.textContent === 'idle',
		);

		expect(container.querySelector('#query')!.textContent).toBe('slow');
		expect(container.querySelectorAll('li')[12]!.textContent).toBe('slow:12:ok');
	});

	it('time-slices mounting a fresh Suspense route and shows @pending if a later slice suspends', async () => {
		let controls!: SuspenseSliceControls;
		const timeline: string[] = [];
		let armed = false;

		const { container } = mount(FreshSuspenseRouteApp, {
			count: 20,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id, label) => {
				if (label !== 'detail') return;
				timeline.push(`row:${id}`);
				if (!armed) {
					armed = true;
					postTask(() => {
						timeline.push(`task:home=${container.querySelector('#home') !== null}`);
					});
				}
			},
		});

		controls.startQuery('detail');
		await waitFor(
			() =>
				container.querySelectorAll('li').length === 20 &&
				container.querySelector('#status')!.textContent === 'idle',
		);

		const taskIndex = timeline.findIndex((e) => e.startsWith('task:'));
		const lastRowIndex = timeline.lastIndexOf('row:19');
		expect(taskIndex).toBeGreaterThan(0);
		expect(taskIndex).toBeLessThan(lastRowIndex);
		expect(timeline[taskIndex]).toBe('task:home=true');
		expect(container.querySelector('#tab')!.textContent).toBe('detail');

		let controls2!: SuspenseSliceControls;
		let resolveRoute!: (value: string) => void;
		const routePromise = new Promise<string>((r) => (resolveRoute = r));
		const { container: container2 } = mount(FreshSuspenseRouteApp, {
			count: 20,
			workMs: 2,
			suspendAt: 12,
			expose: (c) => (controls2 = c),
		});

		controls2.startQuery('detail', routePromise);
		await waitFor(() => container2.querySelector('#pending') !== null);
		expect(container2.querySelector('#pending')!.textContent).toBe('loading-route');
		expect(container2.querySelector('#tab')!.textContent).toBe('detail');

		await act(async () => {
			resolveRoute('loaded');
		});
		expect(container2.querySelector('#pending')).toBeNull();
		expect(container2.querySelectorAll('li').length).toBe(20);
		expect(container2.querySelectorAll('li')[12]!.textContent).toBe('detail:12:loaded');
	});

	it('catches a later-slice error in an inner @try/@catch when the transition originated outside the boundary', async () => {
		let trigger!: (label: string) => void;
		const rendered: number[] = [];

		const { container } = mount(OuterOriginErrorBoundaryApp, {
			count: 20,
			workMs: 2,
			failAt: 12,
			expose: (fn) => (trigger = fn),
			onRowRender: (id) => rendered.push(id),
		});

		trigger('boom');
		await waitFor(() => container.querySelector('#caught') !== null);

		expect(container.querySelector('#caught')!.textContent).toBe('row 12 boom');
		expect(container.querySelector('#outer-label')!.textContent).toBe('boom');
		expect(container.querySelector('#outer-sibling')!.textContent).toBe('after:boom');
		expect(rendered).toContain(0);
		expect(rendered).not.toContain(12);
	});

	it('time-slices nested Suspense boundaries and holds cleanly when an inner later slice suspends', async () => {
		let controls!: SuspenseSliceControls;
		let resolveInner!: (value: string) => void;
		const deferred = new Promise<string>((r) => (resolveInner = r));
		const timeline: string[] = [];
		let armed = false;

		const { container } = mount(NestedSuspenseSliceApp, {
			count: 20,
			workMs: 2,
			suspendAt: 12,
			expose: (c) => (controls = c),
			onRowRender: (id, label) => {
				if (label !== 'nested') return;
				timeline.push(`row:${id}`);
				if (!armed) {
					armed = true;
					postTask(() => {
						if (!container.isConnected) return;
						timeline.push(`task:outer=${container.querySelector('#outer-copy')!.textContent}`);
					});
				}
			},
		});

		controls.startQuery('nested', deferred);
		await waitFor(() => timeline.includes('row:11'));
		await nextTask();
		await nextTask();

		const taskIndex = timeline.findIndex((e) => e.startsWith('task:'));
		const row11Index = timeline.indexOf('row:11');
		expect(taskIndex).toBeGreaterThan(0);
		expect(taskIndex).toBeLessThan(row11Index);
		expect(timeline[taskIndex]).toBe('task:outer=init');
		expect(container.querySelector('#status')!.textContent).toBe('pending');
		expect(container.querySelector('#outer-copy')!.textContent).toBe('init');
		expect(container.querySelector('#inner-pending')).toBeNull();
		expect(container.querySelector('#outer-pending')).toBeNull();

		resolveInner('deep');
		await waitFor(
			() =>
				container.querySelectorAll('li').length === 20 &&
				container.querySelector('#status')!.textContent === 'idle',
		);

		expect(container.querySelector('#outer-copy')!.textContent).toBe('nested');
		expect(container.querySelectorAll('li')[12]!.textContent).toBe('nested:12:deep');
	});

	it('preserves outer sibling updates when a sliced visible @try/@pending/@catch throws on a later slice', async () => {
		let trigger!: (label: string) => void;

		const { container } = mount(SuspenseWithCatchSiblingApp, {
			count: 20,
			workMs: 2,
			failAt: 12,
			expose: (fn) => (trigger = fn),
		});

		trigger('boom');
		await waitFor(() => container.querySelector('#caught') !== null);

		expect(container.querySelector('#caught')!.textContent).toBe('row 12 boom');
		expect(container.querySelector('#before')!.textContent).toBe('before:boom');
		expect(container.querySelector('#after')!.textContent).toBe('after:boom');
	});

	it('discards failed-body captured effects/refs and mounts slow @catch atomically after a slice yield', async () => {
		let trigger!: (label: string) => void;
		const effects: string[] = [];
		const refEvents: string[] = [];

		const { container } = mount(SlicedCatchCapturedWorkApp, {
			count: 20,
			workMs: 2,
			failAt: 12,
			expose: (fn) => (trigger = fn),
			onLeadEffect: (label) => effects.push(label),
			onLeadRef: (event) => refEvents.push(event),
		});

		await Promise.resolve();
		expect(container.querySelector('#lead')!.textContent).toBe('init');
		expect({ effects, refEvents }).toEqual({ effects: ['init'], refEvents: ['init:attach'] });

		trigger('boom');
		await waitFor(() => container.querySelector('#caught') !== null);

		// Failed try body's Slice 1 layout effect and ref attach must never commit.
		expect(effects).toEqual(['init']);
		expect(refEvents).not.toContain('boom:attach');
		// Slow @catch fallback mounts atomically in full, and outer sibling updates commit.
		expect(container.querySelector('#caught')!.textContent).toBe('row 12 boom');
		expect(container.querySelectorAll('#caught-box li').length).toBe(12);
		expect(container.querySelector('#before')!.textContent).toBe('before:boom');
		expect(container.querySelector('#after')!.textContent).toBe('after:boom');
	});

	it('defers a second sibling Suspense boundary after the first yields and holds cleanly on second-boundary suspension', async () => {
		let controls!: SuspenseSliceControls;
		let resolveSecond!: (value: string) => void;
		const deferred = new Promise<string>((r) => (resolveSecond = r));

		const { container } = mount(TwoSiblingSuspenseApp, {
			count: 20,
			workMs: 2,
			suspendSecondAt: 12,
			expose: (c) => (controls = c),
		});

		controls.startQuery('duo', deferred);
		await nextTask();
		await nextTask();
		await nextTask();
		await nextTask();
		await nextTask();
		await nextTask();

		expect(container.querySelector('#status')!.textContent).toBe('pending');
		expect(container.querySelectorAll('#first-list li').length).toBe(1);
		expect(container.querySelectorAll('#second-list li').length).toBe(1);

		resolveSecond('ok');
		await waitFor(
			() =>
				container.querySelectorAll('#first-list li').length === 20 &&
				container.querySelectorAll('#second-list li').length === 20 &&
				container.querySelector('#status')!.textContent === 'idle',
		);
		expect(container.querySelectorAll('#second-list li')[12]!.textContent).toBe('second:duo:12:ok');
	});

	it('continues yielding across every subsequent slice when updating an existing large keyed list', async () => {
		let controls!: SlicedListControls;
		const sliceBoundaries: number[] = [];
		let pendingBoundary = false;

		const { container } = mount(SlicedTransitionApp, {
			count: 30,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id, label) => {
				if (label !== 'v2') return;
				if (!pendingBoundary) {
					pendingBoundary = true;
					postTask(() => {
						if (!container.isConnected) return;
						pendingBoundary = false;
						sliceBoundaries.push(id);
					});
				}
			},
		});

		// First mount all 30 rows so the second transition updates an existing keyed list.
		controls.startQuery('v1');
		await waitFor(
			() =>
				container.querySelectorAll('li').length === 30 &&
				container.querySelector('#status')!.textContent === 'idle',
		);

		controls.startQuery('v2');
		await waitFor(
			() =>
				container.querySelectorAll('li')[29]?.textContent === 'v2:29' &&
				container.querySelector('#status')!.textContent === 'idle',
		);

		// 30 rows x 2 ms = 60 ms across 5 ms slices must yield multiple times after Slice 1,
		// not dump all remaining leaf rows into Slice 2.
		expect(sliceBoundaries.length).toBeGreaterThanOrEqual(4);
	});

	it('time-slices <Suspense> transitions even when native signal read collection is enabled', async () => {
		enableNativeReadCollection();
		let controls!: SuspenseSliceControls;
		const timeline: string[] = [];
		let armed = false;

		const { container } = mount(SuspenseSlicedUpdateApp, {
			count: 20,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id, label) => {
				if (label !== 'signals-on') return;
				timeline.push(`row:${id}`);
				if (!armed) {
					armed = true;
					postTask(() => {
						if (!container.isConnected) return;
						timeline.push(`task:rows=${container.querySelectorAll('li').length}`);
					});
				}
			},
		});

		controls.startQuery('signals-on');
		await waitFor(
			() =>
				container.querySelectorAll('li').length === 20 &&
				container.querySelector('#status')!.textContent === 'idle',
		);

		const taskIndex = timeline.findIndex((e) => e.startsWith('task:'));
		const lastRowIndex = timeline.indexOf('row:19');
		expect(taskIndex).toBeGreaterThan(0);
		expect(taskIndex).toBeLessThan(lastRowIndex);
		expect(timeline[taskIndex]).toBe('task:rows=1');
	});

	it('preserves memo bailout on urgent preemption of a paused update to an existing list', async () => {
		let controls!: SlicedListControls;
		let preempted = false;
		let urgentRenderedV1 = 0;
		let trackingUrgent = false;

		const { container } = mount(SlicedTransitionApp, {
			count: 30,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (_id, label) => {
				if (trackingUrgent && label === 'v1') urgentRenderedV1++;
				if (label === 'v2' && !preempted) {
					preempted = true;
					postTask(() => {
						if (!container.isConnected) return;
						trackingUrgent = true;
						controls.setUrgent('fast-keystroke');
					});
				}
			},
		});

		// Commit 30 rows so the subsequent transition updates an existing mounted list.
		controls.startQuery('v1');
		await waitFor(
			() =>
				container.querySelectorAll('li')[29]?.textContent === 'v1:29' &&
				container.querySelector('#status')!.textContent === 'idle',
		);

		controls.startQuery('v2');
		await waitFor(
			() => (container.querySelector('#search') as HTMLInputElement).value === 'fast-keystroke',
		);
		trackingUrgent = false;

		// Preempting the paused v2 slice must roll back cleanly without invalidating
		// the already-committed memo(SlowForList) for v1, so the urgent keystroke
		// never synchronously re-renders all 30 existing v1 rows.
		expect(urgentRenderedV1).toBe(0);

		await waitFor(
			() =>
				container.querySelectorAll('li')[29]?.textContent === 'v2:29' &&
				container.querySelector('#status')!.textContent === 'idle',
		);
		expect((container.querySelector('#search') as HTMLInputElement).value).toBe('fast-keystroke');
	});

	it('time-slices a Suspense hidden-reveal replay when its promise resolves without tearing DOM', async () => {
		let controls!: HiddenRevealSliceControls;
		const timeline: string[] = [];
		const leadEffects: string[] = [];
		const leadRefs: string[] = [];
		let armed = false;

		let resolveFirst!: (value: string) => void;
		const p1 = new Promise<string>((r) => (resolveFirst = r));

		const { container } = mount(SuspenseHiddenRevealApp, {
			count: 20,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id) => {
				timeline.push(`row:${id}`);
				if (!armed) {
					armed = true;
					postTask(() => {
						if (!container.isConnected) return;
						timeline.push(
							`task:pending=${container.querySelector('#pending')?.textContent ?? 'none'}:effects=${leadEffects.length}`,
						);
					});
				}
			},
			onLeadEffect: (label) => leadEffects.push(label),
			onLeadRef: (ev) => leadRefs.push(ev),
		});

		// Transition mounts the fresh Suspense boundary, which suspends into @pending.
		controls.startRoute('feed', p1);
		await waitFor(() => container.querySelector('#pending')?.textContent === 'loading:feed');
		expect(leadEffects).toEqual([]);
		expect(leadRefs).toEqual([]);

		// Resolving the promise triggers attemptHiddenReveal; it must yield across slices.
		resolveFirst('ok');
		await vi.waitFor(() => {
			expect(container.querySelector('#pending')).toBeNull();
			expect(container.querySelectorAll('#revealed-list li').length).toBe(20);
		});

		const taskIndex = timeline.findIndex((entry) => entry.startsWith('task:'));
		const lastRowIndex = timeline.lastIndexOf('row:19');
		expect(taskIndex).toBeGreaterThan(0);
		expect(taskIndex).toBeLessThan(lastRowIndex);
		expect(timeline[taskIndex]).toBe('task:pending=loading:feed:effects=0');
		expect(container.querySelectorAll('#revealed-list li')[19]!.textContent).toBe('feed:ok:19');
		await vi.waitFor(() => expect(leadEffects).toEqual(['feed:ok']));
		expect(leadRefs).toEqual(['feed:ok:attach']);
	});

	it('preempts a paused Suspense hidden-reveal replay for urgent parent input without stalling', async () => {
		let controls!: HiddenRevealSliceControls;
		let preempted = false;
		let urgentDom: { urgent: string | null; pending: string | null } | null = null;
		let urgentRowRenders = 0;
		let trackingUrgent = false;

		let resolveFirst!: (value: string) => void;
		const p1 = new Promise<string>((r) => (resolveFirst = r));

		const { container } = mount(SuspenseHiddenRevealApp, {
			count: 24,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: () => {
				if (trackingUrgent) urgentRowRenders++;
				if (!preempted) {
					preempted = true;
					postTask(() => {
						if (!container.isConnected) return;
						trackingUrgent = true;
						controls.setUrgent('typed-urgent');
						queueMicrotask(() => {
							trackingUrgent = false;
							urgentDom = {
								urgent: container.querySelector('#urgent')?.textContent ?? null,
								pending: container.querySelector('#pending')?.textContent ?? null,
							};
						});
					});
				}
			},
		});

		controls.startRoute('feed', p1);
		await waitFor(() => container.querySelector('#pending')?.textContent === 'loading:feed');

		resolveFirst('ready');
		await vi.waitFor(() => {
			expect(container.querySelector('#pending')).toBeNull();
			expect(container.querySelectorAll('#revealed-list li').length).toBe(24);
			expect(container.querySelector('#urgent')?.textContent).toBe('typed-urgent');
		});

		expect(preempted).toBe(true);
		expect(urgentDom).toEqual({ urgent: 'typed-urgent', pending: 'loading:feed' });
		expect(urgentRowRenders).toBe(0);
		expect(container.querySelectorAll('#revealed-list li')[23]!.textContent).toBe('feed:ready:23');
	});

	it('handles re-suspension on a later slice of a hidden-reveal replay without leaking effects or stale bailouts', async () => {
		let controls!: HiddenRevealSliceControls;
		const leadEffects: string[] = [];
		const leadRefs: string[] = [];
		const timeline: string[] = [];
		let armedFirst = false;

		let resolveFirst!: (value: string) => void;
		let resolveSecond!: (value: string) => void;
		const p1 = new Promise<string>((r) => (resolveFirst = r));
		const p2 = new Promise<string>((r) => (resolveSecond = r));

		const { container } = mount(SuspenseHiddenRevealApp, {
			count: 16,
			workMs: 2,
			suspend2At: 10,
			expose: (c) => (controls = c),
			onRowRender: (id) => {
				timeline.push(`row:${id}`);
				if (!armedFirst) {
					armedFirst = true;
					postTask(() => {
						if (!container.isConnected) return;
						timeline.push(
							`task:pending=${container.querySelector('#pending')?.textContent ?? 'none'}`,
						);
					});
				}
			},
			onLeadEffect: (label) => leadEffects.push(label),
			onLeadRef: (ev) => leadRefs.push(ev),
		});

		controls.startRoute('waterfall', p1, p2);
		await waitFor(() => container.querySelector('#pending')?.textContent === 'loading:waterfall');

		resolveFirst('v1');
		// Wait until slice 1 yielded and slice 2 reached row 10 and re-suspended.
		await waitFor(() => timeline.includes('row:9'));
		await nextTask();
		await nextTask();

		expect(container.querySelector('#pending')?.textContent).toBe('loading:waterfall');
		expect(leadEffects).toEqual([]);
		expect(leadRefs).toEqual([]);
		const taskIndex = timeline.findIndex((entry) => entry.startsWith('task:'));
		const row9Index = timeline.indexOf('row:9');
		expect(taskIndex).toBeGreaterThan(0);
		expect(taskIndex).toBeLessThan(row9Index);
		expect(timeline[taskIndex]).toBe('task:pending=loading:waterfall');

		// Resolving the second promise completes the reveal and runs lead effect & ref once.
		resolveSecond('v2');
		await vi.waitFor(() => {
			expect(container.querySelector('#pending')).toBeNull();
			expect(container.querySelectorAll('#revealed-list li').length).toBe(16);
		});

		expect(container.querySelectorAll('#revealed-list li')[10]!.textContent).toBe(
			'waterfall:v1:10:v2',
		);
		await vi.waitFor(() => expect(leadEffects).toEqual(['waterfall:v1']));
		expect(leadRefs[leadRefs.length - 1]).toBe('waterfall:v1:attach');
	});

	it('catches an error thrown on a later slice of a hidden-reveal replay without leaking earlier effects', async () => {
		let controls!: HiddenRevealSliceControls;
		const leadEffects: string[] = [];
		const leadRefs: string[] = [];
		const timeline: string[] = [];
		let armed = false;

		let resolveFirst!: (value: string) => void;
		const p1 = new Promise<string>((r) => (resolveFirst = r));

		const { container } = mount(SuspenseHiddenRevealApp, {
			count: 16,
			workMs: 2,
			failAt: 10,
			expose: (c) => (controls = c),
			onRowRender: (id) => {
				timeline.push(`row:${id}`);
				if (!armed) {
					armed = true;
					postTask(() => {
						if (!container.isConnected) return;
						timeline.push(
							`task:pending=${container.querySelector('#pending')?.textContent ?? 'none'}`,
						);
					});
				}
			},
			onLeadEffect: (label) => leadEffects.push(label),
			onLeadRef: (ev) => leadRefs.push(ev),
		});

		controls.startRoute('broken', p1);
		await waitFor(() => container.querySelector('#pending')?.textContent === 'loading:broken');

		resolveFirst('boom');
		await vi.waitFor(() => {
			expect(container.querySelector('#caught')?.textContent).toBe('row 10 boom');
		});

		const taskIndex = timeline.findIndex((entry) => entry.startsWith('task:'));
		const row9Index = timeline.indexOf('row:9');
		expect(taskIndex).toBeGreaterThan(0);
		expect(taskIndex).toBeLessThan(row9Index);
		expect(timeline[taskIndex]).toBe('task:pending=loading:broken');
		expect(container.querySelector('#pending')).toBeNull();
		expect(leadEffects).toEqual([]);
		expect(leadRefs).toEqual([]);
	});

	it('time-slices a parent transition updating an already-suspended Suspense boundary and refreshes fallback if still pending', async () => {
		let controls!: HiddenRevealSliceControls;
		const timeline: string[] = [];
		let armed = false;

		let resolveFirst!: (value: string) => void;
		let resolveSecond!: (value: string) => void;
		const p1 = new Promise<string>((r) => (resolveFirst = r));
		const p2 = new Promise<string>((r) => (resolveSecond = r));

		const { container } = mount(SuspenseHiddenRevealApp, {
			count: 16,
			workMs: 2,
			suspend2At: 10,
			expose: (c) => (controls = c),
			onRowRender: (id, label) => {
				if (!label.startsWith('next:')) return;
				timeline.push(`row:${id}`);
				if (!armed) {
					armed = true;
					postTask(() => {
						if (!container.isConnected) return;
						timeline.push(
							`task:pending=${container.querySelector('#pending')?.textContent ?? 'none'}`,
						);
					});
				}
			},
		});

		controls.startRoute('first', p1);
		await waitFor(() => container.querySelector('#pending')?.textContent === 'loading:first');

		// Parent transition updates the suspended boundary with new inputs that still suspend at row 10.
		controls.startRoute('next', null, p2);
		await waitFor(() => container.querySelector('#pending')?.textContent === 'loading:next');

		const taskIndex = timeline.findIndex((entry) => entry.startsWith('task:'));
		const row9Index = timeline.indexOf('row:9');
		expect(taskIndex).toBeGreaterThan(0);
		expect(taskIndex).toBeLessThan(row9Index);
		expect(timeline[taskIndex]).toBe('task:pending=loading:first');

		// Now resolve p2 and confirm final reveal.
		resolveSecond('done');
		await vi.waitFor(() => {
			expect(container.querySelector('#pending')).toBeNull();
			expect(container.querySelectorAll('#revealed-list li').length).toBe(16);
		});
		expect(container.querySelectorAll('#revealed-list li')[10]!.textContent).toBe(
			'next:sync:10:done',
		);
		// Keep resolveFirst referenced so GC doesn't collect p1 prematurely.
		resolveFirst('unused');
	});

	it('time-slices and preempts a descriptor (h/Suspense) hidden-reveal replay cleanly', async () => {
		let setUrgent!: (v: string) => void;
		let setResource!: (p: Promise<string> | null) => void;
		let preempted = false;
		let urgentDom: { urgent: string | null; pending: string | null } | null = null;
		const timeline: string[] = [];

		function burn(ms: number): void {
			const end = performance.now() + ms;
			while (performance.now() < end) {}
		}

		function SlowJsxRow({ id, label }: { id: number; label: string }) {
			burn(2);
			timeline.push(`row:${id}`);
			if (!preempted) {
				preempted = true;
				postTask(() => {
					setUrgent('jsx-urgent');
					queueMicrotask(() => {
						urgentDom = {
							urgent: container.querySelector('#jsx-urgent')?.textContent ?? null,
							pending: container.querySelector('#jsx-pending')?.textContent ?? null,
						};
					});
				});
			}
			return h('li', null, `${label}:${id}`);
		}

		const SlowJsxBody = memo(function SlowJsxBody({
			resource,
		}: {
			resource: Promise<string> | null;
		}) {
			if (!resource) return h('p', { id: 'jsx-idle' }, 'idle');
			const value = use(resource);
			return h(
				'ul',
				{ id: 'jsx-list' },
				Array.from({ length: 20 }, (_, id) => h(SlowJsxRow, { key: id, id, label: value })),
			);
		});

		const UrgentSibling = function UrgentSibling() {
			const [urgent, _setUrgent] = useState('u0', Symbol.for('jsx-urgent'));
			setUrgent = _setUrgent;
			return h('span', { id: 'jsx-urgent' }, urgent);
		};

		function JsxRevealApp() {
			const [resource, _setResource] = useState<Promise<string> | null>(
				null,
				Symbol.for('jsx-resource'),
			);
			setResource = _setResource;
			return h(
				'section',
				null,
				h(UrgentSibling, null),
				resource
					? h(Suspense, {
							fallback: h('p', { id: 'jsx-pending' }, 'jsx-loading'),
							children: h(SlowJsxBody, { resource }),
						})
					: h('p', { id: 'jsx-idle' }, 'idle'),
			);
		}

		let resolveResource!: (v: string) => void;
		const promise = new Promise<string>((r) => (resolveResource = r));

		const { container } = mount(JsxRevealApp, {});
		expect(container.querySelector('#jsx-idle')?.textContent).toBe('idle');

		startTransition(() => setResource(promise));
		await waitFor(() => container.querySelector('#jsx-pending')?.textContent === 'jsx-loading');

		resolveResource('jsx-ok');
		await vi.waitFor(() => {
			expect(container.querySelector('#jsx-pending')).toBeNull();
			expect(container.querySelectorAll('#jsx-list li').length).toBe(20);
			expect(container.querySelector('#jsx-urgent')?.textContent).toBe('jsx-urgent');
		});

		expect(preempted).toBe(true);
		expect(urgentDom).toEqual({ urgent: 'jsx-urgent', pending: 'jsx-loading' });
		expect(container.querySelectorAll('#jsx-list li')[19]!.textContent).toBe('jsx-ok:19');
	});

	it('time-slices a held-transition hidden-reveal replay after fallback timeout', async () => {
		const previousTimeout = getTransitionFallbackTimeout();
		setTransitionFallbackTimeout(15);
		try {
			let controls!: HiddenRevealSliceControls;
			const timeline: string[] = [];
			let armed = false;

			let resolveNext!: (v: string) => void;
			const nextPromise = new Promise<string>((r) => (resolveNext = r));

			const { container } = mount(SuspenseHiddenRevealApp, {
				count: 20,
				workMs: 2,
				expose: (c) => (controls = c),
				onRowRender: (id, label) => {
					if (!label.startsWith('page2:')) return;
					timeline.push(`row:${id}`);
					if (!armed) {
						armed = true;
						postTask(() => {
							if (!container.isConnected) return;
							const list = container.querySelector('#revealed-list') as HTMLElement | null;
							timeline.push(
								`task:pending=${container.querySelector('#pending')?.textContent ?? 'none'}:display=${list?.parentElement?.style.display ?? 'absent'}`,
							);
						});
					}
				},
			});

			// Resolve initial boundary so a subsequent transition enters HELD_TRANSITIONS.
			controls.openRoute('page1', null);
			await vi.waitFor(() => {
				expect(container.querySelectorAll('#revealed-list li').length).toBe(20);
			});

			// Transition suspends on nextPromise; finite timeout swaps to @pending while held.
			controls.startRoute('page2', nextPromise);
			await vi.waitFor(() => {
				expect(container.querySelector('#pending')?.textContent).toBe('loading:page2');
			});
			expect(container.querySelector('#status')?.textContent).toBe('pending');

			resolveNext('loaded');
			await vi.waitFor(() => {
				expect(container.querySelector('#pending')).toBeNull();
				expect(container.querySelector('#status')?.textContent).toBe('idle');
				expect(container.querySelectorAll('#revealed-list li')[19]?.textContent).toBe(
					'page2:loaded:19',
				);
			});

			const taskIndex = timeline.findIndex((e) => e.startsWith('task:'));
			const lastRowIndex = timeline.lastIndexOf('row:19');
			expect(taskIndex).toBeGreaterThan(0);
			expect(taskIndex).toBeLessThan(lastRowIndex);
			expect(timeline[taskIndex]).toBe('task:pending=loading:page2:display=none');
		} finally {
			setTransitionFallbackTimeout(previousTimeout);
		}
	});

	it('cleans up deferred single-root slots when a later slice of a hidden reveal re-suspends', async () => {
		let resolveFirst!: (v: string) => void;
		let resolveSecond!: (v: string) => void;
		const firstPromise = new Promise<string>((r) => (resolveFirst = r));
		const secondPromise = new Promise<string>((r) => (resolveSecond = r));
		let firstCount = 0;
		let secondCount = 0;

		const { container } = mount(SlowSingleRootPairApp, {
			first: firstPromise,
			second: secondPromise,
			workMs: 7,
			onFirst: () => firstCount++,
			onSecond: () => secondCount++,
		});
		expect(container.querySelector('#pair-pending')?.textContent).toBe('pair-loading');

		// Settling firstPromise lets the first single-root panel render (>5ms budget) so
		// the second single-root panel is deferred to slice 2, where it suspends on secondPromise.
		resolveFirst('first-ok');
		await vi.waitFor(() => {
			expect(firstCount).toBeGreaterThanOrEqual(1);
		});
		expect(secondCount).toBe(0);
		expect(container.querySelector('#pair-pending')?.textContent).toBe('pair-loading');

		// Settling secondPromise must reveal both siblings without a detached-anchor NotFoundError.
		resolveSecond('second-ok');
		await vi.waitFor(() => {
			expect(container.querySelector('#pair-pending')).toBeNull();
			expect(container.querySelector('#lead-single-root')?.textContent).toBe('first-ok');
			expect(container.querySelector('#tail-single-root')?.textContent).toBe('second-ok');
		});
	});

	it('removes a keyed row whose sole memo child mounted in a later useDeferredValue slice', async () => {
		useVirtualClock();
		let controls!: DeferredMemoRowsControls;
		const { container } = mount(DeferredMemoRowsApp, {
			workMs: 8,
			expose: (c: DeferredMemoRowsControls) => (controls = c),
		});
		const labels = () => Array.from(container.querySelectorAll('li'), (li) => li.textContent);
		const settled = (count: string) =>
			container.querySelector(`section[aria-busy="false"][data-count="${count}"]`) !== null;
		const first = container.querySelector('li');
		expect(labels()).toEqual(['0']);

		// Each expand yields between mounting the second row and mounting its
		// child, so every collapse must remove the child's <li> with its row.
		for (let i = 0; i < 3; i++) {
			controls.toggle();
			await waitFor(() => settled('2'));
			expect(labels()).toEqual(['0', '1']);
			expect(container.querySelector('li')).toBe(first);

			controls.toggle();
			await waitFor(() => settled('1'));
			expect(labels()).toEqual(['0']);
			expect(container.querySelector('li')).toBe(first);
		}
	});

	it('preserves a preempted held-transition hidden reveal when a descendant transition drains first', async () => {
		useVirtualClock();
		const previousTimeout = getTransitionFallbackTimeout();
		setTransitionFallbackTimeout(15);
		try {
			let setRoute!: (v: { name: string; p: Promise<string> | null }) => void;
			let setSibling!: (v: string) => void;
			let setUrgent!: (v: string) => void;
			let setDescendant!: (v: number) => void;
			let preempted = false;
			let resolveMain!: (v: string) => void;
			let resolveOther!: (v: string) => void;
			const mainPromise = new Promise<string>((r) => (resolveMain = r));
			const otherPromise = new Promise<string>((r) => (resolveOther = r));

			const descSlot = Symbol('desc-badge');
			const routeSlot = Symbol('entangled-route');
			const otherSlot = Symbol('entangled-other');
			const urgentSlot = Symbol('entangled-urgent');

			function DescendantBadge() {
				const [n, updateN] = useState(0, descSlot);
				setDescendant = updateN;
				return h('span', { id: 'desc-badge' }, String(n));
			}

			function MainContent({ name, p }: { name: string; p: Promise<string> | null }) {
				const val = p !== null ? use(p) : 'ready';
				if (name === 'v2') {
					burnMs(7);
					if (!preempted) {
						preempted = true;
						// Queue an urgent parent update (preempts the sliced reveal) alongside a
						// descendant transition inside the same hidden boundary.
						postTask(() => {
							setUrgent('u1');
							startTransition(() => setDescendant(1));
						});
					}
				}
				return h(
					'section',
					{ id: 'main-content' },
					h(DescendantBadge, null),
					...Array.from({ length: 12 }, (_, i) => {
						if (name === 'v2') burnMs(1);
						return h('span', { key: i, className: 'main-row' }, `${name}:${val}:${i}`);
					}),
				);
			}

			function OtherContent({ p }: { p: Promise<string> | null }) {
				const val = p !== null ? use(p) : 'init';
				return h('span', { id: 'other-content' }, val);
			}

			function EntangledRevealApp() {
				const [route, updateRoute] = useState<{ name: string; p: Promise<string> | null }>(
					{ name: 'v1', p: null },
					routeSlot,
				);
				const [other, updateOther] = useState<Promise<string> | null>(null, otherSlot);
				const [urgent, updateUrgent] = useState('u0', urgentSlot);
				setRoute = updateRoute;
				setSibling = (v) => updateOther(v === 'hold' ? otherPromise : null);
				setUrgent = updateUrgent;
				return h(
					'div',
					null,
					h('span', { id: 'entangled-urgent' }, urgent),
					h('span', { id: 'entangled-route' }, route.name),
					h(Suspense, {
						fallback: h('p', { id: 'main-pending' }, 'main-loading'),
						children: h(MainContent, { name: route.name, p: route.p }),
					}),
					h(Suspense, {
						fallback: h('p', { id: 'other-pending' }, 'other-loading'),
						children: h(OtherContent, { p: other }),
					}),
				);
			}

			const { container } = mount(EntangledRevealApp, {});
			expect(container.querySelector('#main-content')).not.toBeNull();
			expect(container.querySelector('#other-content')?.textContent).toBe('init');

			// Entangle both boundaries in one transition; after fallback timeout both show
			// @pending and the transition commits around them. The timeout's swap queues that
			// commit as a separate task, so wait for the committed route as well: a check that
			// lands between the swap and that task would resolve main against the old route.
			startTransition(() => {
				setRoute({ name: 'v2', p: mainPromise });
				setSibling('hold');
			});
			await vi.waitFor(() => {
				expect(container.querySelector('#main-pending')?.textContent).toBe('main-loading');
				expect(container.querySelector('#other-pending')?.textContent).toBe('other-loading');
				expect(container.querySelector('#entangled-route')?.textContent).toBe('v2');
			});

			// Resolve only mainPromise; preemption + descendant transition must NOT cause
			// main to bypass the entangled barrier while otherPromise is still pending.
			resolveMain('loaded');
			await vi.waitFor(() => {
				expect(container.querySelector('#entangled-urgent')?.textContent).toBe('u1');
			});
			// The descendant transition drains inside the hidden primary, then the re-queued
			// main reveal gets a few tasks to run and settle into STAGED_REVEALS.
			await vi.waitFor(() => {
				expect(container.querySelector('#desc-badge')?.textContent).toBe('1');
			});
			for (let i = 0; i < 10; i++) await nextTask();
			// The 15 ms fallback timeout is a real host timer, so also wait past it: a
			// regression that reveals main when that timer fires must fail here.
			await new Promise((resolve) => setTimeout(resolve, 40));
			expect(container.querySelector('#main-pending')?.textContent).toBe('main-loading');
			expect(container.querySelector('#other-pending')?.textContent).toBe('other-loading');

			// Once otherPromise resolves, both boundaries reveal together with the descendant update.
			resolveOther('other-ok');
			await vi.waitFor(() => {
				expect(container.querySelector('#main-pending')).toBeNull();
				expect(container.querySelector('#other-pending')).toBeNull();
				expect(container.querySelector('#other-content')?.textContent).toBe('other-ok');
				expect(container.querySelector('#desc-badge')?.textContent).toBe('1');
			});
		} finally {
			setTransitionFallbackTimeout(previousTimeout);
		}
	});

	it('applies a transition after a page that showed its data in several slices is removed', async () => {
		// Every look at the clock uses up the budget of a slice.
		let now = 0;
		vi.spyOn(performance, 'now').mockImplementation(() => (now += 6));
		const controls = {} as RemovedRevealControls;
		const { container } = mount(RemovedRevealApp, { controls });
		const shown = () =>
			[...container.querySelector('main')!.children]
				.filter((element) => (element as HTMLElement).style.display !== 'none')
				.map((element) => element.textContent)
				.join('')
				.trim();
		await act(async () => startTransition(() => controls.setCount(1)));
		expect(shown()).toBe('outer row inner row count 1 count 1 count 1');

		const outer = Promise.withResolvers<string>();
		const inner = Promise.withResolvers<string>();
		flushSync(() => {
			controls.outer(outer.promise);
			controls.inner(inner.promise);
		});
		expect(shown()).toBe('loading page count 1 count 1 count 1');
		await act(() => {
			outer.resolve('first');
			inner.resolve('second');
		});
		expect(shown()).toBe('first row second row count 1 count 1 count 1');

		flushSync(() => controls.removePage());
		expect(shown()).toBe('count 1 count 1 count 1');
		await act(async () => startTransition(() => controls.setCount(2)));
		expect(shown()).toBe('count 2 count 2 count 2');
	});

	it('commits urgent updates on a disjoint sibling without preempting or re-rendering a paused transition', async () => {
		let controls!: DisjointWorkReuseControls;
		const rowCounts = new Array<number>(16).fill(0);
		let urgentSnapshots: Array<{ text: string | null; status: string | null; rows: number }> = [];
		let sentUrgent = false;

		const { container } = mount(DisjointWorkReuseApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id) => {
				rowCounts[id]++;
				if (!sentUrgent && id === 0) {
					sentUrgent = true;
					postTask(() => {
						const input = container.querySelector('#disjoint-input') as HTMLInputElement;
						input.value = 'a';
						input.dispatchEvent(new Event('input', { bubbles: true }));
						urgentSnapshots.push({
							text: container.querySelector('#disjoint-text')!.textContent,
							status: container.querySelector('#disjoint-status')!.textContent,
							rows: container.querySelectorAll('#disjoint-rows li').length,
						});
						postTask(() => {
							input.value = 'ab';
							input.dispatchEvent(new Event('input', { bubbles: true }));
							urgentSnapshots.push({
								text: container.querySelector('#disjoint-text')!.textContent,
								status: container.querySelector('#disjoint-status')!.textContent,
								rows: container.querySelectorAll('#disjoint-rows li').length,
							});
						});
					});
				}
			},
		});

		controls.startQuery('alpha');
		await waitFor(
			() =>
				container.querySelector('#disjoint-status')!.textContent === 'idle' &&
				container.querySelectorAll('#disjoint-rows li').length === 16,
		);

		expect(urgentSnapshots).toEqual([
			{ text: 'a', status: 'pending', rows: 0 },
			{ text: 'ab', status: 'pending', rows: 0 },
		]);
		expect(container.querySelector('#disjoint-text')!.textContent).toBe('ab');
		expect(container.querySelector('#disjoint-query')!.textContent).toBe('alpha');
		expect(container.querySelectorAll('#disjoint-rows li')[15]!.textContent).toBe('alpha:15');
		// Disjoint urgent commits must reuse all already-completed slice work: every row renders once.
		expect(rowCounts).toEqual(new Array<number>(16).fill(1));
	});

	it('defers discrete-event hidden reveals off the input microtask and reuses reveal work across disjoint typing', async () => {
		let resolvePromise!: (v: string) => void;
		const promise = new Promise<string>((r) => {
			resolvePromise = r;
		});
		const rowCounts = new Array<number>(16).fill(0);
		let typedSecond = false;
		let secondKeySnapshot: { text: string | null; pending: boolean; rows: number } | null = null;

		const { container } = mount(DisjointSuspenseRevealApp, {
			count: 16,
			workMs: 2,
			promise,
			onFirstInput: () => {
				resolvePromise('ready');
			},
			onRowRender: (id) => {
				rowCounts[id]++;
				if (!typedSecond && id === 0) {
					typedSecond = true;
					postTask(() => {
						const input = container.querySelector('#disjoint-input') as HTMLInputElement;
						input.value = 'ab';
						input.dispatchEvent(new Event('input', { bubbles: true }));
						secondKeySnapshot = {
							text: container.querySelector('#disjoint-text')!.textContent,
							pending: container.querySelector('#disjoint-pending') !== null,
							rows: container.querySelectorAll('li').length,
						};
					});
				}
			},
		});

		expect(container.querySelector('#disjoint-pending')?.textContent).toBe('loading');
		// Install transition drivers (mimicking an app that uses transitions) before discrete input.
		startTransition(() => {});
		await nextTask();

		const input = container.querySelector('#disjoint-input') as HTMLInputElement;
		input.value = 'a';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		expect(container.querySelector('#disjoint-text')!.textContent).toBe('a');
		// Drain microtasks only: the hidden reveal must defer to the host task, not burn slice #1 on the input microtask.
		await Promise.resolve();
		await Promise.resolve();
		expect(rowCounts[0]).toBe(0);

		await vi.waitFor(() => {
			expect(container.querySelector('#disjoint-pending')).toBeNull();
			expect(container.querySelectorAll('li').length).toBe(16);
		});

		expect(typedSecond).toBe(true);
		expect(secondKeySnapshot).toEqual({ text: 'ab', pending: true, rows: 0 });
		expect(container.querySelector('#disjoint-text')!.textContent).toBe('ab');
		expect(container.querySelectorAll('li')[15]!.textContent).toBe('details:ready:15');
		// Disjoint typing must not restart the sliced hidden reveal: every row renders once.
		expect(rowCounts).toEqual(new Array<number>(16).fill(1));
	});

	it('preempts a paused transition when a disjoint sibling layout effect updates the paused subtree', async () => {
		let controls!: DisjointWorkReuseControls;
		let triggered = false;

		const { container } = mount(DisjointWorkReuseApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id, label) => {
				if (!triggered && label === 'stale' && id === 0) {
					triggered = true;
					postTask(() => controls.setUrgent('trigger'));
				}
			},
			onDraftLayout: (value) => {
				if (value === 'trigger') controls.setPanelUrgent!('fresh');
			},
		});

		controls.startQuery('stale');
		await waitFor(
			() =>
				container.querySelector('#disjoint-query')!.textContent === 'fresh' &&
				container.querySelectorAll('#disjoint-rows li').length === 16,
		);

		expect(triggered).toBe(true);
		expect(container.querySelector('#disjoint-text')!.textContent).toBe('trigger');
		expect(container.querySelectorAll('#disjoint-rows li')[0]!.textContent).toBe('fresh:0');
		expect(container.querySelectorAll('#disjoint-rows li')[15]!.textContent).toBe('fresh:15');
	});

	it('preempts and rolls back a paused transition when a disjoint sibling throws into a shared error boundary', async () => {
		let controls!: DisjointWorkReuseControls;
		let rowsAfterThrow = 0;
		let threw = false;

		const { container } = mount(DisjointWorkReuseApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			throwOnDraft: 'explode',
			onRowRender: (id) => {
				if (threw) {
					rowsAfterThrow++;
					return;
				}
				if (id === 0) {
					postTask(() => {
						threw = true;
						controls.setUrgent('explode');
					});
				}
			},
		});

		controls.startQuery('alpha');
		await waitFor(() => container.querySelector('#disjoint-caught') !== null);
		await nextTask();
		await nextTask();

		expect(container.querySelector('#disjoint-caught')!.textContent).toBe('boom:explode');
		expect(container.querySelector('#disjoint-panel')).toBeNull();
		expect(rowsAfterThrow).toBe(0);
	});

	it('reuses paused parent-owned useTransition work across urgent updates inside a memoized descendant', async () => {
		let controls!: ParentReuseControls;
		const rowCounts = new Array<number>(16).fill(0);
		const urgentSnapshots: Array<{ text: string | null; status: string | null; rows: number }> = [];
		let sentUrgent = false;

		const { container } = mount(ParentOwnedTransitionMemoApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id) => {
				rowCounts[id]++;
				if (!sentUrgent && id === 0) {
					sentUrgent = true;
					postTask(() => {
						const input = container.querySelector('#parent-input') as HTMLInputElement;
						input.value = 'a';
						input.dispatchEvent(new Event('input', { bubbles: true }));
						urgentSnapshots.push({
							text: container.querySelector('#parent-text')!.textContent,
							status: container.querySelector('#parent-status')!.textContent,
							rows: container.querySelectorAll('#parent-rows li').length,
						});
						postTask(() => {
							input.value = 'ab';
							input.dispatchEvent(new Event('input', { bubbles: true }));
							urgentSnapshots.push({
								text: container.querySelector('#parent-text')!.textContent,
								status: container.querySelector('#parent-status')!.textContent,
								rows: container.querySelectorAll('#parent-rows li').length,
							});
						});
					});
				}
			},
		});

		controls.startQuery('alpha');
		await waitFor(
			() =>
				container.querySelector('#parent-status')!.textContent === 'idle' &&
				container.querySelectorAll('#parent-rows li').length === 16,
		);

		expect(urgentSnapshots).toEqual([
			{ text: 'a', status: 'pending', rows: 0 },
			{ text: 'ab', status: 'pending', rows: 0 },
		]);
		expect(container.querySelector('#parent-text')!.textContent).toBe('ab');
		expect(container.querySelector('#parent-query')!.textContent).toBe('alpha');
		expect(container.querySelectorAll('#parent-rows li')[15]!.textContent).toBe('alpha:15');
		expect(rowCounts).toEqual(new Array<number>(16).fill(1));
	});

	it('reuses paused parent-owned useDeferredValue work across urgent updates inside a memoized descendant', async () => {
		let controls!: ParentReuseControls;
		const rowCounts = new Array<number>(16).fill(0);
		const urgentSnapshots: Array<{ text: string | null; rows: number }> = [];
		let sentUrgent = false;

		const { container } = mount(ParentOwnedDeferredMemoApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id) => {
				rowCounts[id]++;
				if (!sentUrgent && id === 0) {
					sentUrgent = true;
					postTask(() => {
						const input = container.querySelector('#parent-input') as HTMLInputElement;
						input.value = 'x';
						input.dispatchEvent(new Event('input', { bubbles: true }));
						urgentSnapshots.push({
							text: container.querySelector('#parent-text')!.textContent,
							rows: container.querySelectorAll('#parent-rows li').length,
						});
						postTask(() => {
							input.value = 'xy';
							input.dispatchEvent(new Event('input', { bubbles: true }));
							urgentSnapshots.push({
								text: container.querySelector('#parent-text')!.textContent,
								rows: container.querySelectorAll('#parent-rows li').length,
							});
						});
					});
				}
			},
		});

		controls.startQuery('beta');
		await waitFor(
			() =>
				container.querySelector('#parent-query')!.textContent === 'beta' &&
				container.querySelectorAll('#parent-rows li').length === 16,
		);

		expect(urgentSnapshots).toEqual([
			{ text: 'x', rows: 0 },
			{ text: 'xy', rows: 0 },
		]);
		expect(container.querySelector('#parent-text')!.textContent).toBe('xy');
		expect(container.querySelectorAll('#parent-rows li')[15]!.textContent).toBe('beta:15');
		expect(rowCounts).toEqual(new Array<number>(16).fill(1));
	});

	it('reuses paused parent-owned useTransition work across urgent updates inside a compiler auto-memoized .tsrx shell', async () => {
		let controls!: ParentReuseControls;
		const rowCounts = new Array<number>(16).fill(0);
		let urgentSnapshot: { text: string | null; status: string | null; rows: number } | null = null;
		let sentUrgent = false;

		const { container } = mount(ParentOwnedAutoMemoApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id) => {
				rowCounts[id]++;
				if (!sentUrgent && id === 0) {
					sentUrgent = true;
					postTask(() => {
						const input = container.querySelector('#parent-input') as HTMLInputElement;
						input.value = 'auto';
						input.dispatchEvent(new Event('input', { bubbles: true }));
						urgentSnapshot = {
							text: container.querySelector('#parent-text')!.textContent,
							status: container.querySelector('#parent-status')!.textContent,
							rows: container.querySelectorAll('#parent-rows li').length,
						};
					});
				}
			},
		});

		controls.startQuery('delta');
		await waitFor(
			() =>
				container.querySelector('#parent-status')!.textContent === 'idle' &&
				container.querySelectorAll('#parent-rows li').length === 16,
		);

		expect(urgentSnapshot).toEqual({ text: 'auto', status: 'pending', rows: 0 });
		expect(container.querySelector('#parent-text')!.textContent).toBe('auto');
		expect(container.querySelector('#parent-query')!.textContent).toBe('delta');
		expect(container.querySelectorAll('#parent-rows li')[15]!.textContent).toBe('delta:15');
		expect(rowCounts).toEqual(new Array<number>(16).fill(1));
	});

	it('reuses paused parent-owned useTransition work across urgent updates inside a children-passthrough descendant', async () => {
		let controls!: ParentReuseControls;
		const rowCounts = new Array<number>(16).fill(0);
		let urgentSnapshot: { text: string | null; status: string | null; rows: number } | null = null;
		let sentUrgent = false;

		const { container } = mount(ParentOwnedChildrenPassthroughApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id) => {
				rowCounts[id]++;
				if (!sentUrgent && id === 0) {
					sentUrgent = true;
					postTask(() => {
						const input = container.querySelector('#parent-input') as HTMLInputElement;
						input.value = 'hi';
						input.dispatchEvent(new Event('input', { bubbles: true }));
						urgentSnapshot = {
							text: container.querySelector('#parent-text')!.textContent,
							status: container.querySelector('#parent-status')!.textContent,
							rows: container.querySelectorAll('#parent-rows li').length,
						};
					});
				}
			},
		});

		controls.startQuery('gamma');
		await waitFor(
			() =>
				container.querySelector('#parent-status')!.textContent === 'idle' &&
				container.querySelectorAll('#parent-rows li').length === 16,
		);

		expect(urgentSnapshot).toEqual({ text: 'hi', status: 'pending', rows: 0 });
		expect(container.querySelector('#parent-text')!.textContent).toBe('hi');
		expect(container.querySelector('#parent-query')!.textContent).toBe('gamma');
		expect(container.querySelectorAll('#parent-rows li')[15]!.textContent).toBe('gamma:15');
		expect(rowCounts).toEqual(new Array<number>(16).fill(1));
	});

	it('preempts a paused parent transition when the transition mutated a Context consumed by a memoized descendant', async () => {
		let controls!: ParentReuseControls;
		const rowCounts = new Array<number>(16).fill(0);
		let urgentSnapshot: { text: string | null; theme: string | null; rows: number } | null = null;
		let sentUrgent = false;

		const { container } = mount(ParentOwnedContextMutationApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id) => {
				rowCounts[id]++;
				if (!sentUrgent && id === 0) {
					sentUrgent = true;
					postTask(() => {
						const input = container.querySelector('#parent-input') as HTMLInputElement;
						input.value = 'ctx-u';
						input.dispatchEvent(new Event('input', { bubbles: true }));
						urgentSnapshot = {
							text: container.querySelector('#parent-text')!.textContent,
							theme: container.querySelector('#parent-theme')!.textContent,
							rows: container.querySelectorAll('#parent-rows li').length,
						};
					});
				}
			},
		});

		expect(container.querySelector('#parent-theme')!.textContent).toBe('light');
		controls.startQuery('themed');
		await waitFor(
			() =>
				container.querySelector('#parent-status')!.textContent === 'idle' &&
				container.querySelectorAll('#parent-rows li').length === 16,
		);

		// Context changed during the paused slice, so the urgent update must preempt and keep committed 'light' theme mid-flight.
		expect(urgentSnapshot).toEqual({ text: 'ctx-u', theme: 'light', rows: 0 });
		expect(rowCounts[0]).toBeGreaterThanOrEqual(2);
		expect(container.querySelector('#parent-text')!.textContent).toBe('ctx-u');
		expect(container.querySelector('#parent-theme')!.textContent).toBe('dark');
		expect(container.querySelector('#parent-query')!.textContent).toBe('themed');
	});

	it('preempts a paused parent transition when an urgent child already re-rendered with new props in the paused slice', async () => {
		let controls!: ParentReuseControls;
		const rowCounts = new Array<number>(16).fill(0);
		let urgentSnapshot: { text: string | null; echo: string | null; rows: number } | null = null;
		let sentUrgent = false;

		const { container } = mount(ParentOwnedUnmemoizedChildApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id) => {
				rowCounts[id]++;
				if (!sentUrgent && id === 0) {
					sentUrgent = true;
					postTask(() => {
						const input = container.querySelector('#parent-input') as HTMLInputElement;
						input.value = 'u1';
						input.dispatchEvent(new Event('input', { bubbles: true }));
						urgentSnapshot = {
							text: container.querySelector('#parent-text')!.textContent,
							echo: container.querySelector('#parent-echo')!.textContent,
							rows: container.querySelectorAll('#parent-rows li').length,
						};
					});
				}
			},
		});

		controls.startQuery('next');
		await waitFor(
			() =>
				container.querySelector('#parent-status')!.textContent === 'idle' &&
				container.querySelectorAll('#parent-rows li').length === 16,
		);

		// Child received new props in slice 1 (did not bail out), so urgent input must preempt and keep committed echo ''.
		expect(urgentSnapshot).toEqual({ text: 'u1', echo: '', rows: 0 });
		expect(rowCounts[0]).toBeGreaterThanOrEqual(2);
		expect(container.querySelector('#parent-text')!.textContent).toBe('u1');
		expect(container.querySelector('#parent-echo')!.textContent).toBe('next');
		expect(container.querySelector('#parent-query')!.textContent).toBe('next');
	});

	it('preempts a paused parent transition that retired a memoized descendant via @if', async () => {
		let controls!: ParentReuseControls;
		const rowCounts = new Array<number>(16).fill(0);
		let urgentSnapshot: { text: string | null; rows: number } | null = null;
		let sentUrgent = false;

		const { container } = mount(ParentOwnedRetiredMemoApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id) => {
				rowCounts[id]++;
				if (!sentUrgent && id === 0) {
					sentUrgent = true;
					postTask(() => {
						const input = container.querySelector('#parent-input') as HTMLInputElement;
						input.value = 'bye';
						input.dispatchEvent(new Event('input', { bubbles: true }));
						urgentSnapshot = {
							text: container.querySelector('#parent-text')!.textContent,
							rows: container.querySelectorAll('#parent-rows li').length,
						};
					});
				}
			},
		});

		controls.startQuery('gone');
		await waitFor(
			() =>
				container.querySelector('#parent-status')!.textContent === 'idle' &&
				container.querySelectorAll('#parent-rows li').length === 16,
		);

		expect(urgentSnapshot).toEqual({ text: 'bye', rows: 0 });
		expect(rowCounts[0]).toBeGreaterThanOrEqual(2);
		expect(container.querySelector('#parent-draft')).toBeNull();
		expect(container.querySelector('#parent-query')!.textContent).toBe('gone');
	});

	it('reuses paused parent-owned useTransition work alongside useEffect, event handlers, CompilerMemoRegion, and a sibling @try/@catch boundary', async () => {
		let controls!: ParentReuseControls;
		const rowCounts = new Array<number>(16).fill(0);
		const effectQueries: string[] = [];
		let urgentSnapshot: { text: string | null; status: string | null; rows: number } | null = null;
		let sentUrgent = false;

		const { container } = mount(ParentOwnedEffectAndErrorBoundaryApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onEffect: (q) => effectQueries.push(q),
			onRowRender: (id) => {
				rowCounts[id]++;
				if (!sentUrgent && id === 0) {
					sentUrgent = true;
					postTask(() => {
						const input = container.querySelector('#parent-input') as HTMLInputElement;
						input.value = 'live';
						input.dispatchEvent(new Event('input', { bubbles: true }));
						urgentSnapshot = {
							text: container.querySelector('#parent-text')!.textContent,
							status: container.querySelector('#parent-status')!.textContent,
							rows: container.querySelectorAll('#parent-rows li').length,
						};
					});
				}
			},
		});

		controls.startQuery('sigma');
		await waitFor(
			() =>
				container.querySelector('#parent-status')!.textContent === 'idle' &&
				container.querySelectorAll('#parent-rows li').length === 16,
		);
		await new Promise<void>((resolve) => requestAnimationFrame(() => postTask(() => resolve())));

		expect(urgentSnapshot).toEqual({ text: 'live', status: 'pending', rows: 0 });
		expect(container.querySelector('#parent-text')!.textContent).toBe('live');
		expect(container.querySelector('#parent-query')!.textContent).toBe('sigma');
		expect(container.querySelector('#parent-action')!.textContent).toBe('ready:sigma');
		expect(effectQueries).toEqual(['sigma']);
		expect(container.querySelectorAll('#parent-rows li')[15]!.textContent).toBe('sigma:15');
		expect(rowCounts).toEqual(new Array<number>(16).fill(1));
	});

	it('preempts a paused parent transition when an enclosing @try/@catch boundary wraps the bailed memo descendant', async () => {
		let controls!: ParentReuseControls;
		const rowCounts = new Array<number>(16).fill(0);
		let urgentSnapshot: { text: string | null; rows: number } | null = null;
		let sentUrgent = false;

		const { container } = mount(ParentOwnedEnclosingErrorBoundaryApp, {
			count: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id) => {
				rowCounts[id]++;
				if (!sentUrgent && id === 0) {
					sentUrgent = true;
					postTask(() => {
						const input = container.querySelector('#parent-input') as HTMLInputElement;
						input.value = 'guard';
						input.dispatchEvent(new Event('input', { bubbles: true }));
						urgentSnapshot = {
							text: container.querySelector('#parent-text')!.textContent,
							rows: container.querySelectorAll('#parent-rows li').length,
						};
					});
				}
			},
		});

		controls.startQuery('wrapped');
		await waitFor(
			() =>
				container.querySelector('#parent-status')!.textContent === 'idle' &&
				container.querySelectorAll('#parent-rows li').length === 16,
		);

		expect(urgentSnapshot).toEqual({ text: 'guard', rows: 0 });
		expect(rowCounts[0]).toBeGreaterThanOrEqual(2);
		expect(container.querySelector('#parent-text')!.textContent).toBe('guard');
		expect(container.querySelector('#parent-query')!.textContent).toBe('wrapped');
	});

	it.each(['before', 'after', 'props', 'move', 'replace'] as const)(
		'keeps the completed @for prefix across urgent row edits (%s)',
		async (position) => {
			useVirtualClock();
			let controls!: IntraForControls;
			const rowCounts = new Array<number>(16).fill(0);
			const during: unknown[] = [];
			const { container } = mount(IntraForMixedListApp, {
				memoCount: 4,
				updateCount: 16,
				workMs: 2,
				memoAfter: position !== 'before',
				changeTail: position === 'before' || position === 'after' ? undefined : position,
				expose: (c) => (controls = c),
				onRowRender: (id, label) => {
					if (label !== 'next') return;
					rowCounts[id]++;
					if ((id === 0 || id === 9) && rowCounts[id] === 1) {
						postTask(() => {
							controls.setUrgent('edit' + id);
							queueMicrotask(() =>
								during.push([
									edited().textContent,
									edited().getAttribute('data-label'),
									container.querySelector('#intra-label')!.textContent,
									container.querySelector('#intra-status')!.textContent,
									labels(),
								]),
							);
						});
					}
				},
			});
			const edited = () => container.querySelector('#intra-memo-urgent')!;
			const labels = () =>
				Array.from(
					container.querySelectorAll('#intra-rows li[data-update-id]'),
					(row) => row.textContent,
				);
			const original = edited();
			const initial = rowCounts.map((_, i) => 'init:' + i);

			controls.startLabel('next');
			await waitFor(
				() =>
					container.querySelector('#intra-status')!.textContent === 'idle' &&
					container.querySelector('#intra-label')!.textContent === 'next',
			);

			expect(during).toEqual([
				['edit0', 'init', 'init', 'pending', initial],
				['edit9', 'init', 'init', 'pending', initial],
			]);
			expect(labels()).toEqual(rowCounts.map((_, i) => 'next:' + i));
			expect(edited() === original).toBe(position !== 'replace');
			expect(edited().textContent).toBe(position === 'replace' ? 'm0' : 'edit9');
			expect(edited().getAttribute('data-label')).toBe(position === 'props' ? 'next' : 'init');
			if (position === 'move') expect(edited()).toBe(container.querySelector('li:last-child'));
			expect(rowCounts).toEqual(new Array<number>(16).fill(1));
		},
	);

	it('preempts intra-@for reuse when the list structurally reorders around the bailed row', async () => {
		let controls!: IntraForControls;
		const rowCounts = new Array<number>(16).fill(0);
		let urgentSnapshot: { urgent: string | null; label: string | null } | null = null;
		let sentUrgent = false;

		const { container } = mount(IntraForMixedListApp, {
			memoCount: 4,
			updateCount: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id, label) => {
				if (label !== 'reordered') return;
				rowCounts[id]++;
				if (!sentUrgent) {
					sentUrgent = true;
					postTask(() => {
						controls.setUrgent('moved');
						queueMicrotask(() => {
							urgentSnapshot = {
								urgent: container.querySelector('#intra-memo-urgent')!.textContent,
								label: container.querySelector('#intra-label')!.textContent,
							};
						});
					});
				}
			},
		});

		controls.startLabel('reordered', true);
		await waitFor(
			() =>
				container.querySelector('#intra-status')!.textContent === 'idle' &&
				container.querySelector('#intra-label')!.textContent === 'reordered',
		);

		expect(urgentSnapshot).toEqual({ urgent: 'moved', label: 'init' });
		expect(rowCounts.some((c) => c >= 2)).toBe(true);
		expect(container.querySelector('#intra-memo-urgent')!.textContent).toBe('moved');
		const lis = container.querySelectorAll('#intra-rows li');
		expect(lis[0]!.getAttribute('data-memo-id')).toBe('0');
		expect(lis[1]!.getAttribute('data-update-id')).toBe('0');
		expect(lis[1]!.textContent).toBe('reordered:0');
	});

	it('routes errors and suspensions thrown in a resumed keyed-prefix slice through @try boundaries', async () => {
		const initial = Array.from({ length: 16 }, (_, i) => ({ key: `k${i}`, label: 'init' }));

		let errorControls!: KeyedPrefixEdgeControls;
		const { container: errContainer } = mount(KeyedPrefixEdgeApp, {
			initial,
			workMs: 2,
			throwKey: 'k12',
			expose: (c) => (errorControls = c),
		});

		errorControls.startItems(
			Array.from({ length: 16 }, (_, i) => ({ key: `k${i}`, label: 'boom' })),
		);
		await waitFor(() => errContainer.querySelector('#edge-caught')?.textContent === 'boom:k12');
		expect(errContainer.querySelector('#edge-status')!.textContent).toBe('idle');

		let resolvePending!: (v: string) => void;
		const pending = new Promise<string>((r) => (resolvePending = r));
		let suspControls!: KeyedPrefixEdgeControls;
		const { container: suspContainer } = mount(KeyedPrefixEdgeApp, {
			initial,
			workMs: 2,
			suspendKey: 'k12',
			expose: (c) => (suspControls = c),
		});

		suspControls.startItems(
			Array.from({ length: 16 }, (_, i) => ({ key: `k${i}`, label: 'async' })),
			pending,
		);
		await waitFor(() => suspContainer.querySelector('#edge-status')!.textContent === 'pending');
		await new Promise<void>((r) => setTimeout(r, 40));
		expect(suspContainer.querySelector('#edge-pending')).toBeNull();
		expect(suspContainer.querySelector('#edge-rows li')!.textContent).toBe('init:k0');

		resolvePending('ok');
		await waitFor(
			() =>
				suspContainer.querySelector('#edge-status')!.textContent === 'idle' &&
				suspContainer.querySelector('#edge-rows li[data-row-key="k12"]')?.textContent ===
					'async:k12:ok',
		);
		expect(suspContainer.querySelectorAll('#edge-rows li').length).toBe(16);
		expect(suspContainer.querySelector('#edge-rows li[data-row-key="k15"]')!.textContent).toBe(
			'async:k15',
		);
	});

	it('preserves survivor DOM identity when a sliced prefix yields before a tail reorder, remove, and insert', async () => {
		const initial = Array.from({ length: 18 }, (_, i) => ({ key: `k${i}`, label: 'init' }));
		let controls!: KeyedPrefixEdgeControls;
		const { container } = mount(KeyedPrefixEdgeApp, {
			initial,
			workMs: 2,
			expose: (c) => (controls = c),
		});

		const beforeNodes = new Map<string, Element>();
		for (const li of container.querySelectorAll('#edge-rows li')) {
			beforeNodes.set(li.getAttribute('data-row-key')!, li);
		}

		// Keep prefix k0..k11 matching in order (spanning multiple 5 ms slices),
		// drop k12, reverse k13..k17, and append k18..k19.
		const nextItems = [
			...Array.from({ length: 12 }, (_, i) => ({ key: `k${i}`, label: 'v2' })),
			{ key: 'k17', label: 'v2' },
			{ key: 'k16', label: 'v2' },
			{ key: 'k15', label: 'v2' },
			{ key: 'k14', label: 'v2' },
			{ key: 'k13', label: 'v2' },
			{ key: 'k18', label: 'v2' },
			{ key: 'k19', label: 'v2' },
		];
		controls.startItems(nextItems);
		await waitFor(
			() =>
				container.querySelector('#edge-status')!.textContent === 'idle' &&
				container.querySelectorAll('#edge-rows li').length === nextItems.length,
		);

		const afterLis = Array.from(container.querySelectorAll('#edge-rows li'));
		expect(afterLis.map((li) => li.textContent)).toEqual(
			nextItems.map((item) => `${item.label}:${item.key}`),
		);
		for (const li of afterLis) {
			const key = li.getAttribute('data-row-key')!;
			if (beforeNodes.has(key)) {
				expect(li).toBe(beforeNodes.get(key));
			}
		}
	});

	it('yields in O(1) across keyed suffix walks (prepend) and preserves survivor DOM identity', async () => {
		const initial = Array.from({ length: 18 }, (_, i) => ({ key: `k${i}`, label: 'init' }));
		let controls!: KeyedPrefixEdgeControls;
		const timeline: string[] = [];
		let armed = false;

		const { container } = mount(KeyedPrefixEdgeApp, {
			initial,
			workMs: 2,
			expose: (c) => (controls = c),
			onRender: (key, label) => {
				if (label !== 'v2') return;
				timeline.push(`row:${key}`);
				if (!armed) {
					armed = true;
					postTask(() => {
						timeline.push(`task:count=${container.querySelectorAll('#edge-rows li').length}`);
					});
				}
			},
		});

		const beforeNodes = new Map<string, Element>();
		for (const li of container.querySelectorAll('#edge-rows li')) {
			beforeNodes.set(li.getAttribute('data-row-key')!, li);
		}

		// Prepend 3 new keys so prefixLen === 0 and all 18 survivors walk backwards in the suffix loop.
		const nextItems = [
			{ key: 'pre0', label: 'v2' },
			{ key: 'pre1', label: 'v2' },
			{ key: 'pre2', label: 'v2' },
			...Array.from({ length: 18 }, (_, i) => ({ key: `k${i}`, label: 'v2' })),
		];
		controls.startItems(nextItems);
		await waitFor(
			() =>
				container.querySelector('#edge-status')!.textContent === 'idle' &&
				container.querySelectorAll('#edge-rows li').length === nextItems.length,
		);

		const taskIdx = timeline.findIndex((e) => e.startsWith('task:'));
		const lastRowIdx = timeline.lastIndexOf('row:pre2');
		expect(taskIdx).toBeGreaterThan(0);
		expect(taskIdx).toBeLessThan(lastRowIdx);
		expect(timeline[taskIdx]).toBe('task:count=18');

		const afterLis = Array.from(container.querySelectorAll('#edge-rows li'));
		expect(afterLis.map((li) => li.textContent)).toEqual(
			nextItems.map((item) => `${item.label}:${item.key}`),
		);
		for (const li of afterLis) {
			const key = li.getAttribute('data-row-key')!;
			if (beforeNodes.has(key)) {
				expect(li).toBe(beforeNodes.get(key));
			}
		}
	});

	it('yields in O(1) during keyed pure-insert appends and rolls back cleanly on urgent preemption', async () => {
		const initial = [
			{ key: 'k0', label: 'init' },
			{ key: 'k1', label: 'init' },
		];
		let controls!: KeyedPrefixEdgeControls;
		const timeline: string[] = [];
		let armed = false;

		const { container } = mount(KeyedPrefixEdgeApp, {
			initial,
			workMs: 2,
			expose: (c) => (controls = c),
			onRender: (key, label) => {
				if (label !== 'append') return;
				timeline.push(`row:${key}`);
				if (!armed && key === 'add0') {
					armed = true;
					postTask(() => {
						timeline.push(`task:count=${container.querySelectorAll('#edge-rows li').length}`);
					});
				}
			},
		});

		const k0Node = container.querySelector('#edge-rows li[data-row-key="k0"]')!;
		const nextItems = [
			{ key: 'k0', label: 'append' },
			{ key: 'k1', label: 'append' },
			...Array.from({ length: 16 }, (_, i) => ({ key: `add${i}`, label: 'append' })),
		];
		controls.startItems(nextItems);
		await waitFor(
			() =>
				container.querySelector('#edge-status')!.textContent === 'idle' &&
				container.querySelectorAll('#edge-rows li').length === nextItems.length,
		);

		const taskIdx = timeline.findIndex((e) => e.startsWith('task:'));
		const lastRowIdx = timeline.lastIndexOf('row:add15');
		expect(taskIdx).toBeGreaterThan(0);
		expect(taskIdx).toBeLessThan(lastRowIdx);
		expect(timeline[taskIdx]).toBe('task:count=2');
		expect(container.querySelector('#edge-rows li[data-row-key="k0"]')).toBe(k0Node);
		expect(
			Array.from(container.querySelectorAll('#edge-rows li')).map((li) => li.textContent),
		).toEqual(nextItems.map((item) => `${item.label}:${item.key}`));

		// Preempt mid-pure-insert with an urgent replacement and confirm no leaked rows.
		let preempted = false;
		const urgentItems = [
			{ key: 'k0', label: 'urgent' },
			{ key: 'k1', label: 'urgent' },
		];
		let controls2!: KeyedPrefixEdgeControls;
		const { container: c2 } = mount(KeyedPrefixEdgeApp, {
			initial,
			workMs: 2,
			expose: (c) => (controls2 = c),
			onRender: (key, label) => {
				if (label === 'append2' && !preempted && key === 'more1') {
					preempted = true;
					postTask(() => controls2.setUrgentItems!(urgentItems));
				}
			},
		});
		controls2.startItems([
			{ key: 'k0', label: 'append2' },
			{ key: 'k1', label: 'append2' },
			...Array.from({ length: 16 }, (_, i) => ({ key: `more${i}`, label: 'append2' })),
		]);
		await waitFor(
			() =>
				c2.querySelector('span')!.textContent === 'idle' &&
				c2.querySelector('ul li')?.textContent === 'urgent:k0',
		);
		expect(preempted).toBe(true);
		expect(Array.from(c2.querySelectorAll('ul li')).map((li) => li.textContent)).toEqual([
			'urgent:k0',
			'urgent:k1',
		]);
	});

	it('yields in O(1) on keyed full-replace and preserves paused work across disjoint urgent updates', async () => {
		const initial = Array.from({ length: 16 }, (_, i) => ({ key: `old${i}`, label: 'init' }));
		let controls!: KeyedPrefixEdgeControls;
		const counts = new Map<string, number>();
		const timeline: string[] = [];
		let sentUrgent = false;

		const { container } = mount(KeyedPrefixEdgeApp, {
			initial,
			workMs: 2,
			expose: (c) => (controls = c),
			onRender: (key, label) => {
				if (label !== 'fresh') return;
				counts.set(key, (counts.get(key) ?? 0) + 1);
				timeline.push(`row:${key}`);
				if (!sentUrgent) {
					sentUrgent = true;
					postTask(() => {
						controls.setDisjointUrgent!('u1');
						queueMicrotask(() => {
							timeline.push(
								`urgent:${container.querySelector('#edge-disjoint')!.textContent}:first=${container.querySelector('#edge-rows li')!.textContent}`,
							);
						});
					});
				}
			},
		});

		const freshItems = Array.from({ length: 16 }, (_, i) => ({ key: `new${i}`, label: 'fresh' }));
		controls.startItems(freshItems);
		await waitFor(
			() =>
				container.querySelector('#edge-status')!.textContent === 'idle' &&
				container.querySelector('#edge-rows li')?.textContent === 'fresh:new0',
		);

		const urgentIdx = timeline.findIndex((e) => e.startsWith('urgent:'));
		const lastRowIdx = timeline.lastIndexOf('row:new15');
		expect(urgentIdx).toBeGreaterThan(0);
		expect(urgentIdx).toBeLessThan(lastRowIdx);
		expect(timeline[urgentIdx]).toBe('urgent:u1:first=init:old0');
		// Every fresh row rendered exactly once (0 wasted rows across the disjoint urgent commit).
		expect(counts.size).toBe(16);
		for (const c of counts.values()) expect(c).toBe(1);
		expect(
			Array.from(container.querySelectorAll('#edge-rows li')).map((li) => li.textContent),
		).toEqual(freshItems.map((item) => `${item.label}:${item.key}`));

		// A later-slice suspension during a full-replace must keep the old rows visible
		// until the promise resolves, and urgent preemption must roll back to the old rows.
		let resolveSusp!: (v: string) => void;
		const suspPromise = new Promise<string>((r) => (resolveSusp = r));
		let suspControls!: KeyedPrefixEdgeControls;
		const { container: suspContainer } = mount(KeyedPrefixEdgeApp, {
			initial,
			workMs: 2,
			suspendKey: 'new10',
			expose: (c) => (suspControls = c),
		});
		const oldFirstNode = suspContainer.querySelector('ul li')!;
		suspControls.startItems(freshItems, suspPromise);
		await waitFor(() => suspContainer.querySelector('span')!.textContent === 'pending');
		await new Promise<void>((r) => setTimeout(r, 40));
		expect(suspContainer.querySelectorAll('ul li').length).toBe(16);
		expect(suspContainer.querySelector('ul li')).toBe(oldFirstNode);
		expect(suspContainer.querySelector('ul li')!.textContent).toBe('init:old0');

		resolveSusp('ok');
		await waitFor(
			() =>
				suspContainer.querySelector('span')!.textContent === 'idle' &&
				suspContainer.querySelector('ul li')?.textContent === 'fresh:new0',
		);
		expect(suspContainer.querySelectorAll('ul li').length).toBe(16);
		expect(suspContainer.querySelector('ul li[data-row-key="new10"]')!.textContent).toBe(
			'fresh:new10:ok',
		);

		let preemptedFull = false;
		let pControls!: KeyedPrefixEdgeControls;
		const { container: pContainer } = mount(KeyedPrefixEdgeApp, {
			initial,
			workMs: 2,
			expose: (c) => (pControls = c),
			onRender: (key, label) => {
				if (label === 'fresh' && !preemptedFull && key === 'new3') {
					preemptedFull = true;
					postTask(() =>
						pControls.setUrgentItems!(
							Array.from({ length: 16 }, (_, i) => ({ key: `old${i}`, label: 'kept' })),
						),
					);
				}
			},
		});
		const pOldFirst = pContainer.querySelector('ul li')!;
		pControls.startItems(freshItems);
		await waitFor(
			() =>
				pContainer.querySelector('span')!.textContent === 'idle' &&
				pContainer.querySelector('ul li')?.textContent === 'kept:old0',
		);
		expect(preemptedFull).toBe(true);
		expect(pContainer.querySelectorAll('ul li').length).toBe(16);
		expect(pContainer.querySelector('ul li')).toBe(pOldFirst);
	});

	it('yields in O(1) across keyed middle survivor walk and middle inserts while preserving identity and @try routing', async () => {
		useVirtualClock();
		const initial = Array.from({ length: 18 }, (_, i) => ({ key: `k${i}`, label: 'init' }));
		let controls!: KeyedPrefixEdgeControls;
		const timeline: string[] = [];
		let armed = false;

		const { container } = mount(KeyedPrefixEdgeApp, {
			initial,
			workMs: 2,
			expose: (c) => (controls = c),
			onRender: (key, label) => {
				if (label !== 'mid') return;
				timeline.push(`row:${key}`);
				if (!armed) {
					armed = true;
					postTask(() => {
						timeline.push(`task:first=${container.querySelector('#edge-rows li')!.textContent}`);
					});
				}
			},
		});

		const beforeNodes = new Map<string, Element>();
		for (const li of container.querySelectorAll('#edge-rows li')) {
			beforeNodes.set(li.getAttribute('data-row-key')!, li);
		}

		// Reverse entire list, drop odd keys above 10, and interleave 12 brand-new keys so BOTH
		// middle survivor walk AND middle insert loop span multiple 5 ms slices.
		const nextItems: Array<{ key: string; label: string }> = [
			{ key: 'k16', label: 'mid' },
			...Array.from({ length: 6 }, (_, i) => ({ key: `insA${i}`, label: 'mid' })),
			...Array.from({ length: 10 }, (_, i) => ({ key: `k${9 - i}`, label: 'mid' })),
			...Array.from({ length: 6 }, (_, i) => ({ key: `insB${i}`, label: 'mid' })),
			{ key: 'k14', label: 'mid' },
			{ key: 'k12', label: 'mid' },
		];
		controls.startItems(nextItems);
		await waitFor(
			() =>
				container.querySelector('#edge-status')!.textContent === 'idle' &&
				container.querySelectorAll('#edge-rows li').length === nextItems.length,
		);

		const taskIdx = timeline.findIndex((e) => e.startsWith('task:'));
		const lastInsIdx = timeline.lastIndexOf('row:insB5');
		expect(taskIdx).toBeGreaterThan(0);
		expect(taskIdx).toBeLessThan(lastInsIdx);
		expect(timeline[taskIdx]).toBe('task:first=init:k0');

		const afterLis = Array.from(container.querySelectorAll('#edge-rows li'));
		expect(afterLis.map((li) => li.textContent)).toEqual(
			nextItems.map((item) => `${item.label}:${item.key}`),
		);
		for (const li of afterLis) {
			const key = li.getAttribute('data-row-key')!;
			if (beforeNodes.has(key)) {
				expect(li).toBe(beforeNodes.get(key));
			}
		}

		// Error thrown in a later slice of middle insert routes cleanly to @catch.
		let errControls!: KeyedPrefixEdgeControls;
		const { container: errContainer } = mount(KeyedPrefixEdgeApp, {
			initial,
			workMs: 2,
			throwKey: 'insB4',
			expose: (c) => (errControls = c),
		});
		errControls.startItems(nextItems);
		await waitFor(() => errContainer.querySelector('#edge-caught')?.textContent === 'boom:insB4');
		expect(errContainer.querySelector('#edge-status')!.textContent).toBe('idle');
	});

	it('yields in O(1) for unkeyed descriptor lists (reconcileUnkeyed) and supports unkeyed-to-keyed upgrades', async () => {
		const timeline: string[] = [];
		let armed = false;
		let trigger!: (nextLabel: string, nextCount: number, keyed?: boolean) => void;

		function SlowUnkeyedRow({ index, label }: { index: number; label: string }) {
			if (label !== 'init') {
				burnMs(2);
				timeline.push(`row:${index}`);
				if (!armed) {
					armed = true;
					postTask(() => {
						timeline.push(`task:first=${container.querySelector('#unkeyed-rows li')!.textContent}`);
					});
				}
			}
			return h('li', { 'data-index': String(index) }, `${label}:${index}`);
		}

		function UnkeyedSliceApp() {
			const [isPending, start] = useTransition(Symbol.for('unkeyed-tr'));
			const [state, setState] = useState(
				{ label: 'init', count: 14, keyed: false },
				Symbol.for('unkeyed-state'),
			);
			trigger = (label: string, count: number, keyed = false) =>
				start(() => setState({ label, count, keyed }));
			const rows = Array.from({ length: state.count }, (_, index) =>
				h(
					SlowUnkeyedRow,
					state.keyed
						? { key: `k:${state.count - 1 - index}`, index, label: state.label }
						: { index, label: state.label },
				),
			);
			return h(
				'section',
				null,
				h('span', { id: 'unkeyed-status' }, isPending ? 'pending' : 'idle'),
				h('ul', { id: 'unkeyed-rows' }, rows),
			);
		}

		const { container } = mount(UnkeyedSliceApp, {});
		const initialFirst = container.querySelector('#unkeyed-rows li')!;
		expect(container.querySelectorAll('#unkeyed-rows li').length).toBe(14);

		// Update + grow unkeyed list from 14 → 20 rows across multiple 5 ms slices.
		trigger('v2', 20, false);
		await waitFor(
			() =>
				container.querySelector('#unkeyed-status')!.textContent === 'idle' &&
				container.querySelectorAll('#unkeyed-rows li').length === 20,
		);

		const taskIdx = timeline.findIndex((e) => e.startsWith('task:'));
		const lastRowIdx = timeline.lastIndexOf('row:19');
		expect(taskIdx).toBeGreaterThan(0);
		expect(taskIdx).toBeLessThan(lastRowIdx);
		expect(timeline[taskIdx]).toBe('task:first=init:0');
		expect(container.querySelector('#unkeyed-rows li')).toBe(initialFirst);
		expect(container.querySelector('#unkeyed-rows li:last-child')!.textContent).toBe('v2:19');

		// Upgrade the same slot from unkeyed positional rows to explicit keyed rows seamlessly.
		trigger('keyed', 6, true);
		await waitFor(
			() =>
				container.querySelector('#unkeyed-status')!.textContent === 'idle' &&
				container.querySelectorAll('#unkeyed-rows li').length === 6 &&
				container.querySelector('#unkeyed-rows li')!.textContent === 'keyed:0',
		);
		expect(container.querySelector('#unkeyed-rows li:last-child')!.textContent).toBe('keyed:5');
	});

	it.each([false, true])('preempts intra-@for inside @catch (memoAfter=%s)', async (memoAfter) => {
		useVirtualClock();
		let controls!: IntraForControls;
		const rowCounts = new Array<number>(16).fill(0);
		let urgentSnapshot: { urgent: string | null; label: string | null } | null = null;
		let sentUrgent = false;

		const { container } = mount(IntraForTryBoundaryApp, {
			memoAfter,
			updateCount: 16,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id, label) => {
				if (label !== 'v2') return;
				rowCounts[id]++;
				if (!sentUrgent) {
					sentUrgent = true;
					postTask(() => {
						controls.setUrgent('u1');
						queueMicrotask(() => {
							urgentSnapshot = {
								urgent: container.querySelector('#intra-memo-urgent')!.textContent,
								label: container.querySelector('#try-intra-label')!.textContent,
							};
						});
					});
				}
			},
		});

		controls.startLabel('v2');
		await waitFor(
			() =>
				container.querySelector('#try-intra-status')!.textContent === 'idle' &&
				container.querySelector('#try-intra-label')!.textContent === 'v2',
		);

		expect(urgentSnapshot).toEqual({ urgent: 'u1', label: 'init' });
		expect(rowCounts.some((c) => c >= 2)).toBe(true);
		expect(container.querySelector('#intra-memo-urgent')!.textContent).toBe('u1');
	});

	it('yields before removing the truncated tail of an unkeyed list when the slice budget is exhausted', async () => {
		useVirtualClock();
		let trigger!: (label: string, count: number) => void;
		const timeline: string[] = [];
		let armed = false;

		function SlowTruncRow({ index, label }: { index: number; label: string }) {
			if (label !== 'init') {
				// Only the last survivor is slow, so the slice yields after it, before
				// the tail.
				const end = performance.now() + (index === 1 ? 8 : 0);
				while (performance.now() < end) {}
				timeline.push(`row:${index}`);
				if (!armed) {
					armed = true;
					postTask(() => {
						if (!container.isConnected) return;
						timeline.push(
							`task:len=${container.querySelectorAll('#trunc-rows li').length},status=${container.querySelector('#trunc-status')!.textContent}`,
						);
					});
				}
			}
			return h('li', null, `${label}:${index}`);
		}

		function UnkeyedTruncApp() {
			const [isPending, start] = useTransition(Symbol.for('unkeyed-trunc-tr'));
			const [state, setState] = useState(
				{ label: 'init', count: 12 },
				Symbol.for('unkeyed-trunc-state'),
			);
			trigger = (label: string, count: number) => start(() => setState({ label, count }));
			const rows = Array.from({ length: state.count }, (_, index) =>
				h(SlowTruncRow, { index, label: state.label }),
			);
			return h(
				'section',
				null,
				h('span', { id: 'trunc-status' }, isPending ? 'pending' : 'idle'),
				h('ul', { id: 'trunc-rows' }, rows),
			);
		}

		const { container } = mount(UnkeyedTruncApp, {});
		const firstLi = container.querySelector('#trunc-rows li')!;
		expect(container.querySelectorAll('#trunc-rows li').length).toBe(12);

		// Truncate from 12 → 2 rows; the 8 ms second row exhausts the 5 ms budget, so removing
		// the 10 tail rows must yield to the next task rather than finishing in Slice 1.
		trigger('short', 2);
		await waitFor(
			() =>
				container.querySelector('#trunc-status')!.textContent === 'idle' &&
				container.querySelectorAll('#trunc-rows li').length === 2,
		);

		expect(timeline).toEqual(['row:0', 'row:1', 'task:len=12,status=pending']);
		expect(container.querySelector('#trunc-rows li')).toBe(firstLi);
		expect(
			Array.from(container.querySelectorAll('#trunc-rows li'), (el) => el.textContent),
		).toEqual(['short:0', 'short:1']);
	});

	it("shows a preempted transition's Provider value in consumers rendered before the preemption", async () => {
		let controls!: PreemptedProviderControls;
		let sentUrgent = false;
		let statusAtUrgent: string | null = null;
		const rendered: string[] = [];
		const onRender = (id: number, theme: string) => {
			rendered.push(`${id}:${theme}`);
			if (!sentUrgent && theme === 'dark') {
				sentUrgent = true;
				// Posted while the first slice renders: it lands between slices and
				// preempts the paused transition after this consumer rendered 'dark'.
				postTask(() => {
					statusAtUrgent = container.querySelector('#preempted-status')!.textContent;
					controls.setUrgent(1);
				});
			}
		};
		const readers = Array.from({ length: 16 }, (_, id) =>
			h(PreemptedThemeReader, { id, onRender }),
		);
		const { container } = mount(PreemptedProviderApp, {
			readers,
			workMs: 2,
			expose: (c) => (controls = c),
		});
		const themes = () =>
			Array.from(container.querySelectorAll('#preempted-readers b'), (el) => el.textContent);
		expect(themes()).toEqual(Array(16).fill('light'));

		rendered.length = 0;
		controls.startTheme('dark');
		await waitFor(
			() =>
				container.querySelector('#preempted-status')!.textContent === 'idle' &&
				container.querySelector('#preempted-urgent')!.textContent === '1',
		);
		for (let i = 0; i < 5; i++) await nextTask();

		// The urgent update landed while the transition was paused, after it had
		// rendered a consumer with the new value.
		expect(statusAtUrgent).toBe('pending');
		expect(rendered).toContain('0:dark');
		expect(themes()).toEqual(Array(16).fill('dark'));
	});

	// A memo owner rendered by the paused attempt keeps its bailout through the
	// preemption, so its context reads must still cover the rows it never reached.
	it.each([
		['an urgent Provider change reaches a row the attempt never rendered', 'urgent'],
		['an urgent update that changes no context leaves rendered readers bailed', 'note'],
	] as const)('preempted memo owner: %s', async (_name, urgentKind) => {
		let controls!: PreemptedMemoOwnerControls;
		let transitioning = false;
		let preempted = false;
		let duringUrgent = false;
		let readerRendersDuringUrgent = 0;
		let atUrgent: { status: string | null; urgent: string | null; rendered: number } | null = null;
		const rowsRendered = new Set<number>();
		const { container } = mount(PreemptedMemoOwnerApp, {
			count: 12,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id) => {
				if (!transitioning) return;
				rowsRendered.add(id);
				if (preempted) return;
				preempted = true;
				postTask(() => {
					duringUrgent = true;
					if (urgentKind === 'urgent') controls.setUrgent('u1');
					else controls.setNote('n1');
					// Queued behind the urgent flush, before the restarted transition's task.
					queueMicrotask(() => {
						duringUrgent = false;
						atUrgent = {
							status: container.querySelector('#preempted-memo-status')!.textContent,
							urgent: container.querySelector('.urgent-reader')!.textContent,
							rendered: rowsRendered.size,
						};
					});
				});
			},
			onReaderRender: () => {
				if (duringUrgent) readerRendersDuringUrgent++;
			},
		});
		const marks = () =>
			Array.from(container.querySelectorAll('#preempted-memo-rows b'), (b) =>
				b.getAttribute('data-mark'),
			);

		transitioning = true;
		controls.select(3);
		await waitFor(
			() =>
				container.querySelector('#preempted-memo-status')!.textContent === 'idle' &&
				marks().every((mark) => mark === '3'),
		);

		expect(atUrgent).toEqual({
			status: 'pending',
			urgent: urgentKind === 'urgent' ? 'u1' : 'u0',
			rendered: expect.any(Number),
		});
		// The urgent update landed while the attempt had rendered only some rows.
		expect(atUrgent!.rendered).toBeLessThan(12);
		// The memo owner and the readers the attempt rendered still bail: the
		// urgent update changed nothing they read.
		expect(readerRendersDuringUrgent).toBe(0);
	});

	// The attempt renders row 0 without its context read; the rollback keeps the
	// row bail-valid over its committed output, which did read the context.
	it.each([
		['keeps the transition', false],
		['reverts the transition', true],
	] as const)(
		'an urgent Provider change reaches a reader whose preempted render skipped the read, when the urgent update %s',
		async (_name, deselect) => {
			let controls!: PreemptedCondControls;
			let transitioning = false;
			let preempted = false;
			let atUrgent: { status: string | null; values: Array<string | null> } | null = null;
			const { container } = mount(PreemptedCondApp, {
				count: 12,
				workMs: 2,
				expose: (c) => (controls = c),
				onRender: (id, value) => {
					if (!transitioning || preempted || id !== 0 || value !== 'none') return;
					preempted = true;
					postTask(() => {
						controls.darken(deselect);
						// Queued behind the urgent flush, before the restarted transition's task.
						queueMicrotask(() => {
							atUrgent = {
								status: container.querySelector('#preempted-cond-status')!.textContent,
								values: values(),
							};
						});
					});
				},
			});
			const values = () =>
				Array.from(container.querySelectorAll('#preempted-cond-rows b'), (b) => b.textContent);
			expect(values()).toEqual(Array(12).fill('light'));

			transitioning = true;
			controls.select(0);
			await waitFor(
				() =>
					container.querySelector('#preempted-cond-status')!.textContent === 'idle' &&
					atUrgent !== null,
			);
			for (let i = 0; i < 5; i++) await nextTask();

			expect(atUrgent).toEqual({ status: 'pending', values: Array(12).fill('dark') });
			expect(values()).toEqual(
				deselect ? Array(12).fill('dark') : ['none', ...Array(11).fill('dark')],
			);
		},
	);
});
