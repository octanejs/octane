// Behavioral ports from react/react#38698:
// https://github.com/react/react/blob/e1dc39a000fdca480a56ed38ea9fbb25c1729037/packages/react-dom/src/__tests__/ReactDOMClientCache-test.js#L521-L575
import { expect, it, onTestFinished } from 'vitest';
import { cache, createRoot, startTransition, use } from 'octane';
import {
	createObjectContainer,
	createObjectDriver,
	createUniversalRoot,
	startTransition as startUniversalTransition,
	use as useUniversal,
	type UniversalComponent,
} from 'octane/universal';
import { act, collectGarbage } from './_helpers';
import { deferred } from './_fixtures/signals-async-controls.js';
import {
	Boundary,
	Pair,
	Value,
	cache as objectCache,
	cacheSignal,
	type Props,
} from './_fixtures/universal-cache.object.tsrx';

function Text({ read, gate }: Props) {
	const value = read();
	if (gate) use(gate);
	return value;
}

function objectView(schedule = queueMicrotask) {
	const container = createObjectContainer();
	const root = createUniversalRoot(container, createObjectDriver(), {
		scheduleTask: schedule,
		scheduleMicrotask: schedule,
	});
	onTestFinished(() => root.unmount());
	return {
		root,
		unmount: () => root.unmount(),
		render: (props: Props, component = Value) => {
			root.render(component as unknown as UniversalComponent<Props>, props);
		},
		text: () => container.children.map((c) => c.props['title']).join('/'),
	};
}

function domView() {
	const div = document.createElement('div');
	const root = createRoot(div);
	onTestFinished(() => root.unmount());
	return { render: (props: Props) => root.render(Text, props), text: () => div.textContent };
}

it('shares a transition preload across DOM and Universal renderers', async () => {
	const roots = [domView(), objectView()];
	let version = 0;
	const read = cache(() => 'A' + ++version);
	await act(() =>
		startTransition(() => {
			read();
			for (const root of roots) root.render({ read });
		}),
	);
	expect(roots.map((root) => root.text())).toEqual(['A1', 'A1']);
	expect(version).toBe(1);
});

it.each([
	['DOM', startTransition],
	['Universal', startUniversalTransition],
] as const)(
	'isolates a %s transition in a Universal root from an urgent preload',
	async (_, transition) => {
		const host = objectView();
		let version = 0;
		const read = cache(() => 'A' + ++version);
		expect(read()).toBe('A1');
		await act(() => transition(() => host.render({ read })));
		expect(host.text()).toBe('A2');
	},
);

it.each([true, false])(
	'keeps a DOM transition preload when a Universal root suspends before reading (boundary: %s)',
	async (boundary) => {
		const dom = domView();
		const host = objectView();
		const gate = deferred<void>();
		let version = 0;
		const read = cache(() => 'A' + ++version);
		await act(() =>
			startTransition(() => {
				read();
				host.render(
					{
						read: () => {
							useUniversal(gate.promise);
							return read();
						},
					},
					boundary ? Boundary : Value,
				);
				dom.render({ read });
			}),
		);
		expect([host.text(), dom.text()]).toEqual([boundary ? 'Loading' : '', 'A1']);
		await act(() => gate.resolve());
		expect([host.text(), dom.text()]).toEqual(['A1', 'A1']);
	},
);

it.each(['DOM', 'Universal'])(
	'reuses a preload supplied by pending work in the %s renderer',
	async (origin) => {
		const dom = domView();
		const host = objectView();
		const [source, target] = origin === 'DOM' ? [dom, host] : [host, dom];
		const gate = new Promise<void>(() => {});
		let version = 0;
		const read = cache(() => 'A' + ++version);
		await act(() => startTransition(() => source.render({ read, gate })));
		expect(version).toBe(1);
		let preload: string | undefined;
		await act(() =>
			startTransition(() => {
				preload = read();
				target.render({ read });
			}),
		);
		expect([preload, target.text()]).toEqual(['A1', 'A1']);
		expect(version).toBe(1);
	},
);

it.each([
	['urgent', 'A1'],
	['transition', 'A1'],
	['unmount', ''],
	['replace', 'new'],
	['reject', ''],
])(
	'keeps a pending result public until its queued retry finishes (%s)',
	async (outcome, finalTitle) => {
		const tasks: (() => void)[] = [];
		const host = objectView((task) => tasks.push(task));
		const peer = objectView();
		const gate = deferred<void>();
		let version = 0;
		const read = cache(() => 'A' + ++version);
		const render = () => host.render({ read, gate: gate.promise });
		if (outcome === 'transition') startUniversalTransition(render);
		else render();
		expect(version).toBe(1);
		if (outcome === 'reject') gate.reject(new Error('unavailable'));
		else gate.resolve();
		// Let the promise ping, but hold the host's retry task or microtask.
		await Promise.resolve();
		expect(host.text()).toBe('');
		peer.render({ read });
		const queued = peer.text();
		const flush = () => {
			for (const task of tasks.splice(0)) task();
		};
		if (outcome === 'unmount') host.unmount();
		else if (outcome === 'replace') host.render({ read: () => 'new' });
		else if (outcome === 'reject') expect(flush).toThrow('unavailable');
		else flush();
		peer.render({ read });
		expect([queued, peer.text()]).toEqual(['A1', 'A2']);
		// Cancellation releases immediately, even before stale scheduled work runs.
		flush();
		expect(host.text()).toBe(finalTitle);
	},
);

