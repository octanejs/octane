import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NestedYieldOuterSuspendControls } from './_fixtures/interruptible-activity.tsrx';

// A hidden <Activity> withholds its subtree's insertion effects while that
// subtree is suspended, and runs them once it resolves. The first effect hook a
// runtime sees installs that runtime's commit work, so each case loads a fresh
// runtime in which the hidden subtree holds its first effect hook. The control
// installs the commit work first, which an earlier render in a real app does.
const RealMessageChannel = globalThis.MessageChannel;

function nextTask(): Promise<void> {
	return new Promise((resolve) => {
		const channel = new RealMessageChannel();
		channel.port1.onmessage = () => {
			channel.port1.close();
			channel.port2.close();
			resolve();
		};
		channel.port2.postMessage(undefined);
	});
}

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	vi.restoreAllMocks();
});

async function freshRuntime(warm: boolean) {
	vi.resetModules();
	const runtime = await import('../src/index.js');
	if (warm) (await import('../src/runtime/drivers.js')).installCommitWork();
	const container = document.createElement('div');
	document.body.append(container);
	const root = runtime.createRoot(container);
	cleanups.push(() => {
		root.unmount();
		container.remove();
	});
	return { runtime, container, root };
}

async function slicedTransitionCase(warm: boolean) {
	const { runtime, container, root } = await freshRuntime(warm);
	const { NestedYieldThenOuterSuspendApp } =
		await import('./_fixtures/interruptible-activity.tsrx');
	// Slice yield points depend only on the work done, not on wall time.
	let now = 0;
	vi.spyOn(performance, 'now').mockImplementation(() => (now += 0.01));

	let controls!: NestedYieldOuterSuspendControls;
	let resolveTail!: (value: string) => void;
	const promise = new Promise<string>((resolve) => (resolveTail = resolve));
	const rendered: number[] = [];
	const leadInsertions: string[] = [];
	const rowInsertions: string[] = [];
	root.render(NestedYieldThenOuterSuspendApp, {
		count: 20,
		workMs: 2,
		expose: (c) => (controls = c),
		onRowRender: (id) => rendered.push(id),
		onLeadInsertion: (label) => leadInsertions.push(label),
		onRowInsertion: (id, label) => rowInsertions.push(`${label}:${id}`),
	});

	controls.startMount('nested', promise);
	for (let i = 0; i < 80; i++) {
		if (
			container.querySelector('#label')!.textContent === 'nested' &&
			container.querySelector('#status')!.textContent === 'idle'
		)
			break;
		await nextTask();
	}
	// The nested Activity yielded part-way through its rows, then the outer one suspended.
	expect(container.querySelector('#label')!.textContent).toBe('nested');
	expect(rendered.length).toBeGreaterThan(0);
	expect(rendered.length).toBeLessThan(20);
	expect(leadInsertions).toEqual([]);
	expect(rowInsertions).toEqual([]);

	await runtime.act(async () => {
		resolveTail('done');
	});
	expect(container.querySelector('#outer-tail')!.textContent).toBe('done');
	expect(leadInsertions).toEqual(['nested']);
	expect(rowInsertions.length).toBe(20);
}

describe('hidden <Activity> insertion effects in a fresh runtime', () => {
	it('withholds them when a sliced transition suspends the hidden subtree that holds the first effect hook', async () => {
		await slicedTransitionCase(false);
	});

	it('withholds them when the runtime already has commit work', async () => {
		await slicedTransitionCase(true);
	});
});
