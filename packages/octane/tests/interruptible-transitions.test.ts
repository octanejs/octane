import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createRoot, flushSync, type Root } from '../src/index.js';
import {
	ComponentTreeApp,
	DeferredListApp,
	GuardedSlicedListApp,
	SlicedTransitionApp,
	UrgentPeerApp,
	type SlicedListControls,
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
});
