import { afterEach, describe, expect, it } from 'vitest';
import { installTestClock, type TestClock } from '../src/testing.js';
import {
	createContext,
	createObjectContainer,
	createObjectDriver,
	createUniversalRoot,
	defineUniversalComponent,
	flushUniversalSync,
	startTransition,
	universalActivity,
	universalComponent,
	universalContext,
	universalPlan,
	universalProps,
	universalFor,
	universalIf,
	universalTry,
	universalValue,
	use,
	useContext,
	useId,
	useLayoutEffect,
	useSyncExternalStore,
	useState,
	useTransition,
	type ObjectHostContainer,
	type UniversalAsyncCommitTransport,
	type UniversalComponent,
	type UniversalRenderable,
	type UniversalTransportIdentity,
} from '../src/universal.js';
import { act, collectGarbage } from './_helpers';
import {
	createStore,
	readers,
	type ReaderProps,
} from './_fixtures/universal-resumed-reads.object.tsrx';

// A transition render in its root's host task yields to the host once its
// budget is spent. Under a test clock `budgetUnits` is that budget in owners,
// so 1 yields before nearly every owner, and 0 (no time passes) never yields.

let clock: TestClock | null = null;
// The components below log each render here.
const renders: string[] = [];

afterEach(() => {
	clock?.uninstall();
	clock = null;
	renders.length = 0;
});

interface Deferred<T> {
	readonly promise: Promise<T>;
	resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((accept) => {
		resolve = accept;
	});
	return { promise, resolve };
}

async function drainMicrotasks(turns = 12): Promise<void> {
	for (let turn = 0; turn < turns; turn++) await Promise.resolve();
}

const nodePlan = universalPlan('object', { kind: 'host', type: 'node', propsSlot: 0 });

function node(id: string, value: unknown): UniversalRenderable {
	return universalValue(nodePlan, [
		universalProps([
			['set', 'id', id],
			['set', 'value', value],
		]),
	]);
}

function values(container: ObjectHostContainer): Readonly<Record<string, unknown>> {
	return Object.fromEntries(
		container.children
			.filter((child) => child.visible)
			.map((child) => [child.props['id'], child.props['value']]),
	);
}

/** Every host's value, hidden ones included. */
function allValues(container: ObjectHostContainer): Readonly<Record<string, unknown>> {
	return Object.fromEntries(
		container.children.map((child) => [child.props['id'], child.props['value']]),
	);
}

type Source = Promise<string> | string;

const Value = defineUniversalComponent('object', (props: { id: string; value: unknown }) => {
	renders.push(props.id);
	return node(props.id, props.value);
});

const Reader = defineUniversalComponent('object', (props: { id: string; source: Source }) => {
	renders.push(props.id);
	return node(props.id, typeof props.source === 'string' ? props.source : use(props.source));
});

function ids(container: ObjectHostContainer): string[] {
	return container.children.map((child) => child.props['id'] as string);
}

function slicedRoot(
	budgetUnits: number,
	options: { onCaughtError?: (error: unknown) => void } = {},
) {
	clock ??= installTestClock({ budgetUnits });
	const container = createObjectContainer();
	const microtasks: Array<() => void> = [];
	const tasks: Array<() => void> = [];
	const root = createUniversalRoot(container, createObjectDriver(), {
		scheduleMicrotask(callback) {
			microtasks.push(callback);
		},
		scheduleTask(callback) {
			tasks.push(callback);
		},
		...options,
	});
	const flushMicrotasks = () => {
		while (microtasks.length > 0) microtasks.shift()!();
	};
	return {
		container,
		root,
		tasks,
		flushMicrotasks,
		/** Runs the next host task, then the microtasks it queued, as a host does. */
		flushTask() {
			const task = tasks.shift();
			if (task === undefined) throw new Error('Expected a universal host task.');
			task();
			flushMicrotasks();
		},
		/** Runs host tasks until none is left; returns how many ran. */
		flushTasks(): number {
			flushMicrotasks();
			let count = 0;
			while (tasks.length > 0) {
				if (++count > 500) throw new Error('Host tasks did not stabilize.');
				tasks.shift()!();
				flushMicrotasks();
			}
			return count;
		},
	};
}

/**
 * A root whose host applies and acknowledges each batch asynchronously, as
 * Lynx's main thread does. `failNext` rejects the next batch before its
 * acknowledgement.
 */
function transportedRoot(
	budgetUnits: number,
	options: {
		onUncaughtError?: (error: unknown) => void;
		onApply?: (container: ObjectHostContainer) => void;
	} = {},
) {
	const { onApply, ...rootOptions } = options;
	clock ??= installTestClock({ budgetUnits });
	const container = createObjectContainer();
	const objectDriver = createObjectDriver();
	const driver = {
		...objectDriver,
		capabilities: { ...objectDriver.capabilities, localHostCallbacks: false },
	};
	const microtasks: Array<() => void> = [];
	const tasks: Array<() => void> = [];
	const log = { posted: 0, batches: [] as number[], acknowledged: [] as number[] };
	let failNext = false;
	let accepted: UniversalTransportIdentity | null = null;
	const listeners = new Map<string, number>();
	const transport: UniversalAsyncCommitTransport<ObjectHostContainer> = {
		mode: 'async',
		prepareBatch(host, batch, identity) {
			log.batches.push(identity.version);
			for (const command of batch.commands) {
				if (command.op === 'event' && command.listener !== null) {
					listeners.set(command.type, command.listener.id);
				}
			}
			const prepared = driver.prepareBatch(host, batch, {
				invokeLocalCallback() {
					throw new Error('The transported fixture has no local callbacks.');
				},
			});
			return {
				async apply(acknowledge) {
					if (failNext) {
						failNext = false;
						throw new Error('batch rejected before acknowledgement');
					}
					prepared.apply();
					onApply?.(host);
					acknowledge({ ...identity, type: 'ack' });
					accepted = identity;
					log.acknowledged.push(identity.version);
				},
				abort: prepared.abort,
				...(prepared.afterAccept === undefined ? {} : { afterAccept: prepared.afterAccept }),
			};
		},
	};
	const root = createUniversalRoot(container, driver, {
		transport,
		scheduleMicrotask(callback) {
			microtasks.push(callback);
		},
		scheduleTask(callback) {
			log.posted++;
			tasks.push(callback);
		},
		...rootOptions,
	});
	/** Runs queued microtasks and the asynchronous work they start. */
	const settle = async () => {
		for (let turn = 0; turn < 4; turn++) {
			while (microtasks.length > 0) microtasks.shift()!();
			await drainMicrotasks(24);
		}
	};
	return {
		container,
		root,
		tasks,
		log,
		settle,
		failNext() {
			failNext = true;
		},
		/** Delivers a host event of `type` to the accepted tree, as Lynx's main thread does. */
		fire(type: string) {
			return root.dispatchTransportEvent({
				...accepted!,
				type: 'event',
				priority: 'discrete',
				deliveries: [{ listener: listeners.get(type)!, payload: undefined }],
			});
		},
		async flushTask() {
			const task = tasks.shift();
			if (task === undefined) throw new Error('Expected a universal host task.');
			task();
			await settle();
		},
		async flushTasks(): Promise<number> {
			await settle();
			let count = 0;
			while (tasks.length > 0) {
				if (++count > 500) throw new Error('Host tasks did not stabilize.');
				tasks.shift()!();
				await settle();
			}
			return count;
		},
	};
}

