import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createRoot, startTransition, type Root } from '../src/index.js';
import {
	FreshHiddenActivityApp,
	HiddenYieldThenErrorBoundaryApp,
	InsideHiddenActivityApp,
	NestedYieldThenOuterSuspendApp,
	RevealActivityApp,
	SameRootHiddenThenYieldApp,
	SiblingHiddenActivitiesApp,
	SimpleVisibleRootApp,
	YieldThenSuspendHiddenActivityApp,
	type HiddenActivityMountControls,
	type HiddenYieldThenErrorControls,
	type InsideHiddenActivityControls,
	type NestedYieldOuterSuspendControls,
	type RevealActivityControls,
	type SameRootHiddenAndYieldControls,
	type SiblingHiddenActivitiesControls,
	type YieldThenSuspendControls,
} from './_fixtures/interruptible-activity.tsrx';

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

// Slice yield points come from performance.now(): a stall between the slice's
// start and the first row (GC, JIT, a descheduled process) moves the yield
// before any row renders. Tests that assert where a slice yields run on this
// clock, which advances 0.01 ms per read, so yield points depend only on work.
function useVirtualClock(): void {
	let now = 0;
	vi.spyOn(performance, 'now').mockImplementation(() => (now += 0.01));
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

describe('interruptible <Activity> transitions', () => {
	it('time-slices mounting a fresh hidden <Activity> and hides every direct child across slices', async () => {
		let controls!: HiddenActivityMountControls;
		const timeline: string[] = [];
		let armed = false;

		const { container } = mount(FreshHiddenActivityApp, {
			count: 20,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id, label) => {
				if (label !== 'prerender') return;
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

		controls.startMountHidden('prerender');
		await waitFor(
			() =>
				container.querySelectorAll('li').length === 20 &&
				container.querySelector('#status')!.textContent === 'idle',
		);

		const taskIndex = timeline.findIndex((e) => e.startsWith('task:'));
		const lastRowIndex = timeline.lastIndexOf('row:19');
		expect(taskIndex).toBeGreaterThan(0);
		expect(taskIndex).toBeLessThan(lastRowIndex);
		expect(timeline[taskIndex]).toBe('task:rows=0');

		// Every direct <li> produced across Slice 1, Slice 2, ... must be hidden.
		const rows = Array.from(container.querySelectorAll('li'));
		expect(rows.length).toBe(20);
		for (const row of rows) {
			expect(row.style.display).toBe('none');
		}

		// Revealing restores every row's display.
		controls.setMode('visible');
		await Promise.resolve();
		for (const row of rows) {
			expect(row.style.display).toBe('');
		}
	});

	it('time-slices a transition triggered inside a hidden <Activity>, preempts on urgent visible input, and hides all new rows', async () => {
		let controls!: InsideHiddenActivityControls;
		const timeline: string[] = [];
		let armed = false;
		let urgentCommittedMidSlice = false;
		const layouts: number[] = [];
		const refs: Array<[number, boolean]> = [];

		const { container } = mount(InsideHiddenActivityApp, {
			count: 20,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id, label) => {
				if (label !== 'bg') return;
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
			onRowLayout: (id) => layouts.push(id),
			onRowRef: (id, attached) => refs.push([id, attached]),
		});

		await Promise.resolve();
		expect(layouts).toEqual([]);
		expect(refs).toEqual([]);

		controls.startHiddenUpdate('bg');
		await waitFor(() => container.querySelectorAll('li').length === 20);

		const taskIndex = timeline.findIndex((e) => e.startsWith('task:'));
		const lastRowIndex = timeline.lastIndexOf('row:19');
		expect(taskIndex).toBeGreaterThan(0);
		expect(taskIndex).toBeLessThan(lastRowIndex);
		expect(timeline[taskIndex]).toBe('task:rows=1');
		expect(urgentCommittedMidSlice).toBe(true);
		expect(container.querySelector('#urgent')!.textContent).toBe('u1');

		// Still hidden: no layout effects, no refs, every row display:none.
		expect(layouts).toEqual([]);
		expect(refs).toEqual([]);
		for (const row of Array.from(container.querySelectorAll('li'))) {
			expect(row.style.display).toBe('none');
		}
	});

	it('isolates hidden <Activity> insertion effects on later-slice suspension without dropping outer sibling insertion effects', async () => {
		let controls!: HiddenActivityMountControls;
		let resolveData!: (value: string) => void;
		const deferred = new Promise<string>((r) => (resolveData = r));
		const hiddenInsertions: string[] = [];
		const leadInsertions: string[] = [];
		const outerInsertions: string[] = [];
		const timeline: string[] = [];
		let armed = false;

		const { container } = mount(FreshHiddenActivityApp, {
			count: 20,
			workMs: 2,
			suspendAt: 12,
			expose: (c) => (controls = c),
			onRowRender: (id, label) => {
				if (label !== 'susp') return;
				timeline.push(`row:${id}`);
				if (!armed) {
					armed = true;
					postTask(() => {
						if (!container.isConnected) return;
						timeline.push(`task:rows=${container.querySelectorAll('li').length}`);
					});
				}
			},
			onRowInsertion: (id, label) => hiddenInsertions.push(`${label}:${id}`),
			onLeadInsertion: (label) => leadInsertions.push(label),
			onOuterInsertion: (label) => outerInsertions.push(label),
		});

		await Promise.resolve();
		expect(outerInsertions).toEqual(['init']);

		controls.startMountHidden('susp', deferred);
		await waitFor(
			() =>
				container.querySelector('#label')!.textContent === 'susp' &&
				container.querySelector('#status')!.textContent === 'idle',
		);

		const taskIndex = timeline.findIndex((e) => e.startsWith('task:'));
		const row11Index = timeline.indexOf('row:11');
		expect(taskIndex).toBeGreaterThan(0);
		expect(taskIndex).toBeLessThan(row11Index);

		// Outer sibling committed + its insertion effect fired; hidden Activity caught
		// the suspension, withheld both surviving lead and row insertion effects, and
		// hid the surviving #hidden-lead direct child.
		expect(container.querySelector('#after')!.textContent).toBe('after:susp');
		expect(outerInsertions).toEqual(['init', 'susp']);
		expect(leadInsertions).toEqual([]);
		expect(hiddenInsertions).toEqual([]);
		const leadEl = container.querySelector('#hidden-lead') as HTMLElement | null;
		expect(leadEl).not.toBeNull();
		expect(leadEl!.style.display).toBe('none');

		// Resolving replays withheld lead insertion effect, mounts all 20 rows, and
		// keeps every direct child hidden.
		await act(async () => {
			resolveData('ok');
		});
		const allRows = Array.from(container.querySelectorAll('li[data-id]')) as HTMLElement[];
		expect(allRows.length).toBe(20);
		expect(allRows[12]!.textContent).toBe('susp:12:ok');
		expect((container.querySelector('#hidden-lead') as HTMLElement).style.display).toBe('none');
		for (const row of allRows) {
			expect(row.style.display).toBe('none');
		}
		expect(leadInsertions).toEqual(['susp']);
		expect(hiddenInsertions.length).toBe(20);
		expect(hiddenInsertions).toContain('susp:0');
		expect(hiddenInsertions).toContain('susp:19');
	});

	it('time-slices revealing a hidden <Activity>, preempts cleanly on urgent input, and reconnects all refs and layout effects on commit', async () => {
		let controls!: RevealActivityControls;
		const timeline: string[] = [];
		const layouts: number[] = [];
		const attachedRefs = new Set<number>();
		const passiveLog: string[] = [];
		let armed = false;
		let revealing = false;
		let urgentCommittedWhileStillHidden = false;

		const { container } = mount(RevealActivityApp, {
			count: 20,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id) => {
				if (!revealing) return;
				timeline.push(`row:${id}`);
				if (!armed) {
					armed = true;
					postTask(() => {
						if (!container.isConnected) return;
						const firstRow = container.querySelector('li') as HTMLElement | null;
						timeline.push(`task:display=${firstRow?.style.display ?? 'none-el'}`);
						controls.setUrgent('u1');
						queueMicrotask(() => {
							if (!container.isConnected) return;
							const rowNow = container.querySelector('li') as HTMLElement | null;
							if (
								container.querySelector('#urgent')!.textContent === 'u1' &&
								rowNow?.style.display === 'none'
							) {
								urgentCommittedWhileStillHidden = true;
							}
						});
					});
				}
			},
			onRowLayout: (id) => layouts.push(id),
			onRowRef: (id, attached) => {
				if (attached) attachedRefs.add(id);
				else attachedRefs.delete(id);
			},
			onPassive: (entry) => passiveLog.push(entry),
		});

		await Promise.resolve();
		expect(layouts).toEqual([]);
		expect(attachedRefs.size).toBe(0);
		for (const row of Array.from(container.querySelectorAll('li'))) {
			expect(row.style.display).toBe('none');
		}

		timeline.length = 0;
		armed = false;
		revealing = true;
		controls.startReveal();
		await waitFor(
			() =>
				container.querySelector('#mode')!.textContent === 'visible' &&
				container.querySelector('#status')!.textContent === 'idle',
		);

		const taskIndex = timeline.findIndex((e) => e.startsWith('task:'));
		const lastRowIndex = timeline.lastIndexOf('row:19');
		expect(taskIndex).toBeGreaterThan(0);
		expect(taskIndex).toBeLessThan(lastRowIndex);
		expect(timeline[taskIndex]).toBe('task:display=none');
		expect(urgentCommittedWhileStillHidden).toBe(true);
		expect(container.querySelector('#urgent')!.textContent).toBe('u1');

		// All 20 rows are visible, all 20 layout effects ran, and all 20 refs attached!
		for (const row of Array.from(container.querySelectorAll('li'))) {
			expect(row.style.display).toBe('');
		}
		expect(layouts.length).toBe(20);
		expect(attachedRefs.size).toBe(20);
	});

	it('time-slices updating an already-hidden <Activity> from outside and hides all newly added direct rows', async () => {
		let controls!: HiddenActivityMountControls;
		const timeline: string[] = [];
		let armed = false;

		const { container } = mount(FreshHiddenActivityApp, {
			count: 20,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id, label) => {
				if (label !== 'v2') return;
				timeline.push(`row:${id}`);
				if (!armed) {
					armed = true;
					postTask(() => {
						if (!container.isConnected) return;
						timeline.push(`task:label=${container.querySelector('#label')!.textContent}`);
					});
				}
			},
		});

		// Mount hidden with 'v1' first.
		controls.startMountHidden('v1');
		await waitFor(
			() =>
				container.querySelector('#label')!.textContent === 'v1' &&
				container.querySelector('#status')!.textContent === 'idle',
		);

		// Update hidden → hidden with 'v2' in a transition.
		controls.startMountHidden('v2');
		await waitFor(
			() =>
				container.querySelector('#label')!.textContent === 'v2' &&
				container.querySelector('#status')!.textContent === 'idle',
		);

		const taskIndex = timeline.findIndex((e) => e.startsWith('task:'));
		const lastRowIndex = timeline.lastIndexOf('row:19');
		expect(taskIndex).toBeGreaterThan(0);
		expect(taskIndex).toBeLessThan(lastRowIndex);
		expect(timeline[taskIndex]).toBe('task:label=v1');
		for (const row of Array.from(container.querySelectorAll('li'))) {
			expect(row.textContent?.startsWith('v2:')).toBe(true);
			expect(row.style.display).toBe('none');
		}
	});

	it('time-slices hiding a visible <Activity>, preempts cleanly while still visible, then disconnects effects and hides all rows', async () => {
		let controls!: RevealActivityControls;
		const timeline: string[] = [];
		const attachedRefs = new Set<number>();
		let hiding = false;
		let armed = false;
		let urgentCommittedWhileVisible = false;

		const { container } = mount(RevealActivityApp, {
			count: 20,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id) => {
				if (!hiding) return;
				timeline.push(`row:${id}`);
				if (!armed) {
					armed = true;
					postTask(() => {
						if (!container.isConnected) return;
						const firstRow = container.querySelector('li') as HTMLElement | null;
						timeline.push(`task:display=${firstRow?.style.display ?? 'none-el'}`);
						controls.setUrgent('u1');
						queueMicrotask(() => {
							if (!container.isConnected) return;
							const rowNow = container.querySelector('li') as HTMLElement | null;
							if (
								container.querySelector('#urgent')!.textContent === 'u1' &&
								rowNow?.style.display === ''
							) {
								urgentCommittedWhileVisible = true;
							}
						});
					});
				}
			},
			onRowRef: (id, attached) => {
				if (attached) attachedRefs.add(id);
				else attachedRefs.delete(id);
			},
		});

		await act(async () => {
			controls.startReveal();
		});
		expect(attachedRefs.size).toBe(20);
		for (const row of Array.from(container.querySelectorAll('li'))) {
			expect(row.style.display).toBe('');
		}

		hiding = true;
		controls.startHide();
		await waitFor(
			() =>
				container.querySelector('#mode')!.textContent === 'hidden' &&
				container.querySelector('#status')!.textContent === 'idle',
		);

		const taskIndex = timeline.findIndex((e) => e.startsWith('task:'));
		const lastRowIndex = timeline.lastIndexOf('row:19');
		expect(taskIndex).toBeGreaterThan(0);
		expect(taskIndex).toBeLessThan(lastRowIndex);
		expect(timeline[taskIndex]).toBe('task:display=');
		expect(urgentCommittedWhileVisible).toBe(true);
		expect(attachedRefs.size).toBe(0);
		for (const row of Array.from(container.querySelectorAll('li'))) {
			expect(row.style.display).toBe('none');
		}
	});

	it('isolates two sibling time-sliced hidden <Activity> boundaries when the second suspends in a later slice', async () => {
		let controls!: SiblingHiddenActivitiesControls;
		let resolveB!: (value: string) => void;
		const promiseB = new Promise<string>((r) => (resolveB = r));
		const insertions: string[] = [];
		const timeline: string[] = [];
		let armed = false;

		const { container } = mount(SiblingHiddenActivitiesApp, {
			count: 16,
			workMs: 2,
			suspendAtB: 10,
			expose: (c) => (controls = c),
			onRowRender: (branch, id) => {
				timeline.push(`${branch}:${id}`);
				if (!armed) {
					armed = true;
					postTask(() => {
						if (!container.isConnected) return;
						timeline.push('task');
					});
				}
			},
			onInsertion: (entry) => insertions.push(entry),
		});

		controls.startMountBoth('v1', promiseB);
		await waitFor(
			() =>
				container.querySelector('#label')!.textContent === 'v1' &&
				container.querySelector('#status')!.textContent === 'idle',
		);

		const taskIndex = timeline.indexOf('task');
		expect(taskIndex).toBeGreaterThan(0);
		expect(taskIndex).toBeLessThan(timeline.indexOf('B:9'));

		// Sibling A completed: all 16 rows mounted, hidden, and their insertion effects ran.
		const rowsA = Array.from(container.querySelectorAll('#host-a li')) as HTMLElement[];
		expect(rowsA.length).toBe(16);
		for (const row of rowsA) expect(row.style.display).toBe('none');
		expect(insertions.filter((e) => e.startsWith('A:v1:')).length).toBe(16);

		// Sibling B suspended in a later slice: its surviving lead element is hidden and
		// none of B's insertion effects leaked into commit.
		const leadB = container.querySelector('#host-b #hidden-lead') as HTMLElement | null;
		expect(leadB).not.toBeNull();
		expect(leadB!.style.display).toBe('none');
		expect(insertions.filter((e) => e.startsWith('B')).length).toBe(0);

		// Resolving B replays B's withheld lead insertion effect and mounts + hides all 16 B rows.
		await act(async () => {
			resolveB('done');
		});
		const rowsB = Array.from(container.querySelectorAll('#host-b li[data-id]')) as HTMLElement[];
		expect(rowsB.length).toBe(16);
		expect(rowsB[10]!.textContent).toBe('B:v1:10:done');
		for (const row of rowsB) expect(row.style.display).toBe('none');
		expect(insertions).toContain('B-lead:v1');
		expect(insertions.filter((e) => e.startsWith('B:v1:')).length).toBe(16);
	});

	it('drops yielded child slice work when a later sibling inside the same hidden <Activity> suspends in the same slice', async () => {
		let controls!: YieldThenSuspendControls;
		let resolveTail!: (value: string) => void;
		const promise = new Promise<string>((r) => (resolveTail = r));
		const rendered: number[] = [];
		const insertions: string[] = [];

		const { container } = mount(YieldThenSuspendHiddenActivityApp, {
			count: 20,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id) => rendered.push(id),
			onRowInsertion: (id, label) => insertions.push(`${label}:${id}`),
		});

		controls.startMount('ys', promise);
		await waitFor(
			() =>
				container.querySelector('#label')!.textContent === 'ys' &&
				container.querySelector('#status')!.textContent === 'idle',
		);

		// Slice 1 rendered a partial prefix before @for yielded and the sibling tail
		// suspended synchronously in that same slice. Wait several tasks and prove the
		// discarded @for continuation NEVER resumes while suspended.
		const countAtSuspend = rendered.length;
		expect(countAtSuspend).toBeGreaterThan(0);
		expect(countAtSuspend).toBeLessThan(20);
		expect(container.querySelector('#after')!.textContent).toBe('after:ys');
		expect(insertions).toEqual([]);

		for (let i = 0; i < 6; i++) await nextTask();
		expect(rendered.length).toBe(countAtSuspend);
		expect(insertions).toEqual([]);

		// Resolving the tail promise retries cleanly, mounts all 20 rows + tail,
		// hides every direct child, and fires all 20 hidden insertion effects.
		await act(async () => {
			resolveTail('ready');
		});
		const rows = Array.from(
			container.querySelectorAll('#yield-suspend-host li[data-id]'),
		) as HTMLElement[];
		expect(rows.length).toBe(20);
		for (const row of rows) expect(row.style.display).toBe('none');
		const tail = container.querySelector('#tail') as HTMLElement;
		expect(tail.textContent).toBe('ready');
		expect(tail.style.display).toBe('none');
		expect(insertions.length).toBe(20);
	});

	it('preserves rehide when a fast hidden <Activity> update completes before a later sibling on the same root yields', async () => {
		let controls!: SameRootHiddenAndYieldControls;

		const { container } = mount(SameRootHiddenThenYieldApp, {
			count: 20,
			workMs: 2,
			expose: (c) => (controls = c),
		});

		expect((container.querySelector('#fast-hidden-base') as HTMLElement).style.display).toBe(
			'none',
		);

		controls.startBoth('h1');
		await waitFor(() => container.querySelectorAll('#visible-slow-list li').length === 20);

		const added = container.querySelector('#fast-hidden-added') as HTMLElement | null;
		const base = container.querySelector('#fast-hidden-base') as HTMLElement;
		expect(added).not.toBeNull();
		expect(added!.textContent).toBe('h1');
		expect(added!.style.display).toBe('none');
		expect(base.textContent).toBe('h1');
		expect(base.style.display).toBe('none');
	});

	it('does not prematurely rehide a yielded hidden <Activity> when another root commits in the same drain', async () => {
		let setOtherRoot!: (label: string) => void;
		let hiddenControls!: InsideHiddenActivityControls;
		const timeline: string[] = [];
		let otherRootCommittedMidSlice = false;
		let armed = false;

		const { container: otherContainer } = mount(SimpleVisibleRootApp, {
			expose: (fn) => (setOtherRoot = fn),
		});
		const { container: hiddenContainer } = mount(InsideHiddenActivityApp, {
			count: 20,
			workMs: 2,
			expose: (c) => (hiddenControls = c),
			onRowRender: (id, label) => {
				if (label !== 'cross') return;
				timeline.push(`row:${id}`);
				if (!armed) {
					armed = true;
					postTask(() => {
						if (!otherContainer.isConnected || !hiddenContainer.isConnected) return;
						timeline.push(`task:rows=${hiddenContainer.querySelectorAll('li').length}`);
						if (
							otherContainer.querySelector('#other-root')!.textContent === 'r1' &&
							hiddenContainer.querySelectorAll('li').length === 1
						) {
							otherRootCommittedMidSlice = true;
						}
					});
				}
			},
		});

		// Queue both roots in one transition: Root 1 commits in Slice 1 while Root 2's
		// hidden <Activity> transition yields and commits in a later slice.
		startTransition(() => {
			setOtherRoot('r1');
			hiddenControls.startHiddenUpdate('cross');
		});

		await waitFor(() => hiddenContainer.querySelectorAll('li').length === 20);

		expect(otherRootCommittedMidSlice).toBe(true);
		const rows = Array.from(hiddenContainer.querySelectorAll('li')) as HTMLElement[];
		expect(rows.length).toBe(20);
		for (const row of rows) {
			expect(row.style.display).toBe('none');
		}
	});

	it('preserves nested hidden <Activity> insertion effects for replay when an outer hidden <Activity> suspends after truncation', async () => {
		useVirtualClock();
		let controls!: NestedYieldOuterSuspendControls;
		let resolveTail!: (value: string) => void;
		const promise = new Promise<string>((r) => (resolveTail = r));
		const rendered: number[] = [];
		const leadInsertions: string[] = [];
		const rowInsertions: string[] = [];

		const { container } = mount(NestedYieldThenOuterSuspendApp, {
			count: 20,
			workMs: 2,
			expose: (c) => (controls = c),
			onRowRender: (id) => rendered.push(id),
			onLeadInsertion: (label) => leadInsertions.push(label),
			onRowInsertion: (id, label) => rowInsertions.push(`${label}:${id}`),
		});

		controls.startMount('nested', promise);
		await waitFor(
			() =>
				container.querySelector('#label')!.textContent === 'nested' &&
				container.querySelector('#status')!.textContent === 'idle',
		);

		const countAtSuspend = rendered.length;
		expect(countAtSuspend).toBeGreaterThan(0);
		expect(countAtSuspend).toBeLessThan(20);
		expect(container.querySelector('#after')!.textContent).toBe('after:nested');
		expect(leadInsertions).toEqual([]);
		expect(rowInsertions).toEqual([]);

		// Confirm nested yielded work was dropped and does not resume while outer is suspended.
		for (let i = 0; i < 6; i++) await nextTask();
		expect(rendered.length).toBe(countAtSuspend);
		expect(leadInsertions).toEqual([]);
		expect(rowInsertions).toEqual([]);

		// Resolving the outer tail replays the nested lead insertion effect, completes all 20
		// rows, and keeps every direct element hidden.
		await act(async () => {
			resolveTail('done');
		});
		const rows = Array.from(
			container.querySelectorAll('#outer-nested-host li[data-id]'),
		) as HTMLElement[];
		expect(rows.length).toBe(20);
		for (const row of rows) expect(row.style.display).toBe('none');
		const lead = container.querySelector('#hidden-lead') as HTMLElement;
		expect(lead.style.display).toBe('none');
		const tail = container.querySelector('#outer-tail') as HTMLElement;
		expect(tail.textContent).toBe('done');
		expect(tail.style.display).toBe('none');
		expect(leadInsertions).toEqual(['nested']);
		expect(rowInsertions.length).toBe(20);
	});

	it('does not leak withheld hidden <Activity> insertion effects when an enclosing @try/@catch truncates a yielded slice', async () => {
		let controls!: HiddenYieldThenErrorControls;
		const leadInsertions: string[] = [];
		const rowInsertions: string[] = [];

		const { container } = mount(HiddenYieldThenErrorBoundaryApp, {
			count: 20,
			workMs: 2,
			expose: (c) => (controls = c),
			onLeadInsertion: (label) => leadInsertions.push(label),
			onRowInsertion: (id, label) => rowInsertions.push(`${label}:${id}`),
		});

		expect(container.querySelector('#ok')!.textContent).toBe('ok');

		controls.startCrash();
		await waitFor(
			() =>
				container.querySelector('#caught')?.textContent === 'sibling-boom' &&
				container.querySelector('#status')!.textContent === 'idle',
		);

		expect(leadInsertions).toEqual([]);
		expect(rowInsertions).toEqual([]);
	});
});
