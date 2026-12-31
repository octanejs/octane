import { expect, it } from 'vitest';
import { createRoot, startTransition, Suspense, use, useState } from 'octane';
import { act, collectGarbage } from './_helpers';
import { deferred } from './_fixtures/signals-async-controls.js';

type Props = { pending?: Promise<void>; item: { text: string } };

function Detail({ pending, item }: Props) @{
	if (pending) use(pending);
	<output>{item.text as string}</output>
}

function Row({ pending, item }: Props) @{
	<Suspense fallback={<em>Loading</em>}>
		<Detail pending={pending} item={item} />
	</Suspense>
}

it('releases removed boundaries while another reader waits for the same promise', async () => {
	const request = deferred<void>();
	async function renderRow(text: string) {
		const container = document.createElement('div');
		const root = createRoot(container);
		const item = { text };
		await act(() => startTransition(() => root.render(Row, { pending: request.promise, item })));
		expect(container.textContent).toBe('Loading');
		return { root, container, item };
	}
	async function removeReaders() {
		const detached = await renderRow('discarded');
		await act(() => detached.root.unmount());
		const cleared = await renderRow('gone');
		await act(() => cleared.root.render(null));
		return {
			detached: new WeakRef(detached.container),
			item: new WeakRef(cleared.item),
			root: cleared.root,
			container: cleared.container,
		};
	}
	const live = await renderRow('ready');
	const removed = await removeReaders();
	try {
		await collectGarbage();
		const retained = [removed.detached.deref() !== undefined, removed.item.deref() !== undefined];
		expect(live.container.textContent).toBe('Loading');
		await act(() => request.resolve());
		expect(live.container.textContent).toBe('ready');
		expect(removed.container.textContent).toBe('');
		expect(retained).toEqual([false, false]);
	} finally {
		request.resolve();
		await act(() => removed.root.unmount());
		await act(() => live.root.unmount());
	}
});

function Gate({ wait }: { wait?: Promise<void> }) @{
	if (wait) use(wait);
	<i>gate</i>
}

function GatedRow({ gate, pending, item }: Props & { gate?: Promise<void> }) @{
	<>
		<Row pending={pending} item={item} />
		<Gate wait={gate} />
	</>
}

it('releases the first listener even when its render rolled back', async () => {
	const request = deferred<void>();
	async function rollBackAndRemove() {
		const gate = deferred<void>();
		const container = document.createElement('div');
		const root = createRoot(container);
		await act(() => root.render(GatedRow, { item: { text: 'A' } }));
		expect(container.textContent).toBe('Agate');
		await act(() =>
			root.render(GatedRow, { item: { text: 'B' }, pending: request.promise, gate: gate.promise }),
		);
		expect(container.textContent).toBe('Agate');
		await act(() => root.render(GatedRow, { item: { text: 'C' } }));
		await act(() => gate.resolve());
		expect(container.textContent).toBe('Cgate');
		await act(() => root.unmount());
		return new WeakRef(container);
	}
	const ref = await rollBackAndRemove();
	await collectGarbage();
	const retained = ref.deref() !== undefined;
	await act(() => request.resolve());
	expect(retained).toBe(false);
});

it('releases a root that was unmounted before its first data arrived', async () => {
	const request = deferred<void>();
	async function waitAndRemove() {
		const container = document.createElement('div');
		const root = createRoot(container);
		await act(() => startTransition(() => root.render(Gate, { wait: request.promise })));
		await act(() => root.unmount());
		return new WeakRef(container);
	}
	const container = await waitAndRemove();
	await collectGarbage();
	const retained = container.deref() !== undefined;
	await act(() => request.resolve());
	expect(retained).toBe(false);
});

it('releases a root that was unmounted while an update of it waited', async () => {
	const request = deferred<void>();
	async function waitAndRemove() {
		const container = document.createElement('div');
		const root = createRoot(container);
		let setPending: (pending: Promise<void>) => void;
		function Page() @{
			const [pending, set] = useState<Promise<void> | undefined>(undefined);
			setPending = set;
			if (pending) use(pending);
			<output>page</output>
		}
		await act(() => root.render(Page));
		const page = new WeakRef(container.firstElementChild!);
		await act(() => setPending(request.promise));
		await act(() => root.unmount());
		return page;
	}
	const page = await waitAndRemove();
	await collectGarbage();
	const retained = page.deref() !== undefined;
	await act(() => request.resolve());
	expect(retained).toBe(false);
});