const Theme = createContext('none');

/**
 * An app whose transition grows a list of rows, each with two leaves that read
 * context, allocate an id and log their render and mount.
 */
function rowsScene() {
	const renders: string[] = [];
	const mounts: string[] = [];
	const commits: string[] = [];
	let setCount!: (count: number) => void;
	let setLabel!: (label: string) => void;
	const Leaf = defineUniversalComponent('object', (props: { id: string }) => {
		const id = useId('id');
		renders.push(props.id);
		useLayoutEffect(
			() => {
				mounts.push(props.id);
			},
			[],
			'mount',
		);
		return node(props.id, `${useContext(Theme)} ${id}`);
	});
	const Row = defineUniversalComponent('object', (props: { id: string }) => {
		renders.push(props.id);
		return [
			universalComponent('object', Leaf, { id: `${props.id}.a` }),
			universalComponent('object', Leaf, { id: `${props.id}.b` }),
		];
	});
	const App = defineUniversalComponent('object', (props?: { title: string }) => {
		const [count, setCountState] = useState(1, 'count');
		const [label, setLabelState] = useState('a', 'label');
		setCount = (next) => startTransition(() => setCountState(next));
		setLabel = setLabelState;
		renders.push(`app ${count} ${label}`);
		useLayoutEffect(
			() => {
				commits.push(`${count} ${label}`);
			},
			[count, label],
			'commit',
		);
		const rows: UniversalRenderable[] = [];
		for (let index = 0; index < count; index++) {
			rows.push(universalComponent('object', Row, { id: `r${index}` }, `r${index}`));
		}
		const heading = props === undefined ? label : `${label} ${props.title}`;
		return universalContext(Theme, label, [node('label', heading), ...rows]);
	});
	return {
		App,
		renders,
		mounts,
		commits,
		grow: (count: number) => setCount(count),
		relabel: (label: string) => setLabel(label),
	};
}

/** An app that waits for data unless its title is 'one', until `close` drops what reads it. */
function titleScene() {
	const data = deferred<string>();
	let close!: () => void;
	let rename!: (name: string) => void;
	const App = defineUniversalComponent('object', (props: { title: string } | undefined) => {
		const title = props?.title ?? 'none';
		const [open, setOpen] = useState(true, 'open');
		const [name, setName] = useState('a', 'name');
		close = () => startTransition(() => setOpen(false));
		rename = setName;
		return [
			node('title', title),
			node('name', name),
			title !== 'one' && open
				? universalComponent('object', Reader, { id: 'data', source: data.promise })
				: null,
			universalComponent('object', Value, { id: 'first', value: 1 }),
			universalComponent('object', Value, { id: 'second', value: 2 }),
		];
	});
	return { App, close: () => close(), rename: (name: string) => rename(name) };
}

/** The nodes holding an id, in the order the render allocated their ids. */
function idOrder(container: ObjectHostContainer): string[] {
	const ided = container.children.flatMap((child) => {
		const match = /:octane-u(\w+):/.exec(String(child.props['value']));
		return match === null
			? []
			: [{ id: child.props['id'] as string, rank: parseInt(match[1], 36) }];
	});
	return ided.sort((left, right) => left.rank - right.rank).map((entry) => entry.id);
}

type SlicedRoot = ReturnType<typeof slicedRoot>;

/** Runs `scene` on an unsliced root, then on one that yields before nearly every owner. */
function sliceComparison<T>(
	scene: (harness: SlicedRoot) => T,
	options: { onCaughtError?: (error: unknown) => void } = {},
): { unsliced: T; sliced: T } {
	const [unsliced, sliced] = [0, 1].map((budgetUnits) => {
		renders.length = 0;
		const harness = slicedRoot(budgetUnits, options);
		const result = scene(harness);
		harness.root.unmount();
		clock!.uninstall();
		clock = null;
		return result;
	});
	return { unsliced, sliced };
}

const storeReads = ['useSyncExternalStore', 'use(store)'] as const;

/**
 * An app whose transition mounts readers of one store, or shows them if they are
 * `hidden`. The readers throw on the value `rejects`, the first one in a boundary.
 */
function externalStoreMountScene(
	read: (typeof storeReads)[number],
	{ hidden = false, rejects }: { hidden?: boolean; rejects?: number } = {},
) {
	const store = createStore(1);
	let snapshot = 1;
	const subscribers = new Set<() => void>();
	const subscribe = (listener: () => void) => {
		subscribers.add(listener);
		return () => subscribers.delete(listener);
	};
	const getSnapshot = () => snapshot;
	const Reader = defineUniversalComponent('object', (props: { id: string }) => {
		const value = read === 'use(store)' ? use(store) : useSyncExternalStore(subscribe, getSnapshot);
		renders.push(props.id);
		if (value === rejects) throw new Error('rejected');
		return node(props.id, value);
	});
	let show!: () => void;
	const App = defineUniversalComponent('object', () => {
		const [shown, setShown] = useState(false, 'shown');
		show = () => startTransition(() => setShown(true));
		const reader = (id: string) => universalComponent('object', Reader, { id });
		const readers = () =>
			(hidden ? ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] : ['a', 'b']).map(reader);
		if (hidden) return universalActivity(shown ? 'visible' : 'hidden', readers);
		if (shown && rejects !== undefined) {
			return [
				universalTry(
					() => reader('a'),
					null,
					() => universalComponent('object', Value, { id: 'caught', value: rejects }),
				),
				universalComponent('object', Value, { id: 'next', value: 0 }),
				reader('b'),
			];
		}
		return shown ? readers() : node('placeholder', 0);
	});
	return {
		App,
		subscribers,
		show: () => show(),
		setSnapshot(value: number) {
			store.set(value);
			snapshot = value;
			for (const listener of subscribers) listener();
		},
	};
}

