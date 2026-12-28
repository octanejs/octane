import { afterEach, describe, expect, it } from 'vitest';
import { installTestClock, type TestClock } from '../src/testing.js';
import {
	cache,
	createContext,
	createObjectContainer,
	createObjectDriver,
	createUniversalRoot,
	defineUniversalComponent,
	flushUniversalAct,
	flushUniversalSync,
	startTransition,
	universalActivity,
	universalComponent,
	universalContext,
	universalPlan,
	universalProps,
	universalFor,
	universalTry,
	universalValue,
	use,
	useContext,
	useId,
	useLayoutEffect,
	useLinkedState,
	useMemo,
	useState,
	useTransition,
	type ObjectHostContainer,
	type UniversalAsyncCommitTransport,
	type UniversalRenderable,
	type UniversalRoot,
	type UniversalTransportIdentity,
} from '../src/universal.js';

// A transition render in its root's host task yields to the host once its
// budget is spent. Under a test clock `budgetUnits` is that budget in owners,
// so 1 yields before nearly every owner, and 0 (no time passes) never yields.

let clock: TestClock | null = null;
// The components below log each render here.
const renders: string[] = [];
// Every root a test created: a transition one of them left pending would raise
// useTransition's flag in the tests after it.
const roots: UniversalRoot[] = [];

