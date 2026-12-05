import { afterEach, describe, expect, it } from 'vitest';
import { act, createRoot, type Root } from '../src/index.js';
import {
	FreshHiddenActivityApp,
	InsideHiddenActivityApp,
	RevealActivityApp,
	SiblingHiddenActivitiesApp,
	type HiddenActivityMountControls,
	type InsideHiddenActivityControls,
	type RevealActivityControls,
	type SiblingHiddenActivitiesControls,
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
});