describe('time-sliced universal transitions', () => {
	it.each([
		['useSyncExternalStore', false],
		['useSyncExternalStore', true],
		['use(store)', false],
		['use(store)', true],
	] as const)('mounts %s readers consistently (store changes: %s)', (read, change) => {
		const harness = slicedRoot(1);
		const scene = externalStoreMountScene(read);
		harness.root.render(scene.App, undefined);
		scene.show();
		harness.flushMicrotasks();
		for (let i = 0; renders.length === 0 && i < 10; i++) harness.flushTask();
		expect(renders).toEqual(['a']);
		expect(scene.subscribers.size).toBe(0);
		expect(values(harness.container)).toEqual({ placeholder: 0 });
		const expected = change ? 2 : 1;
		if (change) scene.setSnapshot(expected);
		// Observe each host-task commit before a queued consistency update can
		// repair it. The first visible batch must already be consistent.
		let batches = 0;
		while (harness.tasks.length !== 0) {
			if (++batches > 20) throw new Error('Host tasks did not stabilize.');
			harness.tasks.shift()!();
			const visible = values(harness.container);
			if ('a' in visible) expect(visible).toEqual({ a: expected, b: expected });
			harness.flushMicrotasks();
		}
		expect(values(harness.container)).toEqual({ a: expected, b: expected });
		if (!change) expect(renders).toEqual(['a', 'b']);
	});

	it.each(storeReads)('reveals hidden %s readers with a consistent snapshot', (read) => {
		const harness = slicedRoot(1);
		const scene = externalStoreMountScene(read, { hidden: true });
		harness.root.render(scene.App, undefined);
		expect(scene.subscribers.size).toBe(0);
		expect(values(harness.container)).toEqual({});
		renders.length = 0;
		scene.show();
		harness.flushMicrotasks();
		for (let i = 0; renders.length === 0 && i < 10; i++) harness.flushTask();
		expect(renders[0]).toBe('a');
		expect(renders.length).toBeLessThan(8);
		scene.setSnapshot(2);
		let batches = 0;
		while (harness.tasks.length !== 0) {
			if (++batches > 20) throw new Error('Host tasks did not stabilize.');
			harness.tasks.shift()!();
			const visible = values(harness.container);
			if ('a' in visible)
				expect(visible).toEqual({ a: 2, b: 2, c: 2, d: 2, e: 2, f: 2, g: 2, h: 2 });
			harness.flushMicrotasks();
		}
		expect(values(harness.container)).toEqual({ a: 2, b: 2, c: 2, d: 2, e: 2, f: 2, g: 2, h: 2 });
		if (read === 'useSyncExternalStore') expect(scene.subscribers.size).toBe(8);
	});

	it.each(storeReads)('shows a %s reader that threw on a value the store no longer has', (read) => {
		const harness = slicedRoot(1);
		const scene = externalStoreMountScene(read, { rejects: 1 });
		harness.root.render(scene.App, undefined);
		scene.show();
		harness.flushMicrotasks();
		for (let i = 0; !renders.includes('caught') && i < 10; i++) harness.flushTask();
		expect(renders).not.toContain('b');
		scene.setSnapshot(2);
		harness.flushTasks();
		expect(values(harness.container)).toEqual({ a: 2, next: 0, b: 2 });
	});

	it.each([false, true])(
		'shows a store that changed after hidden content read it (content failed: %s)',
		(failed) => {
			const harness = slicedRoot(1);
			const store = createStore(1);
			let setStep!: (step: number) => void;
			const Panel = defineUniversalComponent('object', () => {
				const value = use(store);
				if (failed && value === 1) throw new Error('rejected');
				return node('panel', value);
			});
			const App = defineUniversalComponent('object', () => {
				const [step, set] = useState(0, 'step');
				setStep = set;
				if (step === 0) return null;
				return [
					universalActivity(step === 1 ? 'hidden' : 'visible', () =>
						universalTry(
							() => universalComponent('object', Panel, {}),
							null,
							() => node('panel', 'caught'),
						),
					),
					...['a', 'b', 'c'].map((id) => universalComponent('object', Value, { id, value: 0 }, id)),
				];
			});
			harness.root.render(App, undefined);
			startTransition(() => setStep(1));
			harness.flushMicrotasks();
			for (let i = 0; renders.length === 0 && i < 10; i++) harness.flushTask();
			expect(renders).not.toContain('c');
			store.set(2);
			harness.flushTasks();
			expect(values(harness.container)).toEqual({ a: 0, b: 0, c: 0 });
			// Hidden content renders again before it shows, so its reads restart nothing.
			// An error it caught would stay.
			if (!failed) expect(renders).toEqual(['a', 'b', 'c']);
			flushUniversalSync(() => setStep(2));
			expect(values(harness.container)).toEqual({ panel: 2, a: 0, b: 0, c: 0 });
		},
	);

	it('routes a getter that starts throwing between slices through the render boundary', () => {
		const caught: unknown[] = [];
		const harness = slicedRoot(1, { onCaughtError: (error) => caught.push(error) });
		let throwing = false;
		const error = new Error('store read failed');
		const subscribe = () => () => {};
		const Reader = defineUniversalComponent('object', (props: { id: string }) => {
			const value = useSyncExternalStore(subscribe, () => {
				if (props.id === 'a' && throwing) throw error;
				return 1;
			});
			renders.push(props.id);
			return node(props.id, value);
		});
		let show!: () => void;
		const App = defineUniversalComponent('object', () => {
			const [shown, setShown] = useState(false, 'shown');
			show = () => startTransition(() => setShown(true));
			return shown
				? universalTry(
						() =>
							['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((id) =>
								universalComponent('object', Reader, { id }),
							),
						null,
						(error) => node('caught', (error as Error).message),
					)
				: node('placeholder', 0);
		});
		harness.root.render(App, undefined);
		show();
		harness.flushMicrotasks();
		for (let i = 0; renders.length === 0 && i < 10; i++) harness.flushTask();
		expect(renders[0]).toBe('a');
		expect(renders.length).toBeLessThan(8);
		throwing = true;
		let batches = 0;
		while (harness.tasks.length !== 0) {
			if (++batches > 20) throw new Error('Host tasks did not stabilize.');
			harness.tasks.shift()!();
			expect(values(harness.container)).not.toHaveProperty('a');
			harness.flushMicrotasks();
		}
		expect(values(harness.container)).toEqual({ caught: 'store read failed' });
		expect(caught).toEqual([error]);
	});

	it('renders and commits what an unsliced render does', () => {
		const { unsliced, sliced } = sliceComparison((harness) => {
			const app = rowsScene();
			harness.root.render(app.App, undefined);
			app.renders.length = 0;
			app.grow(4);
			return {
				tasks: harness.flushTasks(),
				renders: app.renders,
				mounts: app.mounts,
				ids: ids(harness.container),
				idOrder: idOrder(harness.container),
				labels: Object.values(values(harness.container)).map((value) =>
					String(value).replace(/ .*$/, ''),
				),
			};
		});
		expect(unsliced.tasks).toBe(1);
		expect(sliced.tasks).toBeGreaterThan(1);
		expect({ ...sliced, tasks: 0 }).toEqual({ ...unsliced, tasks: 0 });
		expect(sliced.ids).toEqual([
			'label',
			'r0.a',
			'r0.b',
			'r1.a',
			'r1.b',
			'r2.a',
			'r2.b',
			'r3.a',
			'r3.b',
		]);
	});

	it('publishes nothing until its last slice has rendered', () => {
		const app = rowsScene();
		const harness = slicedRoot(1);
		harness.root.render(app.App, undefined);
		app.grow(4);
		harness.flushMicrotasks();
		harness.flushTask();
		expect(harness.tasks).toHaveLength(1);
		expect(ids(harness.container)).toEqual(['label', 'r0.a', 'r0.b']);
		expect(app.mounts).toEqual(['r0.a', 'r0.b']);
		harness.flushTasks();
		expect(ids(harness.container)).toHaveLength(9);
		expect(app.mounts).toEqual(['r0.a', 'r0.b', 'r1.a', 'r1.b', 'r2.a', 'r2.b', 'r3.a', 'r3.b']);
	});

	it('lets urgent work preempt a paused render, then renders the transition over it', () => {
		const app = rowsScene();
		const harness = slicedRoot(1);
		harness.root.render(app.App, undefined);
		app.grow(3);
		harness.flushMicrotasks();
		harness.flushTask();
		app.relabel('b');
		harness.flushMicrotasks();
		expect(values(harness.container)).toMatchObject({
			label: 'b',
			'r0.a': expect.stringMatching(/^b /),
		});
		expect(ids(harness.container)).toEqual(['label', 'r0.a', 'r0.b']);
		harness.flushTasks();
		expect(ids(harness.container)).toEqual([
			'label',
			'r0.a',
			'r0.b',
			'r1.a',
			'r1.b',
			'r2.a',
			'r2.b',
		]);
		expect(
			Object.values(values(harness.container)).every((value) => /^b/.test(String(value))),
		).toBe(true);
		// The preempted render's leaves never mounted: each mounts once, from the commit.
		expect(app.mounts).toEqual(['r0.a', 'r0.b', 'r1.a', 'r1.b', 'r2.a', 'r2.b']);
		expect(app.commits).toEqual(['1 a', '1 b', '3 b']);
	});

	it('restarts a paused render with a newer transition, committing both together', () => {
		const app = rowsScene();
		const harness = slicedRoot(1);
		harness.root.render(app.App, undefined);
		app.grow(3);
		harness.flushMicrotasks();
		harness.flushTask();
		startTransition(() => app.relabel('b'));
		harness.flushMicrotasks();
		expect(values(harness.container)).toMatchObject({ label: 'a' });
		harness.flushTasks();
		expect(ids(harness.container)).toHaveLength(7);
		expect(app.commits).toEqual(['1 a', '3 b']);
	});

	it('finishes a paused render on a synchronous drain, without yielding', () => {
		const app = rowsScene();
		const harness = slicedRoot(1);
		harness.root.render(app.App, undefined);
		// A render of more slices than a drain makes passes, so a drain that yielded
		// would not settle.
		app.grow(150);
		harness.flushMicrotasks();
		harness.flushTask();
		expect(ids(harness.container)).toHaveLength(3);
		flushUniversalSync(() => {});
		expect(ids(harness.container)).toHaveLength(301);
		expect(app.commits).toEqual(['1 a', '150 a']);
	});

	it('finishes a render paused for 5 seconds in its next task', async () => {
		const app = rowsScene();
		const harness = slicedRoot(1);
		harness.root.render(app.App, undefined);
		app.grow(4);
		harness.flushMicrotasks();
		harness.flushTask();
		harness.flushTask();
		expect(ids(harness.container)).toHaveLength(3);
		await clock!.advance(5000);
		harness.flushTask();
		expect(ids(harness.container)).toHaveLength(9);
		expect(harness.tasks).toHaveLength(0);
	});

	describe('a render that other work keeps restarting', () => {
		// Each restart pauses again before it can finish; its 5 s still count from
		// the first start, so the restart at 5 s renders whole.
		it('finishes 5 seconds after it first started when urgent work restarts it', async () => {
			const app = rowsScene();
			const harness = slicedRoot(1);
			harness.root.render(app.App, undefined);
			app.grow(4);
			harness.flushMicrotasks();
			harness.flushTask();
			for (const label of ['b', 'c', 'd', 'e']) {
				await clock!.advance(1000);
				app.relabel(label);
				harness.flushMicrotasks();
				harness.flushTask();
				expect(ids(harness.container)).toHaveLength(3);
			}
			await clock!.advance(1000);
			app.relabel('f');
			harness.flushMicrotasks();
			harness.flushTask();
			expect(ids(harness.container)).toHaveLength(9);
			expect(harness.tasks).toHaveLength(0);
			expect(app.commits).toEqual(['1 a', '1 b', '1 c', '1 d', '1 e', '1 f', '4 f']);
			// A later transition counts from its own start, so it yields again.
			app.grow(6);
			harness.flushMicrotasks();
			harness.flushTask();
			expect(ids(harness.container)).toHaveLength(9);
			expect(harness.tasks).toHaveLength(1);
			harness.flushTasks();
			expect(ids(harness.container)).toHaveLength(13);
		});

		it('finishes 5 seconds after it first started when newer transitions restart it', async () => {
			const app = rowsScene();
			const harness = slicedRoot(1);
			harness.root.render(app.App, undefined);
			app.grow(4);
			harness.flushMicrotasks();
			harness.flushTask();
			for (const label of ['b', 'c', 'd', 'e']) {
				await clock!.advance(1000);
				startTransition(() => app.relabel(label));
				harness.flushMicrotasks();
				harness.flushTask();
				expect(ids(harness.container)).toHaveLength(3);
			}
			await clock!.advance(1000);
			startTransition(() => app.relabel('f'));
			harness.flushMicrotasks();
			harness.flushTask();
			expect(ids(harness.container)).toHaveLength(9);
			expect(harness.tasks).toHaveLength(0);
			expect(app.commits).toEqual(['1 a', '4 f']);
		});
	});

	it('settles the transition of a root unmounted while its render is paused', () => {
		const app = rowsScene();
		const harness = slicedRoot(1);
		const observer = slicedRoot(1);
		const Pending = defineUniversalComponent('object', () => {
			const [pending] = useTransition('transition');
			return node('pending', pending);
		});
		harness.root.render(app.App, undefined);
		observer.root.render(Pending, undefined);
		app.grow(4);
		harness.flushMicrotasks();
		observer.flushMicrotasks();
		harness.flushTask();
		expect(values(observer.container)).toEqual({ pending: true });
		harness.root.unmount();
		harness.flushTasks();
		observer.flushTasks();
		expect(harness.container.children).toHaveLength(0);
		expect(app.mounts).toEqual(['r0.a', 'r0.b']);
		expect(values(observer.container)).toEqual({ pending: false });
	});

	it('starts over when the root renders new props over a paused render', () => {
		const app = rowsScene();
		const harness = slicedRoot(1);
		harness.root.render(app.App, { title: 'one' });
		app.grow(3);
		harness.flushMicrotasks();
		harness.flushTask();
		harness.root.render(app.App, { title: 'two' });
		expect(values(harness.container)).toMatchObject({ label: 'a two' });
		harness.flushTasks();
		expect(ids(harness.container)).toHaveLength(7);
		expect(values(harness.container)).toMatchObject({ label: 'a two' });
	});

	it.each([
		['two', 'an urgent update', (update: () => void) => update(), { title: 'two' }],
		['two', 'a newer transition', startTransition, { title: 'two' }],
		['none', 'an urgent update', (update: () => void) => update(), undefined],
	])(
		'keeps title %s of a suspended root.render when %s interrupts',
		(title, _, interrupt, props) => {
			const app = titleScene();
			const harness = slicedRoot(1);
			harness.root.render(app.App, { title: 'one' });
			expect(harness.root.render(app.App, props).status).toBe('suspended');
			app.close();
			harness.flushMicrotasks();
			harness.flushTask();
			expect(values(harness.container)).toMatchObject({ title: 'one' });
			interrupt(() => app.rename('b'));
			harness.flushTasks();
			expect(values(harness.container)).toEqual({ title, name: 'b', first: 1, second: 2 });
		},
	);

	it('renders a component that updates itself during render as an unsliced render does', () => {
		const { unsliced, sliced } = sliceComparison((harness) => {
			const Child = defineUniversalComponent('object', (props: { id: string }) => {
				renders.push(props.id);
				return node(props.id, useId('id'));
			});
			const Settling = defineUniversalComponent('object', () => {
				const [settled, setSettled] = useState(false, 'settled');
				renders.push(`settling ${settled}`);
				if (!settled) setSettled(true);
				return [
					universalComponent('object', Child, { id: 'x' }),
					universalComponent('object', Child, { id: 'y' }),
				];
			});
			let show!: () => void;
			const App = defineUniversalComponent('object', () => {
				const [shown, setShown] = useState(false, 'shown');
				show = () => startTransition(() => setShown(true));
				return [
					node('head', 0),
					shown ? universalComponent('object', Child, { id: 'before' }) : null,
					shown ? universalComponent('object', Settling, {}) : null,
					shown ? universalComponent('object', Child, { id: 'after' }) : null,
				];
			});
			harness.root.render(App, undefined);
			show();
			return {
				tasks: harness.flushTasks(),
				renders: [...renders],
				ids: ids(harness.container),
				idOrder: idOrder(harness.container),
			};
		});
		expect(sliced.tasks).toBeGreaterThan(unsliced.tasks);
		expect({ ...sliced, tasks: 0 }).toEqual({ ...unsliced, tasks: 0 });
		expect(sliced.ids).toEqual(['head', 'before', 'x', 'y', 'after']);
	});

	describe('a boundary whose content throws in a later slice', () => {
		function boundaryScene(content: () => UniversalRenderable) {
			const Thrower = defineUniversalComponent('object', () => content());
			let show!: () => void;
			const App = defineUniversalComponent('object', () => {
				const [shown, setShown] = useState(false, 'shown');
				const [pending, start] = useTransition('transition');
				show = () => start(() => setShown(true));
				return [
					node('pending', pending),
					shown
						? universalTry(
								() => [
									universalComponent('object', Value, { id: 'first', value: 'child' }),
									universalComponent('object', Value, { id: 'second', value: 'child' }),
									universalComponent('object', Thrower, {}),
									universalComponent('object', Value, { id: 'last', value: 'child' }),
								],
								() => node('fallback', 'loading'),
								(error) => node('caught', (error as Error).message),
							)
						: null,
					node('after', shown),
				];
			});
			return { App, show: () => show() };
		}

		it('shows the pending arm of a boundary the transition mounts', async () => {
			const data = deferred<string>();
			const scene = boundaryScene(() => node('data', use(data.promise)));
			const harness = slicedRoot(1);
			harness.root.render(scene.App, undefined);
			scene.show();
			expect(harness.flushTasks()).toBeGreaterThan(1);
			expect(values(harness.container)).toEqual({
				pending: false,
				fallback: 'loading',
				after: true,
			});
			data.resolve('ready');
			await drainMicrotasks();
			harness.flushTasks();
			expect(values(harness.container)).toMatchObject({
				first: 'child',
				data: 'ready',
				last: 'child',
			});
		});

		it('renders the catch arm for an error', () => {
			const caught: unknown[] = [];
			const scene = boundaryScene(() => {
				throw new Error('boom');
			});
			const harness = slicedRoot(1, { onCaughtError: (error) => caught.push(error) });
			harness.root.render(scene.App, undefined);
			scene.show();
			expect(harness.flushTasks()).toBeGreaterThan(1);
			expect(values(harness.container)).toEqual({ pending: false, caught: 'boom', after: true });
			expect(caught).toHaveLength(1);
		});
	});

	describe('a boundary whose content throws before what it deferred has rendered', () => {
		it('catches the error an unsliced render meets first', () => {
			const Failing = defineUniversalComponent('object', (props: { id: string }) => {
				renders.push(props.id);
				throw new Error(`${props.id} failed`);
			});
			const { unsliced, sliced } = sliceComparison(
				(harness) => {
					let show!: () => void;
					const App = defineUniversalComponent('object', () => {
						const [shown, setShown] = useState(false, 'shown');
						show = () => startTransition(() => setShown(true));
						return shown
							? universalTry(
									() => [
										universalComponent('object', Value, { id: 'first', value: 'child' }),
										universalComponent('object', Failing, { id: 'second' }),
										// Not renderable: throws as the slice that defers its siblings reaches it.
										{} as UniversalRenderable,
									],
									null,
									(error) => node('caught', (error as Error).message),
								)
							: null;
					});
					harness.root.render(App, undefined);
					show();
					harness.flushTasks();
					return { renders: [...renders], values: values(harness.container) };
				},
				{ onCaughtError() {} },
			);
			expect(sliced).toEqual(unsliced);
			expect(sliced).toEqual({ renders: ['first', 'second'], values: { caught: 'second failed' } });
		});

		// The content suspends in a sibling the slice deferred before an invalid
		// child after it throws: an unsliced render suspends first.
		it.each(['at the root', 'in a hidden Activity', 'in a component a hidden Activity deferred'])(
			'suspends as an unsliced render does %s',
			(placement) => {
				const content = (source: Source): UniversalRenderable[] => [
					universalComponent('object', Value, { id: 'first', value: source === 'cached' }),
					universalComponent('object', Reader, { id: 'second', source }),
					typeof source === 'string' ? null : ({} as UniversalRenderable),
				];
				const Group = defineUniversalComponent('object', (props: { source: Source }) =>
					content(props.source),
				);
				const { unsliced, sliced } = sliceComparison((harness) => {
					let load!: () => void;
					const App = defineUniversalComponent('object', () => {
						const [source, setSource] = useState<Source>('cached', 'source');
						load = () => startTransition(() => setSource(deferred<string>().promise));
						if (placement === 'at the root') return content(source);
						return universalActivity('hidden', () =>
							placement === 'in a hidden Activity'
								? content(source)
								: universalComponent('object', Group, { source }),
						);
					});
					harness.root.render(App, undefined);
					renders.length = 0;
					// A render error here would surface from the task.
					load();
					harness.flushTasks();
					return { renders: [...renders], values: allValues(harness.container) };
				});
				expect(sliced).toEqual(unsliced);
				expect(sliced).toEqual({
					renders: ['first', 'second'],
					values: { first: true, second: 'cached' },
				});
			},
		);
	});

	describe.each(['direct', 'transported'] as const)('native store readers on a %s root', (host) => {
		const kinds = ['if', 'try', 'for'] as const;

		/** An app whose transition mounts two readers, each of which spends a slice before its read. */
		async function readerScene(kind: (typeof kinds)[number], slices: number) {
			const harness = host === 'direct' ? slicedRoot(1) : transportedRoot(1);
			const store = createStore(1);
			const commits: Readonly<Record<string, unknown>>[] = [];
			let setShown!: (component: UniversalComponent<object> | null) => void;
			const App = defineUniversalComponent('object', () => {
				const [Shown, set] = useState<UniversalComponent<object> | null>(null, 'shown');
				setShown = (component) => set(() => component);
				return Shown === null ? node('empty', true) : universalComponent('object', Shown, {});
			});
			function show() {
				const Reader = readers[kind] as unknown as UniversalComponent<ReaderProps>;
				const Readers = defineUniversalComponent('object', () => {
					useLayoutEffect(() => void commits.push(values(harness.container)), [], 'commit');
					return ['a', 'b'].map((id) => universalComponent('object', Reader, { id, store }, id));
				});
				startTransition(() => setShown(Readers));
				return new WeakRef(Readers);
			}
			await harness.root.renderAsync(App, undefined);
			const shown = show();
			await ('settle' in harness ? harness.settle() : harness.flushMicrotasks());
			for (let slice = 0; slice < slices; slice++) await harness.flushTask();
			return {
				harness,
				store,
				/** What the readers' first commit shows. */
				commits,
				/** The component the transition shows, for as long as anything holds it. */
				shown,
				/** What the readers show, or null while the transition has not committed. */
				read: () => (ids(harness.container).includes('b') ? values(harness.container) : null),
				hide: () => setShown(null),
				async write(value: number) {
					await act(() => store.set(value));
					await harness.flushTasks();
				},
				async end() {
					await harness.root.unmountAsync();
					clock!.uninstall();
					clock = null;
				},
			};
		}

		it.each(kinds)('keep an @%s body that a later slice renders up to date', async (kind) => {
			// Write after each slice in turn: before, between and after the two reads,
			// and at last after the commit.
			for (let slices = 0, committed = false; !committed; slices++) {
				const { read, commits, write, end } = await readerScene(kind, slices);
				committed = read() !== null;
				if (committed) expect(read()).toMatchObject({ a: 1, b: 1 });
				await write(2);
				const first = committed ? 1 : 2;
				expect(commits).toMatchObject([{ a: first, b: first }]);
				expect(read()).toMatchObject({ a: 2, b: 2 });
				await write(3);
				expect(read()).toMatchObject({ a: 3, b: 3 });
				await end();
			}
		});

		it.each(kinds)(
			'leave no subscription when a render that read in an @%s body is discarded',
			async (kind) => {
				for (let slices = 1; ; slices++) {
					const { harness, read, hide, shown, write, end } = await readerScene(kind, slices);
					if (read() !== null) return end();
					hide();
					await harness.flushTasks();
					expect(values(harness.container)).toEqual({ empty: true });
					// V8 can hold the component a little longer, while it optimizes code on another thread.
					for (let tries = 0; tries < 30 && shown.deref() !== undefined; tries++) {
						await collectGarbage();
					}
					// The store is live, so a subscription would still hold its reader.
					expect(shown.deref()).toBeUndefined();
					await write(2);
					await end();
				}
			},
		);
	});

	it('refuses a store write from content that renders, whichever slice renders it', () => {
		const { unsliced, sliced } = sliceComparison(
			(harness) => {
				const store = createStore(1);
				let show!: () => void;
				const App = defineUniversalComponent('object', () => {
					const [shown, setShown] = useState(false, 'shown');
					show = () => startTransition(() => setShown(true));
					if (!shown) return null;
					return universalTry(
						() => [
							universalComponent('object', Value, { id: 'first', value: 'child' }),
							universalIf(true, () => {
								store.set(2);
								return node('written', true);
							}),
						],
						null,
						(error) => node('caught', (error as Error).name),
					);
				});
				harness.root.render(App, undefined);
				show();
				return { tasks: harness.flushTasks(), values: values(harness.container) };
			},
			{ onCaughtError() {} },
		);
		expect(sliced.tasks).toBeGreaterThan(unsliced.tasks);
		expect(unsliced.values).toEqual({ caught: 'SignalWriteError' });
		expect(sliced.values).toEqual(unsliced.values);
	});

	it('holds the transition when content a committed boundary shows suspends in a later slice', async () => {
		const data = deferred<string>();
		let load!: () => void;
		const App = defineUniversalComponent('object', () => {
			const [source, setSource] = useState<Source>('cached', 'source');
			const [pending, start] = useTransition('transition');
			load = () => start(() => setSource(data.promise));
			return [
				node('pending', pending),
				universalTry(
					() => [
						universalComponent('object', Value, { id: 'first', value: source === 'cached' }),
						universalComponent('object', Value, { id: 'second', value: source === 'cached' }),
						universalComponent('object', Reader, { id: 'data', source }),
					],
					() => node('fallback', 'loading'),
				),
			];
		});
		const harness = slicedRoot(1);
		harness.root.render(App, undefined);
		load();
		expect(harness.flushTasks()).toBeGreaterThan(1);
		expect(values(harness.container)).toEqual({
			pending: true,
			first: true,
			second: true,
			data: 'cached',
		});
		data.resolve('fresh');
		await drainMicrotasks();
		harness.flushTasks();
		expect(values(harness.container)).toEqual({
			pending: false,
			first: false,
			second: false,
			data: 'fresh',
		});
	});

	describe('on an asynchronous transport', () => {
		it.each(storeReads)('never transports a torn mount of %s readers', async (read) => {
			const commits: Readonly<Record<string, unknown>>[] = [];
			const harness = transportedRoot(1, {
				onApply: (container) => commits.push(values(container)),
			});
			const scene = externalStoreMountScene(read);
			await harness.root.renderAsync(scene.App, undefined);
			scene.show();
			await harness.settle();
			for (let i = 0; renders.length === 0 && i < 10; i++) await harness.flushTask();
			expect(renders).toEqual(['a']);
			expect(scene.subscribers.size).toBe(0);
			scene.setSnapshot(2);
			await harness.flushTasks();
			expect(commits).toEqual([{ placeholder: 0 }, { a: 2, b: 2 }]);
		});

		it('renders what an unsliced render does, publishing one acknowledged batch after its last slice', async () => {
			const runs = [];
			for (const budgetUnits of [0, 1]) {
				const app = rowsScene();
				const harness = transportedRoot(budgetUnits);
				await harness.root.renderAsync(app.App, undefined);
				app.renders.length = 0;
				app.grow(4);
				await harness.settle();
				await harness.flushTask();
				const afterFirstTask = {
					ids: ids(harness.container).length,
					batches: [...harness.log.batches],
				};
				await harness.flushTasks();
				runs.push({
					afterFirstTask,
					renders: app.renders,
					mounts: app.mounts,
					idOrder: idOrder(harness.container),
					batches: [...harness.log.batches],
					acknowledged: [...harness.log.acknowledged],
				});
				await harness.root.unmountAsync();
				clock!.uninstall();
				clock = null;
			}
			const [unsliced, sliced] = runs;
			expect(unsliced.afterFirstTask).toEqual({ ids: 9, batches: [1, 2] });
			expect(sliced.afterFirstTask).toEqual({ ids: 3, batches: [1] });
			expect({ ...sliced, afterFirstTask: null }).toEqual({ ...unsliced, afterFirstTask: null });
			expect(sliced.acknowledged).toEqual([1, 2]);
		});

		it('lets urgent work preempt a paused render, keeping batches in version order', async () => {
			const app = rowsScene();
			const harness = transportedRoot(1);
			await harness.root.renderAsync(app.App, undefined);
			app.grow(3);
			await harness.settle();
			await harness.flushTask();
			app.relabel('b');
			await harness.settle();
			expect(values(harness.container)).toMatchObject({ label: 'b' });
			expect(ids(harness.container)).toHaveLength(3);
			await harness.flushTasks();
			expect(ids(harness.container)).toHaveLength(7);
			expect(app.commits).toEqual(['1 a', '1 b', '3 b']);
			expect(app.mounts).toEqual(['r0.a', 'r0.b', 'r1.a', 'r1.b', 'r2.a', 'r2.b']);
			expect(harness.log).toMatchObject({ batches: [1, 2, 3], acknowledged: [1, 2, 3] });
		});

		it('runs the committed handler for an event that arrives while a render is paused', async () => {
			const fired: number[] = [];
			let grow!: (count: number) => void;
			const App = defineUniversalComponent('object', () => {
				const [count, setCount] = useState(1, 'count');
				const [clicks, setClicks] = useState(0, 'clicks');
				grow = (next) => startTransition(() => setCount(next));
				const rows: UniversalRenderable[] = [];
				for (let index = 0; index < count; index++) {
					rows.push(
						universalComponent('object', Value, { id: `r${index}`, value: index }, `r${index}`),
					);
				}
				const button = universalValue(nodePlan, [
					universalProps([
						['set', 'id', 'button'],
						['set', 'value', clicks],
						[
							'set',
							'onFire',
							() => {
								fired.push(count);
								setClicks((value) => value + 1);
							},
						],
					]),
				]);
				return [button, ...rows];
			});
			const harness = transportedRoot(1);
			await harness.root.renderAsync(App, undefined);
			grow(3);
			await harness.settle();
			await harness.flushTask();
			harness.fire('fire');
			await harness.settle();
			expect(fired).toEqual([1]);
			expect(values(harness.container)).toEqual({ button: 1, r0: 0 });
			await harness.flushTasks();
			expect(values(harness.container)).toEqual({ button: 1, r0: 0, r1: 1, r2: 2 });
			harness.fire('fire');
			await harness.settle();
			expect(fired).toEqual([1, 3]);
			expect(harness.log.acknowledged).toEqual(harness.log.batches);
		});

		it('starts over when renderAsync() renders new props over a paused render', async () => {
			const app = rowsScene();
			const harness = transportedRoot(1);
			await harness.root.renderAsync(app.App, { title: 'one' });
			app.grow(3);
			await harness.settle();
			await harness.flushTask();
			await harness.root.renderAsync(app.App, { title: 'two' });
			expect(values(harness.container)).toMatchObject({ label: 'a two' });
			expect(ids(harness.container)).toHaveLength(3);
			await harness.flushTasks();
			expect(ids(harness.container)).toHaveLength(7);
			expect(harness.log).toMatchObject({ batches: [1, 2, 3], acknowledged: [1, 2, 3] });
		});

		it.each([
			['two', 'batch', { title: 'two' }],
			['two', 'unmount', { title: 'two' }],
			['none', 'batch', undefined],
			['none', 'unmount', undefined],
		])(
			'keeps title %s of a suspended renderAsync() when the host rejects the %s',
			async (title, rejected, props) => {
				const app = titleScene();
				const harness = transportedRoot(1);
				await harness.root.renderAsync(app.App, { title: 'one' });
				expect((await harness.root.renderAsync(app.App, props)).status).toBe('suspended');
				app.close();
				await harness.settle();
				await harness.flushTask();
				expect(values(harness.container)).toMatchObject({ title: 'one' });
				harness.failNext();
				if (rejected === 'unmount') {
					await expect(harness.root.unmountAsync()).rejects.toThrow('rejected');
					await harness.flushTasks();
				} else {
					await harness.flushTasks();
					await expect(harness.root.flushTransport()).rejects.toThrow('rejected');
				}
				expect(values(harness.container)).toEqual({ title, name: 'a', first: 1, second: 2 });
			},
		);

		it('drops a renderAsync() whose transition ended after the host rejected an unmount', async () => {
			const data = deferred<string>();
			let setCount!: (count: number) => void;
			const Count = defineUniversalComponent('object', () => {
				const [count, set] = useState(0, 'count');
				setCount = set;
				if (count < 0) throw new Error('failed');
				return node('count', count);
			});
			const App = defineUniversalComponent('object', (props: { title: string }) => [
				node('title', props.title),
				universalComponent('object', Count, {}),
				universalComponent('object', Value, { id: 'first', value: 1 }),
				universalComponent('object', Value, { id: 'second', value: 2 }),
				props.title === 'two'
					? universalComponent('object', Reader, { id: 'data', source: data.promise })
					: null,
			]);
			const errors: unknown[] = [];
			const harness = transportedRoot(1, { onUncaughtError: (error) => errors.push(error) });
			await harness.root.renderAsync(App, { title: 'one' });
			startTransition(() => void harness.root.renderAsync(App, { title: 'two' }));
			await harness.settle();
			data.resolve('ready');
			setCount(1);
			await harness.settle();
			// Title two renders again, and pauses between two components.
			await harness.flushTask();
			harness.failNext();
			await expect(harness.root.unmountAsync()).rejects.toThrow('rejected');
			// An uncaught error ends the transition.
			setCount(-1);
			await harness.settle();
			expect(errors).toHaveLength(1);
			setCount(2);
			await harness.flushTasks();
			expect(values(harness.container)).toEqual({ title: 'one', count: 2, first: 1, second: 2 });
		});

		it('retries a batch rejected before acknowledgement as an unsliced render does', async () => {
			const runs = [];
			for (const budgetUnits of [0, 1]) {
				const app = rowsScene();
				const harness = transportedRoot(budgetUnits);
				await harness.root.renderAsync(app.App, undefined);
				app.grow(3);
				harness.failNext();
				const tasks = await harness.flushTasks();
				await expect(harness.root.flushTransport()).rejects.toThrow(
					'batch rejected before acknowledgement',
				);
				runs.push({
					tasks,
					ids: ids(harness.container),
					commits: app.commits,
					batches: [...harness.log.batches],
					acknowledged: [...harness.log.acknowledged],
				});
				await harness.root.unmountAsync();
				clock!.uninstall();
				clock = null;
			}
			const [unsliced, sliced] = runs;
			expect(sliced.tasks).toBeGreaterThan(unsliced.tasks);
			expect({ ...sliced, tasks: 0 }).toEqual({ ...unsliced, tasks: 0 });
			expect(sliced.ids).toHaveLength(7);
			expect(sliced.acknowledged).not.toContain(2);
		});

		it('finishes a paused render when flushTransport() drains it, without yielding', async () => {
			const app = rowsScene();
			const harness = transportedRoot(1);
			await harness.root.renderAsync(app.App, undefined);
			app.grow(150);
			await harness.settle();
			await harness.flushTask();
			expect(ids(harness.container)).toHaveLength(3);
			const posted = harness.log.posted;
			await harness.root.flushTransport();
			expect(ids(harness.container)).toHaveLength(301);
			// A drain that yielded would ask the host for a task per slice.
			expect(harness.log.posted).toBe(posted);
			expect(harness.log).toMatchObject({ batches: [1, 2], acknowledged: [1, 2] });
		});

		it('settles the transition of a root unmounted while its render is paused', async () => {
			const app = rowsScene();
			const harness = transportedRoot(1);
			const observer = slicedRoot(1);
			const Pending = defineUniversalComponent('object', () => {
				const [pending] = useTransition('transition');
				return node('pending', pending);
			});
			await harness.root.renderAsync(app.App, undefined);
			observer.root.render(Pending, undefined);
			app.grow(4);
			await harness.settle();
			observer.flushMicrotasks();
			await harness.flushTask();
			expect(values(observer.container)).toEqual({ pending: true });
			await harness.root.unmountAsync();
			await harness.flushTasks();
			observer.flushTasks();
			expect(harness.container.children).toHaveLength(0);
			expect(app.mounts).toEqual(['r0.a', 'r0.b']);
			expect(values(observer.container)).toEqual({ pending: false });
		});
	});

	it('keeps a hidden Activity’s committed content when it suspends in a later slice', async () => {
		const data = deferred<string>();
		let load!: () => void;
		const App = defineUniversalComponent('object', () => {
			const [source, setSource] = useState<Source>('cached', 'source');
			load = () => startTransition(() => setSource(data.promise));
			return [
				universalActivity('hidden', () => [
					universalComponent('object', Value, { id: 'first', value: source === 'cached' }),
					universalComponent('object', Reader, { id: 'data', source }),
				]),
				universalComponent('object', Value, { id: 'after', value: source === 'cached' }),
			];
		});
		const harness = slicedRoot(1);
		harness.root.render(App, undefined);
		load();
		expect(harness.flushTasks()).toBeGreaterThan(1);
		expect(allValues(harness.container)).toEqual({ first: true, data: 'cached', after: false });
		data.resolve('fresh');
		await drainMicrotasks();
		harness.flushTasks();
		expect(allValues(harness.container)).toEqual({ first: false, data: 'fresh', after: false });
	});
});