afterEach(async () => {
	for (const root of roots.splice(0)) await root.unmountAsync();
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

function fulfilled<T>(value: T): Promise<T> {
	return Object.assign(Promise.resolve(value), { status: 'fulfilled', value });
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
	options: {
		onCaughtError?: (error: unknown) => void;
		onUncaughtError?: (error: unknown) => void;
	} = {},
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
	roots.push(root);
	const flushMicrotasks = () => {
		while (microtasks.length > 0) microtasks.shift()!();
	};
	return {
		container,
		root,
		tasks,
		flushMicrotasks,
		settle: flushMicrotasks,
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
	options: { onUncaughtError?: (error: unknown) => void } = {},
) {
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
		...options,
	});
	roots.push(root);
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
type TransportedRoot = ReturnType<typeof transportedRoot>;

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

describe('time-sliced universal transitions', () => {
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

	it('keeps the promises of a paused render that urgent work restarts', async () => {
		const requests: Deferred<string>[] = [];
		const request = () => {
			requests.push(deferred());
			return requests.at(-1)!.promise;
		};
		const Loader = defineUniversalComponent('object', () => {
			const source = useMemo(request, [], 'source');
			return [
				universalComponent('object', Value, { id: 'before', value: 0 }),
				universalComponent('object', Value, { id: 'between', value: 0 }),
				universalComponent('object', Reader, { id: 'data', source }),
			];
		});
		let open!: () => void;
		let relabel!: (label: string) => void;
		const App = defineUniversalComponent('object', () => {
			const [opened, setOpened] = useState(false, 'opened');
			const [label, setLabel] = useState('a', 'label');
			open = () => startTransition(() => setOpened(true));
			relabel = setLabel;
			return [node('label', label), opened ? universalComponent('object', Loader, {}) : null];
		});
		const harness = slicedRoot(1);
		harness.root.render(App, undefined);
		open();
		harness.flushMicrotasks();
		while (requests.length === 0) harness.flushTask();
		relabel('b');
		harness.flushTasks();
		requests[0].resolve('ready');
		await drainMicrotasks();
		harness.flushTasks();
		expect(values(harness.container)).toMatchObject({ label: 'b', data: 'ready' });
		expect(requests).toHaveLength(1);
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

	it.each([
		['useState', () => useState('open', 'menu')],
		['useLinkedState', () => useLinkedState('open', (source: string) => source, undefined, 'menu')],
	] as const)(
		'keeps a %s update equal to one that another transition, which then throws, has pending',
		async (_name, useMenu) => {
			const data = deferred<string>();
			let navigate!: () => void;
			let select!: () => void;
			const Page = defineUniversalComponent('object', (): UniversalRenderable => {
				use(data.promise);
				throw new Error('page failed');
			});
			const App = defineUniversalComponent('object', () => {
				const [menu, setMenu] = useMenu();
				const [page, setPage] = useState(false, 'page');
				const [item, setItem] = useState(1, 'item');
				navigate = () => {
					setMenu('closed');
					setPage(true);
				};
				select = () => {
					setMenu('closed');
					setItem(2);
				};
				return [
					node('menu', menu),
					node('item', item),
					page ? universalComponent('object', Page, {}) : null,
				];
			});
			const harness = slicedRoot(1, { onUncaughtError() {} });
			harness.root.render(App, undefined);
			startTransition(navigate);
			harness.flushTasks();
			data.resolve('ready');
			await drainMicrotasks();
			startTransition(select);
			// The first one's retry throws before the second is ready to render.
			flushUniversalSync(() => {});
			harness.flushTasks();
			expect(values(harness.container)).toEqual({ menu: 'closed', item: 2 });
		},
	);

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

	describe('the retry of a transition whose data has settled', () => {
		/**
		 * An app whose transition mounts rows that read a promise, so the transition
		 * suspends at the first of them and its retry renders them all. Rows read
		 * the promise the transition passes, or each creates its own with `create`.
		 */
		function readersScene(
			options: {
				create?: (id: string) => Promise<string>;
				onRow?: (id: string) => void;
			} = {},
		) {
			const mounts: string[] = [];
			let load!: (source: Source, count: number) => void;
			let relabel!: (label: string) => void;
			let retitle!: (title: string) => void;
			const Row = defineUniversalComponent('object', (props: { id: string; source: Source }) => {
				const id = useId('id');
				const source = useMemo(
					() => (props.source === 'create' ? options.create!(props.id) : props.source),
					[props.source, props.id],
					'source',
				);
				renders.push(props.id);
				options.onRow?.(props.id);
				useLayoutEffect(
					() => {
						mounts.push(props.id);
					},
					[],
					'mount',
				);
				return node(props.id, `${typeof source === 'string' ? source : use(source)} ${id}`);
			});
			const App = defineUniversalComponent('object', () => {
				const [data, setData] = useState({ source: 'cached' as Source, count: 1 }, 'data');
				const [label, setLabel] = useState('a', 'label');
				const [title, setTitle] = useState('a', 'title');
				const [pending, start] = useTransition('transition');
				load = (source, count) => start(() => setData({ source, count }));
				relabel = setLabel;
				retitle = setTitle;
				return [
					node('pending', pending),
					node('label', label),
					node('title', title),
					...Array.from({ length: data.count }, (_, index) =>
						universalComponent(
							'object',
							Row,
							{ id: `r${index}`, source: data.source },
							`r${index}`,
						),
					),
				];
			});
			return {
				App,
				mounts,
				load: (source: Source, count: number) => load(source, count),
				relabel: (label: string) => relabel(label),
				retitle: (title: string) => retitle(title),
			};
		}

		/** The rows' values, without the ids `useId` gave them. */
		function rows(container: ObjectHostContainer): string[] {
			return container.children
				.filter((child) => /^r\d/.test(child.props['id'] as string))
				.map((child) => String(child.props['value']).split(' ')[0]);
		}

		function times(count: number, value: string): string[] {
			return new Array(count).fill(value);
		}

		type Scene = ReturnType<typeof readersScene>;

		/**
		 * Suspends a transition to `count` rows, then settles its data, which leaves
		 * its retry waiting for a host task.
		 */
		async function settledTransition(
			harness: SlicedRoot | TransportedRoot,
			scene: Scene,
			count: number,
			data = deferred<string>(),
			source: Source = data.promise,
		): Promise<void> {
			await harness.root.renderAsync(scene.App, undefined);
			scene.load(source, count);
			await harness.flushTasks();
			expect(rows(harness.container)).toEqual(['cached']);
			renders.length = 0;
			scene.mounts.length = 0;
			data.resolve('ready');
			await drainMicrotasks();
			await harness.settle();
			expect(harness.tasks).toHaveLength(1);
		}

		/** A scene whose first row creates its promise; `created` counts how often. */
		function creatingScene(onRow: (id: string) => void = () => {}) {
			const data = deferred<string>();
			const counts = { created: 0 };
			const scene = readersScene({
				onRow,
				create(id) {
					if (id !== 'r0') return fulfilled('ready');
					counts.created++;
					return data.promise;
				},
			});
			return { scene, data, counts };
		}

		/** A cached function, and what another root's urgent render reads from it. */
		function sharedCache() {
			let version = 0;
			const read = cache(() => ++version);
			const Peer = defineUniversalComponent('object', () => node('peer', read()));
			const peer = slicedRoot(1);
			return {
				read,
				latest: () => version,
				readByPeer() {
					peer.root.render(Peer, undefined);
					return values(peer.container)['peer'];
				},
			};
		}

		/** Runs `scene` on an unsliced root, then on one that yields before nearly every owner. */
		async function retryComparison<T>(
			scene: (harness: SlicedRoot) => Promise<T>,
			options: Parameters<typeof slicedRoot>[1] = {},
		): Promise<{ unsliced: T; sliced: T }> {
			const results: T[] = [];
			for (const budgetUnits of [0, 1]) {
				renders.length = 0;
				const harness = slicedRoot(budgetUnits, options);
				results.push(await scene(harness));
				harness.root.unmount();
				clock!.uninstall();
				clock = null;
			}
			return { unsliced: results[0], sliced: results[1] };
		}

		it('yields between owners, publishing nothing until its last slice', async () => {
			const scene = readersScene();
			const harness = slicedRoot(1);
			await settledTransition(harness, scene, 20);
			harness.flushTask();
			expect(rows(harness.container)).toEqual(['cached']);
			expect(values(harness.container)).toMatchObject({ pending: true });
			expect(harness.tasks).toHaveLength(1);
			harness.flushTasks();
			expect(rows(harness.container)).toEqual(times(20, 'ready'));
			expect(values(harness.container)).toMatchObject({ pending: false });
		});

		it('renders and commits what an unsliced retry does', async () => {
			const { unsliced, sliced } = await retryComparison(async (harness) => {
				const scene = readersScene();
				await settledTransition(harness, scene, 6);
				return {
					tasks: harness.flushTasks(),
					renders: [...renders],
					mounts: scene.mounts,
					rows: rows(harness.container),
					idOrder: idOrder(harness.container),
				};
			});
			expect(unsliced.tasks).toBe(1);
			expect(sliced.tasks).toBeGreaterThan(1);
			expect({ ...sliced, tasks: 0 }).toEqual({ ...unsliced, tasks: 0 });
			expect(sliced.rows).toEqual(times(6, 'ready'));
			expect(sliced.mounts).toEqual(['r1', 'r2', 'r3', 'r4', 'r5']);
		});

		it('lets urgent work commit first, then commits without suspending again', async () => {
			const scene = readersScene();
			const harness = slicedRoot(1);
			await settledTransition(harness, scene, 6);
			harness.flushTask();
			scene.relabel('b');
			harness.flushMicrotasks();
			expect(values(harness.container)).toMatchObject({ pending: true, label: 'b' });
			expect(rows(harness.container)).toEqual(['cached']);
			harness.flushTasks();
			expect(values(harness.container)).toMatchObject({ pending: false, label: 'b' });
			expect(rows(harness.container)).toEqual(times(6, 'ready'));
			expect(scene.mounts).toEqual(['r1', 'r2', 'r3', 'r4', 'r5']);
		});

		it('finishes 5 seconds after it started when urgent work keeps restarting it, creating its data once', async () => {
			const { scene, data, counts } = creatingScene();
			const harness = slicedRoot(1);
			await settledTransition(harness, scene, 6, data, 'create');
			harness.flushTask();
			for (const label of ['b', 'c', 'd', 'e']) {
				await clock!.advance(1000);
				scene.relabel(label);
				harness.flushMicrotasks();
				harness.flushTask();
				expect(rows(harness.container)).toEqual(['cached']);
			}
			await clock!.advance(1000);
			scene.relabel('f');
			harness.flushMicrotasks();
			harness.flushTask();
			expect(rows(harness.container)).toEqual(times(6, 'ready'));
			expect(harness.tasks).toHaveLength(0);
			expect(counts.created).toBe(1);
		});

		it('counts its 5 seconds from when it starts, not from the render that suspended', async () => {
			const data = deferred<string>();
			const scene = readersScene();
			const harness = slicedRoot(1);
			harness.root.render(scene.App, undefined);
			scene.load(data.promise, 6);
			harness.flushTasks();
			await clock!.advance(6000);
			data.resolve('ready');
			await drainMicrotasks();
			harness.flushTask();
			expect(rows(harness.container)).toEqual(['cached']);
			await clock!.advance(5000);
			harness.flushTask();
			expect(rows(harness.container)).toEqual(times(6, 'ready'));
		});

		// As a waiting retry does. React also finishes the lanes it is rendering
		// before a transition that starts meanwhile.
		it('commits before a newer transition that starts while it is paused', async () => {
			const scene = readersScene();
			const harness = slicedRoot(1);
			await settledTransition(harness, scene, 3);
			harness.flushTask();
			expect(rows(harness.container)).toEqual(['cached']);
			startTransition(() => scene.relabel('b'));
			scene.load('newer', 2);
			harness.flushMicrotasks();
			const commits: string[] = [];
			while (harness.tasks.length > 0) {
				harness.flushTask();
				const shown = `${values(harness.container)['label']} ${rows(harness.container)}`;
				if (commits.at(-1) !== shown) commits.push(shown);
			}
			expect(commits).toEqual(['a ready,ready,ready', 'b newer,newer']);
			expect(values(harness.container)).toMatchObject({ pending: false });
		});

		it('reports a throw from a later slice once and settles the transition', async () => {
			const errors: string[] = [];
			const { unsliced, sliced } = await retryComparison(
				async (harness) => {
					errors.length = 0;
					let fail = true;
					const scene = readersScene({
						onRow(id) {
							if (id === 'r4' && fail) throw new Error('r4 failed');
						},
					});
					await settledTransition(harness, scene, 6);
					const tasks = harness.flushTasks();
					const afterThrow = {
						rows: rows(harness.container),
						pending: values(harness.container)['pending'],
					};
					fail = false;
					scene.load('later', 6);
					harness.flushTasks();
					return { tasks, errors: [...errors], afterThrow, rows: rows(harness.container) };
				},
				{ onUncaughtError: (error) => errors.push((error as Error).message) },
			);
			expect(sliced.tasks).toBeGreaterThan(unsliced.tasks);
			expect({ ...sliced, tasks: 0 }).toEqual({ ...unsliced, tasks: 0 });
			expect(sliced).toMatchObject({
				errors: ['r4 failed'],
				afterThrow: { rows: ['cached'], pending: false },
				rows: times(6, 'later'),
			});
		});

		describe.each([
			['a direct root', slicedRoot],
			['an asynchronous transport', transportedRoot],
		])('and a newer transition, on %s', (_name, createRoot) => {
			/** Runs `steps`, separated by commas, once the retry waits for its first task. */
			async function play(harness: SlicedRoot | TransportedRoot, scene: Scene, steps: string) {
				for (const step of steps.split(', ')) {
					if (step === 'slice') await harness.flushTask();
					else if (step === 'microtasks') await harness.settle();
					else if (step === 'urgent') scene.relabel('urgent');
					else startTransition(() => scene.retitle('newer'));
				}
			}

			const restarts = [
				['starts in an event that also updates urgently', 'slice, urgent, newer'],
				['was waiting when an urgent update restarted it', 'slice, newer, microtasks, urgent'],
				['starts after an urgent update restarted it', 'slice, urgent, microtasks, slice, newer'],
			];

			// React does too, except in the last case: there it finishes the restarted
			// render first.
			it.each(restarts)('commits with the one that %s', async (_when, steps) => {
				let requests = 0;
				const request = cache(() => ++requests);
				const scene = readersScene({
					onRow(id) {
						if (id === 'r0') request();
					},
				});
				const harness = createRoot(1);
				await settledTransition(harness, scene, 3);
				await play(harness, scene, steps);
				await harness.settle();
				const commits = ['a cached'];
				for (let task = 0; task < 40 && harness.tasks.length > 0; task++) {
					await harness.flushTask();
					const shown = `${values(harness.container)['title']} ${rows(harness.container)}`;
					if (commits.at(-1) !== shown) commits.push(shown);
				}
				expect(commits).toEqual(['a cached', 'newer ready,ready,ready']);
				expect(values(harness.container)).toMatchObject({ pending: false, label: 'urgent' });
				// Once for the content on screen, then once for the transition.
				expect(requests).toBe(2);
			});

			// A transition's first render that took both ends both too.
			it.each([
				['starts before its first slice', 'newer'],
				['starts while it is paused', 'slice, newer'],
				...restarts,
			])('ends the one that %s when it throws', async (_when, steps) => {
				const errors: string[] = [];
				const scene = readersScene({
					onRow(id) {
						if (id === 'r4') throw new Error('r4 failed');
					},
				});
				const harness = createRoot(1, {
					onUncaughtError: (error) => errors.push((error as Error).message),
				});
				await settledTransition(harness, scene, 6);
				await play(harness, scene, steps);
				await harness.flushTasks();
				expect(errors).toEqual(['r4 failed']);
				expect(rows(harness.container)).toEqual(['cached']);
				expect(values(harness.container)).toMatchObject({ pending: false, title: 'a' });
			});

			// Both set the label to 'both'.
			const whole = { label: 'both', title: 'newer' };
			it.each([
				['commits while the newer one waits', 'wait', whole],
				['throws while the newer one waits', 'wait', { label: 'a', title: 'a' }],
				['throws in the event that starts the newer one', 'drain', whole],
				["throws while the newer one's action runs", 'act', whole],
			])('applies all of the newer one or none when it %s', async (outcome, when, shown) => {
				const data = deferred<string>();
				const action = deferred<void>();
				const scene = readersScene({
					onRow(id) {
						if (id === 'r4' && outcome.startsWith('throws')) throw new Error('r4 failed');
					},
				});
				const harness = createRoot(1, { onUncaughtError() {} });
				await harness.root.renderAsync(scene.App, undefined);
				startTransition(() => {
					scene.relabel('both');
					scene.load(data.promise, 6);
				});
				await harness.flushTasks();
				data.resolve('ready');
				await drainMicrotasks();
				await harness.settle();
				await harness.flushTask();
				const update = () => {
					scene.relabel('both');
					scene.retitle('newer');
				};
				if (when === 'act') {
					startTransition(async () => {
						update();
						await action.promise;
					});
				} else startTransition(update);
				if (when === 'drain') {
					if (createRoot === slicedRoot) flushUniversalSync(() => {});
					else await harness.root.flushTransport();
				}
				await harness.flushTasks();
				action.resolve();
				await drainMicrotasks();
				await harness.flushTasks();
				expect(values(harness.container)).toMatchObject({ pending: false, ...shown });
			});
		});

		it('reveals a fallback whole after it suspends a second time', async () => {
			const loads = [deferred<string>(), deferred<string>()];
			let show!: () => void;
			const App = defineUniversalComponent('object', () => {
				const [shown, setShown] = useState(false, 'shown');
				show = () => setShown(true);
				return universalTry(
					() =>
						times(6, 'ready').map((source, index) =>
							universalComponent('object', Reader, {
								id: `r${index}`,
								source: shown ? (loads[index]?.promise ?? source) : 'cached',
							}),
						),
					() => node('fallback', 'loading'),
				);
			});
			const harness = slicedRoot(1);
			harness.root.render(App, undefined);
			startTransition(show);
			harness.flushTasks();
			show();
			// The urgent render commits the fallback, then the transition suspends again.
			harness.flushTasks();
			for (const load of loads) {
				expect(values(harness.container)).toEqual({ fallback: 'loading' });
				load.resolve('ready');
				await drainMicrotasks();
				harness.flushMicrotasks();
			}
			expect(rows(harness.container)).toEqual(times(6, 'ready'));
		});

		it('keeps the promises and cached results its slices created when urgent work restarts it', async () => {
			const loads = new Map<string, Deferred<string>[]>();
			const reads: string[] = [];
			const read = cache((id: string) => {
				reads.push(id);
				return 'row';
			});
			const create = (id: string) => {
				const load = deferred<string>();
				loads.set(id, [...(loads.get(id) ?? []), load]);
				return load.promise;
			};
			let grow!: () => void;
			let relabel!: (label: string) => void;
			const Loader = defineUniversalComponent('object', (props: { id: string }) => {
				const source = useMemo(() => create(props.id), [props.id], 'source');
				return [
					...Array.from({ length: 4 }, (_, index) =>
						universalComponent('object', Value, {
							id: `${props.id}.${index}`,
							value: read(props.id),
						}),
					),
					universalComponent('object', Reader, { id: props.id, source }),
				];
			});
			const App = defineUniversalComponent('object', () => {
				const [ids, setIds] = useState<string[]>([], 'ids');
				const [label, setLabel] = useState('a', 'label');
				grow = () => startTransition(() => setIds(['first', 'second', 'third']));
				relabel = setLabel;
				return [
					node('label', label),
					...ids.map((id) => universalComponent('object', Loader, { id }, id)),
				];
			});
			const harness = slicedRoot(1);
			harness.root.render(App, undefined);
			grow();
			harness.flushTasks();
			loads.get('first')![0].resolve('ready');
			await drainMicrotasks();
			harness.flushMicrotasks();
			/** Restarts the retry once it has rendered `id`. */
			const restartAfter = (id: string, label: string) => {
				renders.length = 0;
				while (!renders.includes(id)) harness.flushTask();
				relabel(label);
				harness.flushMicrotasks();
			};
			// The second loader has created its promise, and nothing has read it yet.
			restartAfter('second.1', 'b');
			restartAfter('second.1', 'c');
			harness.flushTasks();
			loads.get('second')![0].resolve('ready');
			await drainMicrotasks();
			harness.flushMicrotasks();
			// The next retry has not reached the second loader yet.
			restartAfter('first.1', 'd');
			harness.flushTasks();
			loads.get('third')![0].resolve('ready');
			await drainMicrotasks();
			harness.flushTasks();
			expect(values(harness.container)).toMatchObject({ second: 'ready', third: 'ready' });
			expect([...loads].map(([id, created]) => [id, created.length])).toEqual([
				['first', 1],
				['second', 1],
				['third', 1],
			]);
			expect(reads).toEqual(['first', 'second', 'third']);
		});

		/** Components to yield between. */
		const fillers = (count: number) =>
			Array.from({ length: count }, (_, index) =>
				universalComponent('object', Value, { id: `filler${index}`, value: 0 }, `filler${index}`),
			);

		it('keeps a promise that two of its components share when urgent work restarts it', async () => {
			const requests: Deferred<string>[] = [];
			let inFlight: Promise<string> | null = null;
			const load = () => {
				if (inFlight === null) {
					requests.push(deferred());
					inFlight = requests.at(-1)!.promise;
					void inFlight.then(() => (inFlight = null));
				}
				return inFlight;
			};
			const Header = defineUniversalComponent('object', () => {
				useMemo(load, [], 'user');
				return node('header', 'shown');
			});
			const Body = defineUniversalComponent('object', () =>
				universalComponent('object', Reader, { id: 'body', source: useMemo(load, [], 'user') }),
			);
			let open!: () => void;
			let relabel!: (label: string) => void;
			const App = defineUniversalComponent('object', () => {
				const [opened, setOpened] = useState(false, 'opened');
				const [label, setLabel] = useState('a', 'label');
				open = () => startTransition(() => setOpened(true));
				relabel = setLabel;
				return [
					node('label', label),
					...(opened
						? [
								universalComponent('object', Header, {}),
								...fillers(4),
								universalComponent('object', Body, {}),
							]
						: []),
				];
			});
			const harness = slicedRoot(1);
			harness.root.render(App, undefined);
			open();
			harness.flushTasks();
			requests[0].resolve('ready');
			await drainMicrotasks();
			harness.flushTask();
			relabel('b');
			harness.flushTasks();
			expect(values(harness.container)).toMatchObject({ label: 'b', body: 'ready' });
			expect(requests).toHaveLength(1);
		});

		it.each([
			['useMemo()', 'cache()'],
			['cache()', 'useMemo()'],
			['cache()', 'cache()'],
		])(
			'keeps its %s data when urgent work restarts it to show a fallback for %s data',
			async (main, side) => {
				const requests = new Map<string, Deferred<string>[]>();
				const request = (id: string) => {
					const load = deferred<string>();
					requests.set(id, [...(requests.get(id) ?? []), load]);
					return load.promise;
				};
				const cached = cache(request);
				const Loader = defineUniversalComponent('object', (props: { id: string; by: string }) => {
					const own = useMemo(() => props.by === 'useMemo()' && request(props.id), [], 'own');
					return universalComponent('object', Reads, { id: props.id, own });
				});
				const Reads = defineUniversalComponent(
					'object',
					(props: { id: string; own: Promise<string> | false }) =>
						node(props.id, use(props.own || cached(props.id))),
				);
				let open!: () => void;
				let openSide!: () => void;
				const App = defineUniversalComponent('object', () => {
					const [opened, setOpened] = useState(false, 'opened');
					const [sideOpened, setSideOpened] = useState(false, 'side');
					open = () => startTransition(() => setOpened(true));
					openSide = () => setSideOpened(true);
					return [
						sideOpened
							? universalTry(
									() => universalComponent('object', Loader, { id: 'side', by: side }),
									() => node('fallback', 'loading'),
								)
							: null,
						...(opened
							? [universalComponent('object', Loader, { id: 'main', by: main }), ...fillers(4)]
							: []),
					];
				});
				const harness = slicedRoot(1);
				harness.root.render(App, undefined);
				open();
				harness.flushTasks();
				requests.get('main')![0].resolve('ready');
				await drainMicrotasks();
				harness.flushTask();
				harness.flushTask();
				openSide();
				harness.flushMicrotasks();
				const sideRequests = requests.get('side')!.length;
				harness.flushTasks();
				expect(values(harness.container)).toMatchObject({ fallback: 'loading', main: 'ready' });
				expect(requests.get('main')).toHaveLength(1);
				expect(requests.get('side')).toHaveLength(sideRequests);
			},
		);

		it('keeps the latest of many promises when urgent work changed their dependencies', async () => {
			const gate = deferred<string>();
			const created: number[] = [];
			const create = (version: number) => {
				created.push(version);
				return fulfilled('ready');
			};
			let open!: () => void;
			let setVersion!: (version: number) => void;
			let relabel!: (label: string) => void;
			const Row = defineUniversalComponent('object', (props: { id: string; version: number }) => {
				const { version } = props;
				const first = useMemo(() => create(version), [version], 'first');
				const second = useMemo(() => create(version), [version], 'second');
				return node(props.id, use(first) && use(second));
			});
			const App = defineUniversalComponent('object', () => {
				const [opened, setOpened] = useState(false, 'opened');
				const [version, updateVersion] = useState(1, 'version');
				const [label, setLabel] = useState('a', 'label');
				open = () => startTransition(() => setOpened(true));
				setVersion = updateVersion;
				relabel = setLabel;
				return [
					node('label', label),
					...(opened
						? [
								...Array.from({ length: 40 }, (_, index) =>
									universalComponent('object', Row, { id: `r${index}`, version }, index),
								),
								universalComponent('object', Reader, { id: 'gate', source: gate.promise }),
							]
						: []),
				];
			});
			const harness = slicedRoot(1);
			harness.root.render(App, undefined);
			open();
			harness.flushTasks();
			expect(created).toHaveLength(80);
			gate.resolve('ready');
			await drainMicrotasks();
			harness.flushTask();
			setVersion(2);
			harness.flushMicrotasks();
			while (created.length < 120) harness.flushTask();
			relabel('b');
			harness.flushTasks();
			expect(rows(harness.container)).toEqual(times(40, 'ready'));
			expect(created.filter((version) => version === 2)).toHaveLength(80);
		});

		it('keeps the data its earlier slices read when a later one suspends', async () => {
			const { unsliced, sliced } = await retryComparison(async (harness) => {
				const created: string[] = [];
				const loads = new Map<string, Deferred<string>>();
				const scene = readersScene({
					create(id) {
						created.push(id);
						const load = deferred<string>();
						loads.set(id, load);
						return load.promise;
					},
				});
				harness.root.render(scene.App, undefined);
				scene.load('create', 4);
				harness.flushTasks();
				let retries = 0;
				while (values(harness.container)['pending'] === true && retries < 10) {
					retries++;
					expect(rows(harness.container)).toEqual(['cached']);
					for (const [id, load] of loads) load.resolve(id);
					await drainMicrotasks();
					harness.flushTasks();
				}
				return { created, retries, rows: rows(harness.container) };
			});
			expect(sliced).toEqual(unsliced);
			expect(sliced).toEqual({
				created: ['r0', 'r1', 'r2', 'r3'],
				retries: 4,
				rows: ['r0', 'r1', 'r2', 'r3'],
			});
		});

		it('settles its transition when the root unmounts between its slices', async () => {
			const scene = readersScene();
			const harness = slicedRoot(1);
			const observer = slicedRoot(1);
			const Pending = defineUniversalComponent('object', () => {
				const [pending] = useTransition('transition');
				return node('pending', pending);
			});
			observer.root.render(Pending, undefined);
			await settledTransition(harness, scene, 6);
			harness.flushTask();
			observer.flushTasks();
			expect(values(observer.container)).toEqual({ pending: true });
			harness.root.unmount();
			// It must not hold the retry's promises for as long as the root is kept.
			expect(harness.root).toMatchObject({ paused: null, restarted: null });
			harness.flushTasks();
			observer.flushTasks();
			expect(harness.container.children).toHaveLength(0);
			expect(scene.mounts).toEqual([]);
			expect(values(observer.container)).toEqual({ pending: false });
		});

		it.each([
			['flushUniversalSync()', flushUniversalSync],
			['act()', flushUniversalAct],
		])('finishes when %s drains it, without yielding', async (_name, drain) => {
			const scene = readersScene();
			const harness = slicedRoot(1);
			// More slices than a drain makes passes.
			await settledTransition(harness, scene, 300);
			harness.flushTask();
			drain(() => {});
			expect(rows(harness.container)).toEqual(times(300, 'ready'));
			expect(values(harness.container)).toMatchObject({ pending: false });
		});

		it('ends when the caller aborts the attempt a held root.render returned', async () => {
			const data = deferred<string>();
			const harness = slicedRoot(1);
			const observer = slicedRoot(1);
			const Pending = defineUniversalComponent('object', () =>
				node('pending', useTransition('transition')[0]),
			);
			const App = defineUniversalComponent('object', (props: { source: Source; count: number }) =>
				Array.from({ length: props.count }, (_, index) =>
					universalComponent('object', Reader, { id: `r${index}`, source: props.source }),
				),
			);
			observer.root.render(Pending, undefined);
			harness.root.render(App, { source: 'cached', count: 1 });
			let attempt!: ReturnType<typeof harness.root.render>;
			startTransition(() => {
				attempt = harness.root.render(App, { source: data.promise, count: 6 });
			});
			harness.flushTasks();
			data.resolve('ready');
			await drainMicrotasks();
			harness.flushTask();
			observer.flushTasks();
			expect(attempt.status).toBe('suspended');
			expect(values(observer.container)).toEqual({ pending: true });
			attempt.abort();
			harness.flushTasks();
			observer.flushTasks();
			expect(rows(harness.container)).toEqual(['cached']);
			expect(values(observer.container)).toEqual({ pending: false });
		});

		it('renders whole on the microtask when it reveals a fallback an urgent render committed', async () => {
			const data = deferred<string>();
			let setSource!: (source: Source) => void;
			const App = defineUniversalComponent('object', () => {
				const [source, set] = useState<Source>('cached', 'source');
				setSource = set;
				return universalTry(
					() =>
						Array.from({ length: 6 }, (_, index) =>
							universalComponent('object', Reader, { id: `r${index}`, source }),
						),
					() => node('fallback', 'loading'),
				);
			});
			const harness = slicedRoot(1);
			harness.root.render(App, undefined);
			startTransition(() => setSource(data.promise));
			harness.flushTasks();
			setSource(data.promise);
			// The urgent render commits the fallback; the transition, which suspends
			// again, takes over its reveal.
			harness.flushTasks();
			expect(values(harness.container)).toEqual({ fallback: 'loading' });
			data.resolve('ready');
			await drainMicrotasks();
			harness.flushMicrotasks();
			expect(Object.values(values(harness.container))).toEqual(times(6, 'ready'));
		});

		// Other roots share a pending root's cached results until it ends, or gives
		// up the render that read them.
		it.each([
			['it commits', 'ready', (harness: SlicedRoot) => harness.flushTasks()],
			[
				'urgent work restarts it',
				'cached',
				(harness: SlicedRoot, scene: Scene) => {
					scene.relabel('b');
					harness.flushMicrotasks();
				},
			],
			['a later slice throws', 'cached', (harness: SlicedRoot) => harness.flushTasks()],
			['its root unmounts', undefined, (harness: SlicedRoot) => harness.root.unmount()],
		] as const)('shares its cached results until %s', async (reason, shown, end) => {
			const { read, latest, readByPeer } = sharedCache();
			const scene = readersScene({
				onRow(id) {
					if (id === 'r0') read();
					if (id === 'r4' && reason === 'a later slice throws') throw new Error('r4 failed');
				},
			});
			const harness = slicedRoot(1, { onUncaughtError() {} });
			await settledTransition(harness, scene, 6);
			harness.flushTask();
			const shared = latest();
			expect(readByPeer()).toBe(shared);
			end(harness, scene);
			expect(rows(harness.container)[0]).toBe(shown);
			expect(readByPeer()).toBeGreaterThan(shared);
		});

		describe('on an asynchronous transport', () => {
			it('publishes one acknowledged batch after its last slice', async () => {
				const scene = readersScene();
				const harness = transportedRoot(1);
				await settledTransition(harness, scene, 6);
				const before = [...harness.log.batches];
				await harness.flushTask();
				expect(harness.log.batches).toEqual(before);
				expect(rows(harness.container)).toEqual(['cached']);
				await harness.flushTasks();
				expect(rows(harness.container)).toEqual(times(6, 'ready'));
				expect(scene.mounts).toEqual(['r1', 'r2', 'r3', 'r4', 'r5']);
				// The rows, then the pending flag's own update.
				expect(harness.log.batches).toHaveLength(before.length + 2);
				expect(harness.log.acknowledged).toEqual(harness.log.batches);
			});

			it('retries with its data when its batch is rejected before acknowledgement', async () => {
				const { scene, data, counts } = creatingScene();
				const harness = transportedRoot(1);
				await settledTransition(harness, scene, 6, data, 'create');
				const { created } = counts;
				harness.failNext();
				await harness.flushTask();
				expect(rows(harness.container)).toEqual(['cached']);
				await harness.flushTasks();
				expect(rows(harness.container)).toEqual(times(6, 'ready'));
				expect(values(harness.container)).toMatchObject({ pending: false });
				expect(counts.created).toBe(created);
				await expect(harness.root.flushTransport()).rejects.toThrow(
					'batch rejected before acknowledgement',
				);
			});

			it('starts over with its data and cached results when a teardown is rejected', async () => {
				const { read, latest, readByPeer } = sharedCache();
				const { scene, data, counts } = creatingScene((id) => id === 'r0' && read());
				const harness = transportedRoot(1);
				await settledTransition(harness, scene, 6, data, 'create');
				const { created } = counts;
				await harness.flushTask();
				const shared = latest();
				harness.failNext();
				await expect(harness.root.unmountAsync()).rejects.toThrow(
					'batch rejected before acknowledgement',
				);
				await harness.settle();
				expect(rows(harness.container)).toEqual(['cached']);
				expect(readByPeer()).toBe(shared);
				renders.length = 0;
				await harness.flushTasks();
				expect(rows(harness.container)).toEqual(times(6, 'ready'));
				expect(values(harness.container)).toMatchObject({ pending: false });
				expect(counts.created).toBe(created);
				expect(renders).toEqual(['r0', 'r1', 'r2', 'r3', 'r4', 'r5']);
			});

			it('lets urgent work that arrives as its task runs commit first', async () => {
				const scene = readersScene();
				const harness = transportedRoot(1);
				await settledTransition(harness, scene, 6);
				await harness.flushTask();
				expect(harness.tasks).toHaveLength(1);
				harness.tasks.shift()!();
				scene.relabel('b');
				await harness.settle();
				expect(values(harness.container)).toMatchObject({ pending: true, label: 'b' });
				expect(rows(harness.container)).toEqual(['cached']);
				await harness.flushTasks();
				expect(rows(harness.container)).toEqual(times(6, 'ready'));
				expect(harness.log.acknowledged).toEqual(harness.log.batches);
			});

			it('finishes when flushTransport() drains it, without yielding', async () => {
				const scene = readersScene();
				const harness = transportedRoot(1);
				await settledTransition(harness, scene, 150);
				await harness.flushTask();
				const { posted } = harness.log;
				await harness.root.flushTransport();
				expect(rows(harness.container)).toEqual(times(150, 'ready'));
				expect(harness.log.posted).toBe(posted);
			});
		});
	});
});