it.each([false, true])(
	'restores a displaced retry with its original cache visibility (boundary: %s)',
	async (boundary) => {
		const tasks: (() => void)[] = [];
		const restored = deferred<void>();
		let restoring = false;
		const host = objectView((task) => {
			tasks.push(task);
			if (restoring) restored.resolve();
		});
		const peer = objectView();
		const gate = deferred<void>();
		let version = 0;
		const read = cache(() => 'A' + ++version);
		const observe = () => {
			peer.render({ read });
			return peer.text();
		};
		host.render({ read, gate: gate.promise }, boundary ? Boundary : Value);
		gate.resolve();
		await Promise.resolve();
		const queued = observe();
		const replacement = host.root.prepare(Pair as unknown as UniversalComponent<Props>, {
			read: () => 'other',
		});
		restoring = true;
		replacement.abort();
		await restored.promise;
		const revived = observe();
		for (const task of tasks.splice(0)) task();
		expect(host.text()).toBe('A1');
		expect([queued, revived, observe()]).toEqual(
			boundary ? ['A2', 'A3', 'A4'] : ['A1', 'A1', 'A2'],
		);
	},
);

it('shares a retried value with peers until the host acknowledges it', async () => {
	const peer = objectView();
	const gate = deferred<void>();
	let version = 0;
	const read = cache(() => 'A' + ++version);
	const container = createObjectContainer();
	const driver = createObjectDriver();
	const observed: string[] = [];
	const observe = () => {
		peer.render({ read });
		observed.push(peer.text());
	};
	const root = createUniversalRoot(
		container,
		{
			...driver,
			capabilities: { ...driver.capabilities, localHostCallbacks: false },
		},
		{
			transport: {
				mode: 'async',
				prepareBatch(target, batch, identity) {
					const prepared = driver.prepareBatch(target, batch, {
						invokeLocalCallback: () => undefined,
					});
					return {
						async apply(acknowledge) {
							const retry = observed.length === 0;
							if (retry) observe();
							prepared.apply();
							acknowledge({ ...identity, type: 'ack' });
							if (retry) observe();
						},
						abort: prepared.abort,
					};
				},
			},
		},
	);
	onTestFinished(() => root.unmountAsync());
	await root.renderAsync(Value as unknown as UniversalComponent<Props>, {
		read,
		gate: gate.promise,
	});
	await act(() => gate.resolve());
	await root.flushTransport();
	expect(container.children[0]?.props['title']).toBe('A1');
	expect(observed).toEqual(['A1', 'A2']);
});

it('releases a pending Universal result when its root unmounts', async () => {
	const host = objectView();
	let version = 0;
	const read = cache(() => 'A' + ++version);
	await act(() => startTransition(() => host.render({ read, gate: deferred<void>().promise })));
	expect(version).toBe(1);
	await act(() => host.unmount());
	expect(read()).toBe('A2');
});

// ReactDOMClientCache-test.js: keep the shared request and cached function live.
it.each([true, false])(
	'releases unmounted results before a shared request settles (boundary: %s)',
	async (boundary) => {
		const host = objectView();
		const live = objectView();
		const gate = deferred<void>();
		live.render({ read: () => 'ready', gate: gate.promise }, Boundary);
		let version = 0;
		const load = objectCache(() => ({ title: 'A' + ++version }));
		let result!: WeakRef<{ title: string }>;
		const read = () => {
			result = new WeakRef(load());
			return load().title;
		};
		host.render({ read, gate: gate.promise }, boundary ? Boundary : Value);
		expect(host.text()).toBe(boundary ? 'Loading' : '');
		expect(result.deref()?.title).toBe('A1');
		host.unmount();
		await collectGarbage();
		const retained = result.deref() !== undefined;
		expect(live.text()).toBe('Loading');
		await act(() => gate.resolve());
		expect(live.text()).toBe('ready');
		expect(host.text()).toBe('');
		expect(load().title).toBe('A2');
		expect(retained).toBe(false);
	},
);

// ReactClientCache-test.js: keep held work through the retry, not the next render.
it('retries with the suspended value and lets siblings share a fresh result after reveal', async () => {
	const host = objectView();
	const gate = deferred<void>();
	let version = 0;
	const read = objectCache(() => 'A' + ++version);
	host.render({ read, gate: gate.promise }, Boundary);
	expect(host.text()).toBe('Loading');
	await act(() => gate.resolve());
	expect(host.text()).toBe('A1');
	host.render({ read }, Pair);
	expect(host.text()).toBe('A2/A2');
	expect(cacheSignal()).toBeNull();
});
