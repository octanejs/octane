import { describe, expect, it } from 'vitest';
import {
	createContext,
	createObjectContainer,
	createObjectDriver,
	createUniversalRoot,
	defineUniversalComponent,
	flushUniversalSync,
	memo,
	startTransition,
	universalActivity,
	universalComponent,
	universalContext,
	universalPlan,
	universalProps,
	universalTry,
	universalValue,
	use,
	useCallback,
	useContext,
	useDeferredValue,
	useEffect,
	useLayoutEffect,
	useMemo,
	useReducer,
	useState,
	useTransition,
	type ObjectHostContainer,
	type ObjectHostInstance,
	type UniversalAsyncCommitTransport,
	type UniversalRenderable,
	type UniversalRootOptions,
} from '../src/universal.js';
import { CatchEffects, NestedCatchEffects } from './_fixtures/universal-catch-effects.object.tsrx';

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
	const promise = Promise.resolve(value) as Promise<T> & {
		status?: 'fulfilled';
		value?: T;
	};
	promise.status = 'fulfilled';
	promise.value = value;
	return promise;
}

async function drainMicrotasks(turns = 12): Promise<void> {
	for (let turn = 0; turn < turns; turn++) await Promise.resolve();
}

function hostTask(): Promise<void> {
	return new Promise((resolve) => {
		const channel = new MessageChannel();
		channel.port1.onmessage = () => {
			channel.port1.close();
			resolve();
		};
		channel.port2.postMessage(null);
	});
}

/** Drains microtasks and the host tasks transition renders wait for. */
async function settle(): Promise<void> {
	for (let round = 0; round < 3; round++) {
		await drainMicrotasks();
		await hostTask();
	}
	await drainMicrotasks();
}

function objectRoot() {
	const container = createObjectContainer();
	const root = createUniversalRoot(container, createObjectDriver());
	return { container, root };
}

function controlledObjectRoot() {
	const container = createObjectContainer();
	const scheduled: Array<() => void> = [];
	const tasks: Array<() => void> = [];
	const root = createUniversalRoot(container, createObjectDriver(), {
		scheduleMicrotask(callback) {
			scheduled.push(callback);
		},
		scheduleTask(callback) {
			tasks.push(callback);
		},
	});
	return {
		container,
		root,
		scheduled,
		tasks,
		flushNext() {
			const callback = scheduled.shift();
			if (callback === undefined) throw new Error('Expected scheduled universal work.');
			callback();
		},
		flushTask() {
			const callback = tasks.shift();
			if (callback === undefined) throw new Error('Expected a universal host task.');
			callback();
		},
		// Like a host: every microtask, then the next task.
		flushAll() {
			for (let count = 0; scheduled.length > 0 || tasks.length > 0; count++) {
				if (count === 50) throw new Error('Controlled universal scheduler did not stabilize.');
				(scheduled.length > 0 ? scheduled : tasks).shift()!();
			}
		},
	};
}

interface RootErrorCallbackOptions {
	onCaughtError?: (error: unknown) => void;
	onUncaughtError?: (error: unknown) => void;
}

function controlledTransportObjectRoot(
	rootOptions: UniversalRootOptions<ObjectHostContainer> = {},
) {
	const container = createObjectContainer();
	const objectDriver = createObjectDriver();
	const driver = {
		...objectDriver,
		capabilities: { ...objectDriver.capabilities, localHostCallbacks: false },
	};
	const scheduled: Array<() => void> = [];
	const tasks: Array<() => void> = [];
	let nextFailure: 'pre-ack' | 'post-ack' | null = null;
	let preAckObservation: Readonly<Record<string, unknown>> | null = null;
	let postAckObservation: Readonly<Record<string, unknown>> | null = null;
	const transport: UniversalAsyncCommitTransport<ObjectHostContainer> = {
		mode: 'async',
		prepareBatch(host, batch, identity) {
			const prepared = driver.prepareBatch(host, batch, {
				invokeLocalCallback() {
					throw new Error('The scheduling transport fixture has no local callbacks.');
				},
			});
			return {
				async apply(acknowledge) {
					const failure = nextFailure;
					nextFailure = null;
					if (failure === 'pre-ack') {
						preAckObservation = values(host);
						throw new Error('transition rejected before acknowledgement');
					}
					prepared.apply();
					acknowledge({ ...identity, type: 'ack' });
					if (failure === 'post-ack') {
						postAckObservation = values(host);
						throw new Error('transition fault after acknowledgement');
					}
				},
				afterAccept: prepared.afterAccept,
				abort: prepared.abort,
			};
		},
	};
	const root = createUniversalRoot(container, driver, {
		transport,
		scheduleMicrotask(callback) {
			scheduled.push(callback);
		},
		scheduleTask(callback) {
			tasks.push(callback);
		},
		...rootOptions,
	});
	return {
		container,
		root,
		scheduled,
		flushTask() {
			const callback = tasks.shift();
			if (callback === undefined) throw new Error('Expected a universal host task.');
			callback();
		},
		failNext(kind: 'pre-ack' | 'post-ack') {
			nextFailure = kind;
		},
		failureObservations() {
			return { preAck: preAckObservation, postAck: postAckObservation };
		},
		flushNext() {
			const callback = scheduled.shift();
			if (callback === undefined) throw new Error('Expected scheduled universal work.');
			callback();
		},
	};
}

const nodePlan = universalPlan('object', {
	kind: 'host',
	type: 'node',
	propsSlot: 0,
});

function node(id: string, value: unknown): UniversalRenderable {
	return universalValue(nodePlan, [
		universalProps([
			['set', 'id', id],
			['set', 'value', value],
		]),
	]);
}

function values(container: ObjectHostContainer): Readonly<Record<string, unknown>> {
	return Object.fromEntries(container.children.map((child) => [child.props.id, child.props.value]));
}

describe('universal transition scheduling', () => {
	it('publishes pending urgently and retains accepted content until a suspended transition resolves', async () => {
		const first = fulfilled('first');
		const second = deferred<string>();
		let begin!: () => void;
		const Scene = defineUniversalComponent('object', () => {
			const [resource, setResource] = useState<Promise<string>>(first, 'resource');
			const [pending, start] = useTransition('transition');
			begin = () => start(() => setResource(second.promise));
			return [
				node('pending', pending),
				universalTry(
					() => node('content', use(resource)),
					() => node('fallback', 'loading'),
				),
			];
		});
		const { container, root } = objectRoot();

		root.render(Scene, undefined);
		expect(values(container)).toEqual({ pending: false, content: 'first' });

		begin();
		await drainMicrotasks();
		expect(values(container)).toEqual({ pending: true, content: 'first' });
		await settle();
		expect(values(container)).toEqual({ pending: true, content: 'first' });

		second.resolve('second');
		await settle();
		expect(values(container)).toEqual({ pending: false, content: 'second' });
		root.unmount();
	});

	it('renders transition work in a later host task, after the urgent commit', async () => {
		let begin!: () => void;
		const Scene = defineUniversalComponent('object', () => {
			const [count, setCount] = useState(0, 'count');
			const [pending, start] = useTransition('transition');
			begin = () => start(() => setCount(1));
			return [node('pending', pending), node('count', count)];
		});
		const { container, root } = objectRoot();

		root.render(Scene, undefined);
		begin();
		await drainMicrotasks();
		// The pending commit lands on the microtask; the transition waits for a task.
		expect(values(container)).toEqual({ pending: true, count: 0 });
		await hostTask();
		await drainMicrotasks();
		expect(values(container)).toEqual({ pending: false, count: 1 });
		root.unmount();
	});

	describe('while transition work waits for its host task', () => {
		function transitionScene() {
			const scene = {
				begin(_value: number) {},
				bump() {},
				Scene: defineUniversalComponent('object', (props: { label?: string }) => {
					const [count, setCount] = useState(0, 'count');
					const [urgent, setUrgent] = useState(0, 'urgent');
					scene.begin = (value) => startTransition(() => setCount(value));
					scene.bump = () => setUrgent((value) => value + 1);
					return [node('label', props.label), node('urgent', urgent), node('count', count)];
				}),
			};
			return scene;
		}

		it('still renders it in its task after urgent work commits on the microtask flush', () => {
			const scene = transitionScene();
			const { container, root, flushNext, flushTask } = controlledObjectRoot();
			root.render(scene.Scene, { label: 'A' });
			scene.begin(1);
			flushNext(); // Promote the transition; its render waits for a host task.
			scene.bump();
			flushNext();
			expect(values(container)).toEqual({ label: 'A', urgent: 1, count: 0 });

			flushTask();
			expect(values(container)).toEqual({ label: 'A', urgent: 1, count: 1 });
			root.unmount();
		});

		it('commits only urgent work at the end of a discrete event', () => {
			const scene = transitionScene();
			const { container, root, flushNext, flushTask } = controlledObjectRoot();
			root.render(scene.Scene, { label: 'A' });
			scene.begin(1);
			flushNext(); // Promote the transition; its render waits for a host task.

			root.eventScope('discrete', () => {});
			expect(values(container)).toEqual({ label: 'A', urgent: 0, count: 0 });
			root.eventScope('discrete', () => scene.bump());
			expect(values(container)).toEqual({ label: 'A', urgent: 1, count: 0 });

			flushTask();
			expect(values(container)).toEqual({ label: 'A', urgent: 1, count: 1 });
			root.unmount();
		});

		it('keeps it off a microtask flush whose urgent work an explicit render took', () => {
			const scene = transitionScene();
			const { container, root, flushNext, flushTask } = controlledObjectRoot();
			root.render(scene.Scene, { label: 'A' });
			scene.begin(1);
			flushNext(); // Promote the transition; its render waits for a host task.
			scene.bump(); // Queues the urgent microtask flush.
			root.render(scene.Scene, { label: 'B' });
			expect(values(container)).toEqual({ label: 'B', urgent: 1, count: 0 });

			flushNext(); // That flush now finds only the waiting transition.
			expect(values(container)).toEqual({ label: 'B', urgent: 1, count: 0 });
			flushTask();
			expect(values(container)).toEqual({ label: 'B', urgent: 1, count: 1 });
			root.unmount();
		});

		it('renders it on a synchronous drain, and later work waits for a task of its own', () => {
			const scene = transitionScene();
			const { container, root, flushNext, flushTask } = controlledObjectRoot();
			root.render(scene.Scene, {});
			scene.begin(1);
			flushNext();
			flushUniversalSync(() => {});
			expect(values(container)).toMatchObject({ count: 1 });

			scene.begin(2);
			flushNext();
			flushTask(); // Posted before the drain: it renders nothing.
			expect(values(container)).toMatchObject({ count: 1 });
			flushTask();
			expect(values(container)).toMatchObject({ count: 2 });
			root.unmount();
		});
	});

	describe("when a suspended transition's data arrives", () => {
		async function settledTransition() {
			const first = fulfilled('first');
			const second = deferred<string>();
			let begin!: () => void;
			let bump!: () => void;
			const Scene = defineUniversalComponent('object', () => {
				const [resource, setResource] = useState<Promise<string>>(first, 'resource');
				const [urgent, setUrgent] = useState(0, 'urgent');
				const [pending, start] = useTransition('transition');
				begin = () => start(() => setResource(second.promise));
				bump = () => setUrgent((value) => value + 1);
				return [
					node('pending', pending),
					node('urgent', urgent),
					universalTry(
						() => node('content', use(resource)),
						() => node('fallback', 'loading'),
					),
				];
			});
			const { container, root } = objectRoot();
			root.render(Scene, undefined);
			begin();
			await settle(); // The transition render suspends, keeping the accepted content.
			second.resolve('second');
			await drainMicrotasks();
			// Its retry waits for a host task, as a transition render does.
			expect(values(container)).toEqual({ pending: true, urgent: 0, content: 'first' });
			return { container, root, bump };
		}

		it('renders the retry in a later host task', async () => {
			const { container, root } = await settledTransition();
			await hostTask();
			await drainMicrotasks();
			expect(values(container)).toEqual({ pending: false, urgent: 0, content: 'second' });
			root.unmount();
		});

		it('renders a waiting retry on a synchronous drain', async () => {
			const { container, root } = await settledTransition();
			flushUniversalSync(() => {});
			expect(values(container)).toEqual({ pending: false, urgent: 0, content: 'second' });
			root.unmount();
		});

		it('commits urgent work before the waiting retry', async () => {
			const { container, root, bump } = await settledTransition();
			bump();
			await drainMicrotasks();
			expect(values(container)).toEqual({ pending: true, urgent: 1, content: 'first' });
			await settle();
			expect(values(container)).toEqual({ pending: false, urgent: 1, content: 'second' });
			root.unmount();
		});

		it('keeps an urgent Suspense reveal on the microtask checkpoint', async () => {
			const resource = deferred<string>();
			const Scene = defineUniversalComponent('object', () =>
				universalTry(
					() => node('content', use(resource.promise)),
					() => node('fallback', 'loading'),
				),
			);
			const { container, root } = objectRoot();
			root.render(Scene, undefined);
			expect(values(container)).toEqual({ fallback: 'loading' });
			resource.resolve('ready');
			await drainMicrotasks();
			expect(values(container)).toEqual({ content: 'ready' });
			root.unmount();
		});

		it('keeps the microtask for a retry that took over a committed fallback', async () => {
			const first = fulfilled('first');
			const second = deferred<string>();
			let begin!: () => void;
			let swap!: () => void;
			const Scene = defineUniversalComponent('object', () => {
				const [resource, setResource] = useState<Promise<string>>(first, 'resource');
				const [, start] = useTransition('transition');
				begin = () => start(() => setResource(second.promise));
				swap = () => setResource(second.promise);
				return universalTry(
					() => node('content', use(resource)),
					() => node('fallback', 'loading'),
				);
			});
			const { container, root } = objectRoot();
			root.render(Scene, undefined);
			begin();
			await settle(); // The transition suspends, keeping the accepted content.
			swap();
			// The urgent render commits its fallback, and the requeued transition
			// suspends again, taking over the fallback's reveal.
			await settle();
			const shown = () =>
				Object.fromEntries(
					container.children
						.filter((host) => host.visible)
						.map((host) => [host.props.id, host.props.value]),
				);
			expect(shown()).toEqual({ fallback: 'loading' });
			second.resolve('second');
			await drainMicrotasks();
			expect(shown()).toEqual({ content: 'second' });
			root.unmount();
		});
	});

	it('lets an urgent update supersede suspended transition work and ignores its stale retry', async () => {
		const first = fulfilled('first');
		const second = deferred<string>();
		const third = fulfilled('third');
		let begin!: () => void;
		let supersede!: () => void;
		const Scene = defineUniversalComponent('object', () => {
			const [resource, setResource] = useState<Promise<string>>(first, 'resource');
			const [pending, start] = useTransition('transition');
			begin = () => start(() => setResource(second.promise));
			supersede = () => setResource(third);
			return [
				node('pending', pending),
				universalTry(
					() => node('content', use(resource)),
					() => node('fallback', 'loading'),
				),
			];
		});
		const { container, root } = objectRoot();

		root.render(Scene, undefined);
		begin();
		await settle();
		expect(values(container)).toEqual({ pending: true, content: 'first' });

		supersede();
		await settle();
		expect(values(container)).toEqual({ pending: false, content: 'third' });
		const acceptedCommits = container.commits.length;

		second.resolve('second');
		await settle();
		expect(values(container)).toEqual({ pending: false, content: 'third' });
		expect(container.commits).toHaveLength(acceptedCommits);
		root.unmount();
	});

	it('rebases a newer transition over an older suspended transition', async () => {
		const first = fulfilled('first');
		const second = deferred<string>();
		const third = fulfilled('third');
		let showSecond!: () => void;
		let showThird!: () => void;
		const Scene = defineUniversalComponent('object', () => {
			const [resource, setResource] = useState<Promise<string>>(first, 'resource');
			const [pending, start] = useTransition('transition');
			showSecond = () => start(() => setResource(second.promise));
			showThird = () => start(() => setResource(third));
			return [
				node('pending', pending),
				universalTry(
					() => node('content', use(resource)),
					() => node('fallback', 'loading'),
				),
			];
		});
		const { container, root, flushAll } = controlledObjectRoot();

		root.render(Scene, undefined);
		showSecond();
		flushAll();
		expect(values(container)).toEqual({ pending: true, content: 'first' });

		showThird();
		flushAll();
		expect(values(container)).toEqual({ pending: false, content: 'third' });
		const acceptedCommits = container.commits.length;

		second.resolve('second');
		await Promise.resolve();
		flushAll();
		expect(values(container)).toEqual({ pending: false, content: 'third' });
		expect(container.commits).toHaveLength(acceptedCommits);
		root.unmount();
	});

	it('keeps promoted transition work isolated when unrelated urgent work arrives', async () => {
		const first = fulfilled('first');
		const second = deferred<string>();
		let begin!: () => void;
		let updateUrgent!: () => void;
		const Scene = defineUniversalComponent('object', () => {
			const [resource, setResource] = useState<Promise<string>>(first, 'resource');
			const [urgent, setUrgent] = useState(0, 'urgent');
			const [pending, start] = useTransition('transition');
			begin = () => start(() => setResource(second.promise));
			updateUrgent = () => setUrgent((value) => value + 1);
			return [
				node('pending', pending),
				node('urgent', urgent),
				universalTry(
					() => node('content', use(resource)),
					() => node('fallback', 'loading'),
				),
			];
		});
		const { container, root, scheduled, tasks, flushNext, flushAll } = controlledObjectRoot();

		root.render(Scene, undefined);
		const acceptedContent = container.children[2];
		begin();
		flushNext(); // Publish the urgent pending signal.
		flushNext(); // Promote the staged transition; its render waits for a host task.
		expect(scheduled).toHaveLength(0);
		expect(tasks).toHaveLength(1);
		updateUrgent();
		flushNext(); // Urgent work still takes the microtask, and renders urgent-only.

		expect(values(container)).toEqual({ pending: true, urgent: 1, content: 'first' });
		expect(container.children).toHaveLength(3);
		expect(container.children[2]).toBe(acceptedContent);
		expect(acceptedContent.visible).toBe(true);
		expect(tasks.length).toBeGreaterThan(0);

		flushAll(); // The transition retry suspends without publishing a fallback.
		expect(values(container)).toEqual({ pending: true, urgent: 1, content: 'first' });
		expect(acceptedContent.visible).toBe(true);

		second.resolve('second');
		await Promise.resolve();
		flushAll();
		await Promise.resolve();
		flushAll();
		expect(values(container)).toEqual({ pending: false, urgent: 1, content: 'second' });
		root.unmount();
	});

	it('keeps an explicit root render urgent while transition work is queued', () => {
		const first = fulfilled('first');
		const second = deferred<string>();
		let begin!: () => void;
		const Scene = defineUniversalComponent('object', (props: { label: string }) => {
			const [resource, setResource] = useState<Promise<string>>(first, 'resource');
			const [pending, start] = useTransition('transition');
			begin = () => start(() => setResource(second.promise));
			return [
				node('pending', pending),
				node('label', props.label),
				universalTry(
					() => node('content', use(resource)),
					() => node('fallback', 'loading'),
				),
			];
		});
		const { container, root, tasks, flushNext } = controlledObjectRoot();

		root.render(Scene, { label: 'A' });
		begin();
		flushNext(); // Publish pending urgently.
		flushNext(); // Promote the transition, leaving its render queued.
		const attempt = root.render(Scene, { label: 'B' });

		expect(attempt.status).toBe('committed');
		expect(values(container)).toEqual({ pending: true, label: 'B', content: 'first' });
		expect(tasks.length).toBeGreaterThan(0);
		root.unmount();
	});

	it('rebases queued transition work onto a newer suspended explicit render', async () => {
		const first = fulfilled('A');
		const second = deferred<string>();
		let begin!: () => void;
		const Scene = defineUniversalComponent('object', (props: { resource: Promise<string> }) => {
			const [count, setCount] = useState(0, 'count');
			begin = () => startTransition(() => setCount(1));
			return [node('content', use(props.resource)), node('count', count)];
		});
		const { container, root, flushNext, flushAll } = controlledObjectRoot();

		root.render(Scene, { resource: first });
		begin();
		flushNext(); // Promote the transition, leaving its render queued.
		expect(root.render(Scene, { resource: second.promise }).status).toBe('suspended');
		flushAll(); // The transition retry must preserve the newer explicit props.

		second.resolve('B');
		await Promise.resolve();
		flushAll();
		await Promise.resolve();
		flushAll();
		expect(values(container)).toEqual({ content: 'B', count: 1 });
		root.unmount();
	});

	it('keeps newer suspended props when urgent state interrupts a transition retry', async () => {
		const first = fulfilled('A');
		const second = deferred<string>();
		let begin!: () => void;
		let markUrgent!: () => void;
		const Scene = defineUniversalComponent('object', (props: { resource: Promise<string> }) => {
			const [count, setCount] = useState(0, 'count');
			const [urgent, setUrgent] = useState(false, 'urgent');
			begin = () => startTransition(() => setCount(1));
			markUrgent = () => setUrgent(true);
			return [node('content', use(props.resource)), node('count', count), node('urgent', urgent)];
		});
		const { container, root, flushNext, flushAll } = controlledObjectRoot();

		root.render(Scene, { resource: first });
		begin();
		flushNext(); // Promote the transition, leaving its render queued.
		expect(root.render(Scene, { resource: second.promise }).status).toBe('suspended');
		flushAll(); // Replace the urgent suspension with a transition retry for the same props.

		markUrgent();
		flushAll();
		expect(values(container)).toEqual({ content: 'A', count: 0, urgent: false });

		second.resolve('B');
		await Promise.resolve();
		flushAll();
		await Promise.resolve();
		flushAll();
		expect(values(container)).toEqual({ content: 'B', count: 1, urgent: true });
		root.unmount();
	});

	it.each([undefined, null])(
		'retries a suspended root.render with %s as its props',
		async (none) => {
			const data = deferred<string>();
			let increment!: () => void;
			const Scene = defineUniversalComponent(
				'object',
				(props: { source: string } | null | undefined) => {
					const [count, setCount] = useState(0, 'count');
					increment = () => setCount(1);
					return node('content', `${props ? props.source : use(data.promise)} ${count}`);
				},
			);
			const { container, root, flushAll } = controlledObjectRoot();
			root.render(Scene, { source: 'old' });
			root.render(Scene, none);
			increment();
			flushAll();

			data.resolve('new');
			await drainMicrotasks();
			flushAll();
			expect(values(container)).toEqual({ content: 'new 1' });
			root.unmount();
		},
	);

	it('does not eager-bail an urgent value equal only to pending transition state', () => {
		const first = fulfilled('first');
		const second = deferred<string>();
		let begin!: () => void;
		let revealUrgently!: () => void;
		const Scene = defineUniversalComponent('object', () => {
			const [resource, setResource] = useState<Promise<string>>(first, 'resource');
			const [pending, start] = useTransition('transition');
			begin = () => start(() => setResource(second.promise));
			revealUrgently = () => setResource(second.promise);
			return [
				node('pending', pending),
				universalTry(
					() => node('content', use(resource)),
					() => node('fallback', 'loading'),
				),
			];
		});
		const { container, root, flushAll } = controlledObjectRoot();

		root.render(Scene, undefined);
		begin();
		flushAll();
		expect(values(container)).toEqual({ pending: true, content: 'first' });

		revealUrgently();
		flushAll();
		// The urgent update hid the content, so the transition waits for nothing.
		expect(values(container)).toEqual({
			pending: false,
			content: 'first',
			fallback: 'loading',
		});
		expect(container.children.find((child) => child.props.id === 'content')?.visible).toBe(false);
		expect(container.children.find((child) => child.props.id === 'fallback')?.visible).toBe(true);
		root.unmount();
	});

	it('commits a transition beside a panel that already shows its fallback', async () => {
		const first = fulfilled('first');
		const second = deferred<string>();
		const shown: string[] = [];
		let reload!: () => void;
		let navigate!: () => void;
		let setDraft!: (value: string) => void;
		const Panel = defineUniversalComponent(
			'object',
			(props: { resource: Promise<string>; label: string }) => {
				const [draft, updateDraft] = useState('empty', 'draft');
				setDraft = updateDraft;
				const text = `${use(props.resource)} ${props.label} ${draft}`;
				useLayoutEffect(() => void shown.push(text), [text], 'shown');
				return node('panel', text);
			},
		);
		const Scene = defineUniversalComponent('object', () => {
			const [resource, setResource] = useState<Promise<string>>(first, 'resource');
			const [label, setLabel] = useState('old', 'label');
			const [page, setPage] = useState('home', 'page');
			const [pending, start] = useTransition('transition');
			reload = () => setResource(second.promise);
			navigate = () =>
				start(() => {
					setPage('next');
					setLabel('new');
					setDraft('sent');
				});
			return [
				node('pending', pending),
				node('page', page),
				universalTry(
					() => universalComponent('object', Panel, { resource, label }),
					() => node('fallback', `loading ${label}`),
				),
			];
		});
		const { container, root } = objectRoot();

		root.render(Scene, undefined);
		reload();
		await settle();
		const panel = 'first old empty';
		const loading = { pending: false, page: 'home', panel, fallback: 'loading old' };
		expect(values(container)).toEqual(loading);

		navigate();
		await drainMicrotasks();
		expect(values(container)).toEqual({ ...loading, pending: true });
		await settle();
		expect(values(container)).toEqual({
			pending: false,
			page: 'next',
			panel,
			fallback: 'loading new',
		});

		second.resolve('second');
		await settle();
		expect(values(container)).toEqual({ pending: false, page: 'next', panel: 'second new sent' });
		expect(shown).toEqual([panel, 'second new sent']);
		root.unmount();
	});

	it('keeps content on screen that a transition suspends around a loading panel', async () => {
		const first = fulfilled('first');
		const inner = deferred<string>();
		const outer = deferred<string>();
		let reloadInner!: () => void;
		let begin!: () => void;
		const Scene = defineUniversalComponent('object', () => {
			const [innerResource, setInner] = useState<Promise<string>>(first, 'inner');
			const [outerResource, setOuter] = useState<Promise<string>>(first, 'outer');
			const [pending, start] = useTransition('transition');
			reloadInner = () => setInner(inner.promise);
			begin = () => start(() => setOuter(outer.promise));
			return [
				node('pending', pending),
				universalTry(
					() => [
						universalTry(
							() => node('inner', use(innerResource)),
							() => node('inner-fallback', 'loading'),
						),
						node('outer', use(outerResource)),
					],
					() => node('outer-fallback', 'loading'),
				),
			];
		});
		const { container, root } = objectRoot();

		root.render(Scene, undefined);
		reloadInner();
		begin();
		await settle();
		const accepted = { inner: 'first', 'inner-fallback': 'loading', outer: 'first' };
		expect(values(container)).toEqual({ ...accepted, pending: true });

		outer.resolve('second');
		await settle();
		expect(values(container)).toEqual({ ...accepted, outer: 'second', pending: false });
		root.unmount();
	});

	it('does not eager-bail an urgent value that must rebase a queued transition', () => {
		let begin!: () => void;
		let keepZero!: () => void;
		const Scene = defineUniversalComponent('object', () => {
			const [count, setCount] = useState(0, 'count');
			const [pending, start] = useTransition('transition');
			begin = () => start(() => setCount(1));
			keepZero = () => setCount(0);
			return [node('pending', pending), node('count', count)];
		});
		const { container, root, flushNext, flushAll } = controlledObjectRoot();

		root.render(Scene, undefined);
		begin();
		flushNext(); // Publish pending urgently.
		flushNext(); // Promote the transition, leaving its render queued.
		keepZero();
		flushAll();
		expect(values(container)).toEqual({ pending: false, count: 0 });
		root.unmount();
	});

	it('settles an inactive conditional transition without losing urgent rebase ordering', () => {
		let begin!: () => void;
		let addTen!: () => void;
		let hide!: () => void;
		let showAgain!: () => void;
		const Scene = defineUniversalComponent('object', () => {
			const [show, setShow] = useState(true, 'show');
			const [pending, start] = useTransition('transition');
			hide = () => setShow(false);
			showAgain = () => setShow(true);
			const output = [node('pending', pending), node('show', show)];
			if (show) {
				const [conditional, setConditional] = useState(0, 'conditional');
				begin = () => start(() => setConditional((value) => value + 1));
				addTen = () => setConditional((value) => value + 10);
				output.push(node('conditional', conditional));
			}
			return output;
		});
		const { container, root, scheduled, flushNext, flushAll } = controlledObjectRoot();

		root.render(Scene, undefined);
		begin();
		addTen();
		flushNext(); // Publish pending and the urgent update while skipping the transition lane.
		expect(values(container)).toEqual({ pending: true, show: true, conditional: 10 });

		hide();
		flushNext(); // Promote the transition behind the already-queued urgent hide.
		flushNext(); // Commit the hide without visiting the conditional hook.
		flushAll();
		expect(values(container)).toEqual({ pending: false, show: false });
		expect(scheduled).toHaveLength(0);

		showAgain();
		flushAll();
		expect(values(container)).toEqual({ pending: false, show: true, conditional: 11 });
		root.unmount();
	});

	it('preserves detached conditional rebases when a newer transition is canceled', () => {
		let beginFirst!: () => void;
		let setTen!: () => void;
		let hide!: () => void;
		let showAgain!: () => void;
		let cancelNewer!: () => void;
		let setConditional!: (value: number) => void;
		const Scene = defineUniversalComponent('object', () => {
			const [show, setShow] = useState(true, 'show');
			const [fail, setFail] = useState(false, 'fail');
			hide = () => setShow(false);
			showAgain = () => setShow(true);
			cancelNewer = () =>
				startTransition(() => {
					setConditional(100);
					setFail(true);
				});
			if (fail) throw new Error('cancel newer transition');
			const output = [node('show', show)];
			if (show) {
				const [conditional, updateConditional] = useState(0, 'conditional');
				setConditional = updateConditional;
				beginFirst = () => startTransition(() => updateConditional(1));
				setTen = () => updateConditional(10);
				output.push(node('conditional', conditional));
			}
			return output;
		});
		const { container, root, flushNext, flushAll } = controlledObjectRoot();

		root.render(Scene, undefined);
		beginFirst();
		setTen();
		flushNext(); // Promote behind the queued urgent update.
		flushNext(); // Publish 10 while retaining the older transition as a rebase lane.
		hide();
		flushNext(); // Hide urgently before the transition attempt.
		flushAll(); // Detach the inactive first transition without losing its ordering metadata.

		cancelNewer();
		expect(() => flushAll()).toThrow('cancel newer transition');
		showAgain();
		flushAll();
		expect(values(container)).toEqual({ show: true, conditional: 10 });
		root.unmount();
	});

	it('runs newly promoted transition updates inside hidden Activity trees', () => {
		let setHiddenCount!: (value: number) => void;
		let begin!: () => void;
		const Child = defineUniversalComponent('object', () => {
			const [count, setCount] = useState(0, 'count');
			setHiddenCount = setCount;
			return node('count', count);
		});
		const Scene = defineUniversalComponent('object', () => {
			const [pending, start] = useTransition('transition');
			begin = () => start(() => setHiddenCount(1));
			return [
				node('pending', pending),
				universalActivity('hidden', () => universalComponent('object', Child, universalProps([]))),
			];
		});
		const { container, root, scheduled, flushAll } = controlledObjectRoot();

		root.render(Scene, undefined);
		begin();
		flushAll();
		expect(values(container)).toEqual({ pending: false, count: 1 });
		expect(container.children.find((child) => child.props.id === 'count')?.visible).toBe(false);
		expect(scheduled).toHaveLength(0);
		root.unmount();
	});

	it('lets a first transition attempt reveal a Suspense-hidden owner', () => {
		const first = fulfilled('first');
		const second = deferred<string>();
		const third = fulfilled('third');
		let suspend!: () => void;
		let reveal!: () => void;
		let setResource!: (value: Promise<string>) => void;
		const Child = defineUniversalComponent('object', () => {
			const [resource, updateResource] = useState<Promise<string>>(first, 'resource');
			setResource = updateResource;
			return node('content', use(resource));
		});
		const Scene = defineUniversalComponent('object', () => {
			const [pending, start] = useTransition('transition');
			suspend = () => setResource(second.promise);
			reveal = () => start(() => setResource(third));
			return [
				node('pending', pending),
				universalTry(
					() => universalComponent('object', Child, universalProps([])),
					() => node('fallback', 'loading'),
				),
			];
		});
		const { container, root, scheduled, flushAll } = controlledObjectRoot();

		root.render(Scene, undefined);
		suspend();
		flushAll();
		expect(values(container)).toEqual({ pending: false, content: 'first', fallback: 'loading' });
		expect(container.children.find((child) => child.props.id === 'content')?.visible).toBe(false);

		reveal();
		flushAll();
		expect(values(container)).toEqual({ pending: false, content: 'third' });
		expect(scheduled).toHaveLength(0);
		root.unmount();
	});

	it('rebases later urgent reducer actions over an earlier transition action', () => {
		let begin!: () => void;
		let increment!: () => void;
		const Scene = defineUniversalComponent('object', () => {
			const [count, dispatch] = useReducer(
				(value: number, delta: number) => value + delta,
				0,
				'count',
			);
			const [pending, start] = useTransition('transition');
			begin = () => start(() => dispatch(10));
			increment = () => dispatch(1);
			return [node('pending', pending), node('count', count)];
		});
		const { container, root, flushNext, flushAll } = controlledObjectRoot();

		root.render(Scene, undefined);
		begin();
		flushNext();
		flushNext();
		increment();
		flushNext();
		expect(values(container)).toEqual({ pending: true, count: 1 });

		flushAll();
		expect(values(container)).toEqual({ pending: false, count: 11 });
		root.unmount();
	});

	it('retries an ordinary urgent update after async transport rejects before acknowledgement', async () => {
		let increment!: () => void;
		const Scene = defineUniversalComponent('object', () => {
			const [count, setCount] = useState(0, 'count');
			increment = () => setCount((value) => value + 1);
			return node('count', count);
		});
		const { container, root, failNext, failureObservations, flushNext } =
			controlledTransportObjectRoot();

		await root.renderAsync(Scene, undefined);
		increment();
		failNext('pre-ack');
		flushNext();
		await expect(root.flushTransport()).rejects.toThrow(
			'transition rejected before acknowledgement',
		);
		expect(failureObservations().preAck).toEqual({ count: 0 });
		expect(values(container)).toEqual({ count: 1 });
		await root.unmountAsync();
	});

	it('retries an initial suspended replay with its memo cache after pre-ACK rejection', async () => {
		const resource = deferred<string>();
		let creations = 0;
		const Scene = defineUniversalComponent('object', () => {
			const pending = useMemo(
				() => {
					creations++;
					return resource.promise;
				},
				[],
				'resource',
			);
			return node('content', use(pending));
		});
		const { container, root, failNext, flushNext } = controlledTransportObjectRoot();

		expect((await root.renderAsync(Scene, undefined)).status).toBe('suspended');
		expect(creations).toBe(1);
		resource.resolve('ready');
		await resource.promise;
		await Promise.resolve();
		failNext('pre-ack');
		flushNext();
		await expect(root.flushTransport()).rejects.toThrow(
			'transition rejected before acknowledgement',
		);
		expect(values(container)).toEqual({ content: 'ready' });
		expect(creations).toBe(1);
		await root.unmountAsync();
	});

	it('retries transition work after an async transport rejects before acknowledgement', async () => {
		let begin!: () => void;
		const Scene = defineUniversalComponent('object', () => {
			const [count, setCount] = useState(0, 'count');
			const [pending, start] = useTransition('transition');
			begin = () => start(() => setCount(1));
			return [node('pending', pending), node('count', count)];
		});
		const { container, root, failNext, failureObservations, flushNext, flushTask } =
			controlledTransportObjectRoot();

		await root.renderAsync(Scene, undefined);
		begin();
		flushNext();
		await root.flushTransport();
		expect(values(container)).toEqual({ pending: true, count: 0 });

		flushNext(); // Promote the transition.
		failNext('pre-ack');
		flushTask();
		await expect(root.flushTransport()).rejects.toThrow(
			'transition rejected before acknowledgement',
		);
		expect(failureObservations().preAck).toEqual({ pending: true, count: 0 });
		expect(values(container)).toEqual({ pending: false, count: 1 });
		await root.unmountAsync();
	});

	describe('after an async transport rejects before acknowledgement', () => {
		async function settledTransportTransition() {
			const first = fulfilled('first');
			const second = deferred<string>();
			let begin!: () => void;
			const Scene = defineUniversalComponent('object', () => {
				const [resource, setResource] = useState<Promise<string>>(first, 'resource');
				const [pending, start] = useTransition('transition');
				begin = () => start(() => setResource(second.promise));
				return [
					node('pending', pending),
					universalTry(
						() => node('content', use(resource)),
						() => node('fallback', 'loading'),
					),
				];
			});
			const harness = controlledTransportObjectRoot();
			await harness.root.renderAsync(Scene, undefined);
			begin();
			harness.flushNext();
			await harness.root.flushTransport();
			harness.flushNext(); // Promote the transition.
			harness.flushTask(); // Its render suspends.
			await harness.root.flushTransport();
			second.resolve('second');
			await drainMicrotasks();
			return harness;
		}

		it('keeps a settled transition retry in its host task after a rejected teardown', async () => {
			const { container, root, scheduled, failNext, flushNext, flushTask } =
				await settledTransportTransition();
			failNext('pre-ack');
			await expect(root.unmountAsync()).rejects.toThrow(
				'transition rejected before acknowledgement',
			);

			while (scheduled.length > 0) flushNext();
			await drainMicrotasks();
			expect(values(container)).toEqual({ pending: true, content: 'first' });
			flushTask();
			await root.flushTransport();
			expect(values(container)).toEqual({ pending: false, content: 'second' });
			await root.unmountAsync();
		});

		it('keeps a transition retry in its host task after its commit is rejected', async () => {
			const { container, root, scheduled, failNext, flushNext, flushTask } =
				await settledTransportTransition();
			failNext('pre-ack');
			flushTask(); // The retry renders; its commit is rejected.
			await drainMicrotasks();

			while (scheduled.length > 0) flushNext();
			await drainMicrotasks();
			expect(values(container)).toEqual({ pending: true, content: 'first' });
			flushTask();
			await expect(root.flushTransport()).rejects.toThrow(
				'transition rejected before acknowledgement',
			);
			expect(values(container)).toEqual({ pending: false, content: 'second' });
			await root.unmountAsync();
		});
	});

	it('keeps an acknowledged transition committed when its transport later faults', async () => {
		let begin!: () => void;
		const Scene = defineUniversalComponent('object', () => {
			const [count, setCount] = useState(0, 'count');
			const [pending, start] = useTransition('transition');
			begin = () => start(() => setCount(1));
			return [node('pending', pending), node('count', count)];
		});
		const { container, root, failNext, failureObservations, flushNext, flushTask } =
			controlledTransportObjectRoot();

		await root.renderAsync(Scene, undefined);
		begin();
		flushNext();
		await root.flushTransport();
		flushNext();
		failNext('post-ack');
		flushTask();
		await expect(root.flushTransport()).rejects.toThrow('transition fault after acknowledgement');
		expect(failureObservations().postAck).toEqual({ pending: true, count: 1 });
		expect(values(container)).toEqual({ pending: false, count: 1 });
		await root.unmountAsync();
	});

	it('settles suspended transition state when its root unmounts', async () => {
		const first = fulfilled('first');
		const second = deferred<string>();
		let begin!: () => void;
		const Scene = defineUniversalComponent('object', () => {
			const [resource, setResource] = useState<Promise<string>>(first, 'resource');
			const [pending, start] = useTransition('transition');
			begin = () => start(() => setResource(second.promise));
			return [
				node('pending', pending),
				universalTry(
					() => node('content', use(resource)),
					() => node('fallback', 'loading'),
				),
			];
		});
		const controlled = controlledObjectRoot();

		controlled.root.render(Scene, undefined);
		begin();
		controlled.flushAll();
		expect(values(controlled.container)).toEqual({ pending: true, content: 'first' });
		controlled.root.unmount();
		expect(controlled.container.children).toEqual([]);

		const Probe = defineUniversalComponent('object', () => {
			const [pending] = useTransition('transition');
			return node('pending', pending);
		});
		const probe = objectRoot();
		probe.root.render(Probe, undefined);
		expect(values(probe.container)).toEqual({ pending: false });

		second.resolve('second');
		await Promise.resolve();
		controlled.flushAll();
		expect(controlled.container.children).toEqual([]);
		probe.root.unmount();
	});

	it('settles staged transition state when its root unmounts before promotion', async () => {
		let begin!: () => void;
		const Scene = defineUniversalComponent('object', () => {
			const [count, setCount] = useState(0, 'count');
			const [pending, start] = useTransition('transition');
			begin = () => start(() => setCount(1));
			return [node('pending', pending), node('count', count)];
		});
		const controlled = controlledObjectRoot();

		controlled.root.render(Scene, undefined);
		begin();
		controlled.root.unmount();

		const Probe = defineUniversalComponent('object', () => {
			const [pending] = useTransition('transition');
			return node('pending', pending);
		});
		const probe = objectRoot();
		probe.root.render(Probe, undefined);
		expect(values(probe.container)).toEqual({ pending: false });

		controlled.flushAll();
		await drainMicrotasks();
		expect(controlled.container.children).toEqual([]);
		probe.root.unmount();
	});

	it('re-homes promotion when the first of multiple staged roots unmounts', () => {
		let updateFirst!: (value: number) => void;
		let updateSecond!: (value: number) => void;
		const First = defineUniversalComponent('object', () => {
			const [count, setCount] = useState(0, 'count');
			const [pending] = useTransition('transition');
			updateFirst = setCount;
			return [node('pending', pending), node('count', count)];
		});
		const Second = defineUniversalComponent('object', () => {
			const [count, setCount] = useState(0, 'count');
			const [pending] = useTransition('transition');
			updateSecond = setCount;
			return [node('pending', pending), node('count', count)];
		});
		const first = controlledObjectRoot();
		const second = controlledObjectRoot();
		first.root.render(First, undefined);
		second.root.render(Second, undefined);

		startTransition(() => {
			updateFirst(1);
			updateSecond(1);
		});
		first.root.unmount();
		second.flushAll();

		expect(values(second.container)).toEqual({ pending: false, count: 1 });
		second.root.unmount();
	});

	it('entangles async action updates and exposes the latest staged getter value', async () => {
		const gate = deferred<void>();
		let begin!: () => void;
		let latest!: () => number;
		const Scene = defineUniversalComponent('object', () => {
			const [count, setCount, getCount] = useState(0, 'count');
			const [pending, start] = useTransition('transition');
			latest = getCount;
			begin = () =>
				start(async () => {
					setCount((value) => value + 1);
					await gate.promise;
					setCount((value) => value + 1);
				});
			return [node('pending', pending), node('count', count)];
		});
		const { container, root } = objectRoot();

		root.render(Scene, undefined);
		begin();
		await drainMicrotasks();
		expect(values(container)).toEqual({ pending: true, count: 0 });
		expect(latest()).toBe(1);

		gate.resolve();
		await settle();
		expect(values(container)).toEqual({ pending: false, count: 2 });
		expect(latest()).toBe(2);
		root.unmount();
	});

	it('defers an initial preview and urgent prop changes into transition commits', async () => {
		const Scene = defineUniversalComponent('object', (props: { value: string }) =>
			node('value', useDeferredValue(props.value, 'preview', 'deferred')),
		);
		const { container, root } = objectRoot();

		root.render(Scene, { value: 'A' });
		expect(values(container)).toEqual({ value: 'preview' });
		await drainMicrotasks();
		// The deferred render waits for a host task of its own.
		expect(values(container)).toEqual({ value: 'preview' });
		await settle();
		expect(values(container)).toEqual({ value: 'A' });

		root.render(Scene, { value: 'B' });
		expect(values(container)).toEqual({ value: 'A' });
		await settle();
		expect(values(container)).toEqual({ value: 'B' });
		root.unmount();
	});

	it('ignores stale deferred retries when a newer value resolves first', async () => {
		const first = fulfilled('first');
		const second = deferred<string>();
		const third = fulfilled('third');
		const Scene = defineUniversalComponent('object', (props: { resource: Promise<string> }) => {
			const deferredResource = useDeferredValue(props.resource, 'deferred');
			const [pending] = useTransition('transition');
			return [
				node('pending', pending),
				universalTry(
					() => node('content', use(deferredResource)),
					() => node('fallback', 'loading'),
				),
			];
		});
		const { container, root, flushAll } = controlledObjectRoot();

		root.render(Scene, { resource: first });
		root.render(Scene, { resource: second.promise });
		expect(values(container)).toEqual({ pending: false, content: 'first' });
		flushAll();
		expect(values(container)).toEqual({ pending: true, content: 'first' });

		root.render(Scene, { resource: third });
		flushAll();
		expect(values(container)).toEqual({ pending: false, content: 'third' });
		const acceptedCommits = container.commits.length;

		second.resolve('second');
		await Promise.resolve();
		flushAll();
		expect(values(container)).toEqual({ pending: false, content: 'third' });
		expect(container.commits).toHaveLength(acceptedCommits);
		root.unmount();
	});

	it('keeps callback values isolated from suspended drafts and compares their dependencies', () => {
		const resource = deferred<string>();
		const initialResource = fulfilled('initial');
		const first = () => 'first';
		const next = () => 'next';
		const observed: Array<() => string> = [];
		const Scene = defineUniversalComponent(
			'object',
			(props: { callback: () => string; dependency: number; resource: Promise<string> }) => {
				const callback = useCallback(props.callback, [props.dependency], 'callback');
				observed.push(callback);
				return node('content', use(props.resource));
			},
		);
		const { container, root } = objectRoot();

		root.render(Scene, { callback: first, dependency: 0, resource: initialResource });
		expect(observed.at(-1)).toBe(first);
		root.render(Scene, { callback: next, dependency: 0, resource: initialResource });
		expect(observed.at(-1)).toBe(first);
		root.render(Scene, { callback: next, dependency: -0, resource: resource.promise });
		expect(observed.at(-1)).toBe(next);
		expect(values(container)).toEqual({ content: 'initial' });

		root.render(Scene, { callback: next, dependency: 0, resource: initialResource });
		expect(observed.at(-1)).toBe(first);
		expect(values(container)).toEqual({ content: 'initial' });
		root.unmount();
	});

	it('memoizes only while props, local updates, and observed context stay unchanged', async () => {
		const Theme = createContext('light');
		const effects: string[] = [];
		let renders = 0;
		let updateParent!: () => void;
		let updateTheme!: () => void;
		let updateChild!: () => void;
		const Child = memo(
			defineUniversalComponent('object', (props: { label: string }) => {
				renders++;
				const theme = useContext(Theme);
				const [count, setCount] = useState(0, 'count');
				updateChild = () => setCount((value) => value + 1);
				useLayoutEffect(
					() => {
						effects.push(`mount:${theme}:${count}`);
						return () => effects.push(`cleanup:${theme}:${count}`);
					},
					[theme, count],
					'effect',
				);
				return node('child', `${props.label}:${theme}:${count}`);
			}),
		);
		const Parent = defineUniversalComponent('object', () => {
			const [parent, setParent] = useState(0, 'parent');
			const [theme, setTheme] = useState('light', 'theme');
			updateParent = () => setParent((value) => value + 1);
			updateTheme = () => setTheme('dark');
			return universalContext(Theme, theme, [
				node('parent', parent),
				universalComponent('object', Child, universalProps([['set', 'label', 'stable']])),
			]);
		});
		const { container, root } = objectRoot();

		root.render(Parent, undefined);
		expect(renders).toBe(1);
		expect(values(container)).toEqual({ parent: 0, child: 'stable:light:0' });

		updateParent();
		await drainMicrotasks();
		expect(renders).toBe(1);
		expect(effects).toEqual(['mount:light:0']);

		updateTheme();
		await drainMicrotasks();
		expect(renders).toBe(2);
		expect(values(container)).toEqual({ parent: 1, child: 'stable:dark:0' });

		updateChild();
		await drainMicrotasks();
		expect(renders).toBe(3);
		expect(values(container)).toEqual({ parent: 1, child: 'stable:dark:1' });
		expect(effects).toEqual([
			'mount:light:0',
			'cleanup:light:0',
			'mount:dark:0',
			'cleanup:dark:0',
			'mount:dark:1',
		]);

		root.unmount();
		expect(effects.at(-1)).toBe('cleanup:dark:1');
	});

	it('keeps nested memo comparators isolated from one another', () => {
		const Base = defineUniversalComponent('object', (props: { value: string }) =>
			node('value', props.value),
		);
		const Inner = memo(Base, () => true);
		const Outer = memo(Inner, () => false);
		const { container, root } = objectRoot();

		root.render(Outer, { value: 'A' });
		root.render(Outer, { value: 'B' });
		expect(values(container)).toEqual({ value: 'A' });
		root.unmount();
	});

	it('propagates context dependencies through nested memo wrappers', () => {
		const Theme = createContext('light');
		let renders = 0;
		const Base = defineUniversalComponent('object', () => {
			renders++;
			return node('theme', useContext(Theme));
		});
		const Child = memo(memo(Base), () => true);
		const Parent = defineUniversalComponent('object', (props: { theme: string }) =>
			universalContext(Theme, props.theme, universalComponent('object', Child, universalProps([]))),
		);
		const { container, root } = objectRoot();

		root.render(Parent, { theme: 'light' });
		root.render(Parent, { theme: 'dark' });
		expect(values(container)).toEqual({ theme: 'dark' });
		expect(renders).toBe(2);
		root.unmount();
	});

	it('does not publish pending UI after a transition callback throws synchronously', () => {
		const Scene = defineUniversalComponent('object', () => {
			const [pending] = useTransition('transition');
			return node('pending', pending);
		});
		const { container, root, flushAll } = controlledObjectRoot();

		root.render(Scene, undefined);
		expect(() =>
			startTransition(() => {
				throw new Error('transition fault');
			}),
		).toThrow('transition fault');
		flushAll();
		expect(values(container)).toEqual({ pending: false });
		root.unmount();
	});

	it('settles promoted transition work when a coalesced urgent render throws', () => {
		let begin!: () => void;
		let fail!: () => void;
		const Scene = defineUniversalComponent('object', () => {
			const [count, setCount] = useState(0, 'count');
			const [bad, setBad] = useState(false, 'bad');
			const [pending, start] = useTransition('transition');
			begin = () => start(() => setCount(1));
			fail = () => setBad(true);
			if (bad) throw new Error('urgent render failed');
			return [node('pending', pending), node('count', count)];
		});
		const controlled = controlledObjectRoot();

		controlled.root.render(Scene, undefined);
		begin();
		controlled.flushNext(); // Publish pending urgently.
		controlled.flushNext(); // Promote transition work.
		fail();
		expect(() => controlled.flushNext()).toThrow('urgent render failed');

		const Probe = defineUniversalComponent('object', () => {
			const [pending] = useTransition('transition');
			return node('pending', pending);
		});
		const probe = objectRoot();
		probe.root.render(Probe, undefined);
		expect(values(probe.container)).toEqual({ pending: false });
		controlled.root.unmount();
		probe.root.unmount();
	});

	describe.each(['synchronous', 'asynchronous'] as const)(
		'a fallback beside a suspended transition, on a root with a %s host',
		(host) => {
			// A panel shows its fallback. A transition then waits for `pages`, and throws.
			async function waitingPanel(pages: readonly Deferred<string>[]) {
				const data = deferred<string>();
				const error = new Error('page failed');
				const errors: unknown[] = [];
				const handles = { open() {}, navigate() {}, increment() {}, requests: 0 };
				const Content = defineUniversalComponent('object', () => {
					const request = useMemo(
						() => {
							handles.requests++;
							return data.promise.then((value) => value);
						},
						[],
						'request',
					);
					return node('panel', use(request));
				});
				const Panel = defineUniversalComponent('object', () => {
					const [open, setOpen] = useState(false, 'open');
					handles.open = () => setOpen(true);
					if (!open) return null;
					return universalTry(
						() => universalComponent('object', Content, {}),
						() => node('panel', 'loading'),
					);
				});
				const Page = defineUniversalComponent('object', () => {
					const [next, setNext] = useState(false, 'next');
					handles.navigate = () => startTransition(() => setNext(true));
					if (!next) return node('page', 'home');
					for (const page of pages) use(page.promise);
					throw error;
				});
				const Counter = defineUniversalComponent('object', () => {
					const [count, setCount] = useState(0, 'count');
					handles.increment = () => setCount(1);
					return node('count', count);
				});
				const Scene = defineUniversalComponent('object', () =>
					[Panel, Page, Counter].map((child) => universalComponent('object', child, {})),
				);
				const options = { onUncaughtError: (thrown: unknown) => void errors.push(thrown) };
				const container = createObjectContainer();
				const mounted =
					host === 'synchronous'
						? { container, root: createUniversalRoot(container, createObjectDriver(), options) }
						: controlledTransportObjectRoot({
								...options,
								scheduleMicrotask: queueMicrotask,
								scheduleTask: (callback) => void hostTask().then(callback),
							});
				await mounted.root.renderAsync(Scene, undefined);
				handles.open();
				await settle();
				handles.navigate();
				await settle();
				expect(values(mounted.container)).toEqual({ panel: 'loading', page: 'home', count: 0 });
				handles.requests = 0;
				return { ...mounted, data, error, errors, handles };
			}

			it.each([
				['throws', 1],
				['suspends again and then throws', 2],
			] as const)('loads when the retry of the transition %s', async (_case, count) => {
				const pages = Array.from({ length: count }, () => deferred<string>());
				const { container, root, data, error, errors, handles } = await waitingPanel(pages);
				for (const page of pages) {
					page.resolve('ready');
					await settle();
				}
				expect(errors).toEqual([error]);

				data.resolve('ready');
				await settle();
				expect(values(container)).toEqual({ panel: 'ready', page: 'home', count: 0 });
				expect(handles.requests).toBe(0);
				await root.unmountAsync();
			});

			it('loads when an urgent update replaces that retry before it throws', async () => {
				const page = deferred<string>();
				const { container, root, data, error, errors, handles } = await waitingPanel([page]);
				page.resolve('ready');
				handles.increment();
				await settle();
				expect(errors).toEqual([error]);

				data.resolve('ready');
				await settle();
				expect(values(container)).toEqual({ panel: 'ready', page: 'home', count: 1 });
				expect(handles.requests).toBe(0);
				await root.unmountAsync();
			});
		},
	);

	it('reads an async transition thenable once and unwinds a throwing then method', async () => {
		let reads = 0;
		const accessorThenable = {
			get then() {
				reads++;
				return reads === 1 ? (resolve: () => void) => resolve() : undefined;
			},
		};
		startTransition(() => accessorThenable as any);
		await drainMicrotasks();
		expect(reads).toBe(1);

		expect(() =>
			startTransition(
				() =>
					({
						then() {
							throw new Error('then invocation failed');
						},
					}) as any,
			),
		).toThrow('then invocation failed');
		await drainMicrotasks();

		const Probe = defineUniversalComponent('object', () => {
			const [pending] = useTransition('transition');
			return node('pending', pending);
		});
		const probe = objectRoot();
		probe.root.render(Probe, undefined);
		expect(values(probe.container)).toEqual({ pending: false });
		probe.root.unmount();
	});

	it('settles a transition with no state work without leaving subscribers pending', async () => {
		let begin!: () => void;
		const Scene = defineUniversalComponent('object', () => {
			const [pending] = useTransition('transition');
			begin = () => startTransition(() => {});
			return node('pending', pending);
		});
		const { container, root } = objectRoot();

		root.render(Scene, undefined);
		begin();
		await drainMicrotasks();
		expect(values(container)).toEqual({ pending: false });
		root.unmount();
	});
});

// React 19 parity for universal roots: createUniversalRoot accepts onCaughtError
// and onUncaughtError, mirroring the DOM runtime's createRoot options. The
// callbacks replace or accompany reports only — recovery, retry, and committed
// content stay exactly as without the options.
describe('universal root error callbacks', () => {
	function errorCallbackRoot(rootOptions: RootErrorCallbackOptions = {}) {
		const container = createObjectContainer();
		const scheduled: Array<() => void> = [];
		const root = createUniversalRoot(container, createObjectDriver(), {
			scheduleMicrotask(callback) {
				scheduled.push(callback);
			},
			...rootOptions,
		});
		return {
			container,
			root,
			flushTurns(turns = 20) {
				for (let count = 0; scheduled.length > 0 && count < turns; count++) scheduled.shift()!();
			},
			flushNext() {
				const callback = scheduled.shift();
				if (callback === undefined) throw new Error('Expected scheduled universal work.');
				callback();
			},
			flushAll() {
				for (let count = 0; scheduled.length > 0; count++) {
					if (count === 50) throw new Error('Controlled universal scheduler did not stabilize.');
					scheduled.shift()!();
				}
			},
		};
	}

	function failableScene() {
		const handles = { fail: () => {}, recover: () => {} };
		const Scene = defineUniversalComponent('object', () => {
			const [bad, setBad] = useState(false, 'bad');
			handles.fail = () => setBad(true);
			handles.recover = () => setBad(false);
			if (bad) throw new Error('scheduled render failed');
			return node('content', 'ready');
		});
		return { Scene, handles };
	}

	function findHost(
		parent: { children: readonly ObjectHostInstance[] },
		type: string,
	): ObjectHostInstance | undefined {
		for (const child of parent.children) {
			if (child.type === type) return child;
			const nested = findHost(child, type);
			if (nested !== undefined) return nested;
		}
	}

	function catchEffectsRoot() {
		const caught: string[] = [];
		const uncaught: string[] = [];
		const lifecycle: string[] = [];
		const mounted = errorCallbackRoot({
			onCaughtError: (error) => caught.push(String(error)),
			onUncaughtError: (error) => uncaught.push(String(error)),
		});
		return {
			...mounted,
			caught,
			uncaught,
			log: (entry: string) => lifecycle.push(entry),
			cleanup() {
				mounted.root.unmount();
				mounted.flushAll();
				expect(mounted.container.children).toEqual([]);
				expect(
					lifecycle
						.filter((entry) => entry.startsWith('cleanup:'))
						.map((entry) => entry.slice(8))
						.sort(),
				).toEqual(
					lifecycle
						.filter((entry) => entry.startsWith('mount:'))
						.map((entry) => entry.slice(6))
						.sort(),
				);
			},
		};
	}

	it.each(['layout', 'passive', 'render'] as const)(
		'routes a catch fallback %s error to its enclosing boundary',
		(fallbackMode) => {
			const run = catchEffectsRoot();
			try {
				run.root.render(NestedCatchEffects, { bodyMode: 'render', fallbackMode, log: run.log });
				run.flushTurns();
				expect(findHost(run.container, 'outer-fallback')?.props.error).toBe('Error: fallback');
				expect(findHost(run.container, 'inner-fallback')).toBeUndefined();
				expect(run.caught).toEqual(['Error: primary', 'Error: fallback']);
				expect(run.uncaught).toEqual([]);
				run.flushAll();
				expect(run.caught).toEqual(['Error: primary', 'Error: fallback']);
			} finally {
				run.cleanup();
			}
		},
	);

	it.each(['layout', 'passive'] as const)(
		'still catches a %s error in the normal body locally',
		(bodyMode) => {
			const run = catchEffectsRoot();
			try {
				run.root.render(NestedCatchEffects, { bodyMode, fallbackMode: 'none', log: run.log });
				run.flushAll();
				expect(findHost(run.container, 'inner-fallback')?.props.error).toBe('Error: primary');
				expect(findHost(run.container, 'outer-fallback')).toBeUndefined();
				expect(run.caught).toEqual(['Error: primary']);
				expect(run.uncaught).toEqual([]);
			} finally {
				run.cleanup();
			}
		},
	);

	it.each(['layout', 'passive'] as const)(
		'reports an uncaught fallback %s error without re-entering its own catch',
		(fallbackMode) => {
			const run = catchEffectsRoot();
			try {
				run.root.render(CatchEffects, { bodyMode: 'render', fallbackMode, log: run.log });
				run.flushTurns();
				expect(run.caught).toEqual(['Error: primary']);
				expect(run.uncaught).toEqual(['Error: fallback']);
				run.flushAll();
				expect(run.uncaught).toEqual(['Error: fallback']);
			} finally {
				run.cleanup();
			}
		},
	);

	it.each(['layout', 'passive'] as const)(
		'keeps sibling body %s errors in the same boundary before its fallback commits',
		(bodyMode) => {
			const run = catchEffectsRoot();
			try {
				run.root.render(NestedCatchEffects, {
					bodyMode,
					fallbackMode: 'none',
					sibling: true,
					log: run.log,
				});
				run.flushAll();
				expect(findHost(run.container, 'inner-fallback')?.props.error).toBe('Error: sibling');
				expect(findHost(run.container, 'outer-fallback')).toBeUndefined();
				expect(run.caught).toEqual(['Error: primary', 'Error: sibling']);
				expect(run.uncaught).toEqual([]);
			} finally {
				run.cleanup();
			}
		},
	);

	it.each(['layout-cleanup', 'passive-cleanup'] as const)(
		'routes a catch fallback %s error to its enclosing boundary',
		(fallbackMode) => {
			const run = catchEffectsRoot();
			try {
				run.root.render(NestedCatchEffects, { bodyMode: 'render', fallbackMode, log: run.log });
				run.flushAll();
				expect(findHost(run.container, 'inner-fallback')?.props.error).toBe('Error: primary');
				run.root.render(NestedCatchEffects, {
					bodyMode: 'render',
					fallbackMode: 'none',
					log: run.log,
				});
				run.flushTurns();
				expect(findHost(run.container, 'outer-fallback')?.props.error).toBe('Error: fallback');
				expect(findHost(run.container, 'inner-fallback')).toBeUndefined();
				expect(run.caught).toEqual(['Error: primary', 'Error: fallback']);
				expect(run.uncaught).toEqual([]);
				run.flushAll();
				expect(run.caught).toEqual(['Error: primary', 'Error: fallback']);
			} finally {
				run.cleanup();
			}
		},
	);

	it.each(['layout-cleanup', 'passive-cleanup'] as const)(
		'still catches a %s error in the normal body locally',
		(bodyMode) => {
			const run = catchEffectsRoot();
			try {
				run.root.render(NestedCatchEffects, { bodyMode, fallbackMode: 'none', log: run.log });
				run.flushAll();
				run.root.render(NestedCatchEffects, {
					bodyMode: 'none',
					fallbackMode: 'none',
					log: run.log,
				});
				run.flushAll();
				expect(findHost(run.container, 'inner-fallback')?.props.error).toBe('Error: primary');
				expect(findHost(run.container, 'outer-fallback')).toBeUndefined();
				expect(run.caught).toEqual(['Error: primary']);
				expect(run.uncaught).toEqual([]);
			} finally {
				run.cleanup();
			}
		},
	);

	it('recovers through the public catch reset after a body effect error', () => {
		const run = catchEffectsRoot();
		try {
			run.root.render(NestedCatchEffects, {
				bodyMode: 'passive',
				fallbackMode: 'none',
				log: run.log,
			});
			run.flushAll();
			const fallback = findHost(run.container, 'inner-fallback')!;
			expect(fallback.props.error).toBe('Error: primary');
			run.root.render(NestedCatchEffects, { bodyMode: 'none', fallbackMode: 'none', log: run.log });
			run.container.dispatchEvent(fallback, 'press', undefined);
			run.flushAll();
			expect(findHost(run.container, 'inner-fallback')).toBeUndefined();
			expect(findHost(run.container, 'content')?.props.name).toBe('primary');
			expect(run.caught).toEqual(['Error: primary']);
			expect(run.uncaught).toEqual([]);
		} finally {
			run.cleanup();
		}
	});

	it('onUncaughtError consumes an unhandled scheduled render error and keeps the root recoverable', () => {
		const errors: unknown[] = [];
		const { Scene, handles } = failableScene();
		const { container, root, flushAll } = errorCallbackRoot({
			onUncaughtError: (error) => errors.push(error),
		});

		root.render(Scene, undefined);
		expect(values(container)).toEqual({ content: 'ready' });

		handles.fail();
		expect(flushAll).not.toThrow();
		expect(errors).toHaveLength(1);
		expect(errors[0]).toMatchObject({ message: 'scheduled render failed' });
		// The failed attempt is discarded exactly as without the option: committed
		// content survives and the root stays live for later updates.
		expect(values(container)).toEqual({ content: 'ready' });

		handles.recover();
		flushAll();
		expect(errors).toHaveLength(1);
		expect(values(container)).toEqual({ content: 'ready' });
		root.unmount();
	});

	it('an unhandled scheduled render error still rethrows from the scheduled flush by default', () => {
		const { Scene, handles } = failableScene();
		const { container, root, flushNext } = errorCallbackRoot();

		root.render(Scene, undefined);
		handles.fail();
		expect(() => flushNext()).toThrow('scheduled render failed');
		expect(values(container)).toEqual({ content: 'ready' });
		root.unmount();
	});

	it('a direct render() call still throws an unhandled render error to its caller', () => {
		const errors: unknown[] = [];
		const Bad = defineUniversalComponent('object', (): UniversalRenderable => {
			throw new Error('mount render failed');
		});
		const { root } = errorCallbackRoot({
			onUncaughtError: (error) => errors.push(error),
		});

		// The thrown attempt is render()/prepare()'s documented result channel, so
		// a direct caller keeps observing it even with onUncaughtError registered.
		expect(() => root.render(Bad, undefined)).toThrow('mount render failed');
		expect(errors).toEqual([]);
		root.unmount();
	});

	it('onCaughtError reports a render error a universalTry catch arm claims, once per claim', () => {
		const caught: unknown[] = [];
		const uncaught: unknown[] = [];
		const Boundary = defineUniversalComponent('object', () =>
			universalTry(
				(): UniversalRenderable => {
					throw new Error('boundary render failed');
				},
				null,
				(error) => node('caught', (error as Error).message),
			),
		);
		const { container, root } = errorCallbackRoot({
			onCaughtError: (error) => caught.push(error),
			onUncaughtError: (error) => uncaught.push(error),
		});

		root.render(Boundary, undefined);
		expect(values(container)).toEqual({ caught: 'boundary render failed' });
		expect(caught).toHaveLength(1);
		expect(caught[0]).toMatchObject({ message: 'boundary render failed' });
		expect(uncaught).toEqual([]);

		// Re-rendering while the claimed error is still active replays the catch
		// arm without a second report.
		root.render(Boundary, undefined);
		expect(values(container)).toEqual({ caught: 'boundary render failed' });
		expect(caught).toHaveLength(1);
		root.unmount();
	});

	it('onCaughtError reports an effect error a universalTry catch arm claims', async () => {
		const caught: unknown[] = [];
		const uncaught: unknown[] = [];
		const Boundary = defineUniversalComponent('object', () =>
			universalTry(
				() => {
					useEffect(
						() => {
							throw new Error('effect failed');
						},
						[],
						'failing-effect',
					);
					return node('content', 'ready');
				},
				null,
				(error) => node('caught', (error as Error).message),
			),
		);
		const container = createObjectContainer();
		const root = createUniversalRoot(container, createObjectDriver(), {
			onCaughtError: (error) => caught.push(error),
			onUncaughtError: (error) => uncaught.push(error),
		});

		root.render(Boundary, undefined);
		expect(values(container)).toEqual({ content: 'ready' });
		await drainMicrotasks();
		expect(values(container)).toEqual({ caught: 'effect failed' });
		expect(caught).toHaveLength(1);
		expect(caught[0]).toMatchObject({ message: 'effect failed' });
		expect(uncaught).toEqual([]);
		root.unmount();
	});

	it('onUncaughtError consumes an unrouted effect error from the passive flush', () => {
		const errors: unknown[] = [];
		const Scene = defineUniversalComponent('object', () => {
			useEffect(
				() => {
					throw new Error('effect failed');
				},
				[],
				'exploding-effect',
			);
			return node('content', 'ready');
		});
		const { container, root, flushAll } = errorCallbackRoot({
			onUncaughtError: (error) => errors.push(error),
		});

		root.render(Scene, undefined);
		expect(flushAll).not.toThrow();
		expect(errors).toHaveLength(1);
		expect(errors[0]).toMatchObject({ message: 'effect failed' });
		expect(values(container)).toEqual({ content: 'ready' });
		root.unmount();
	});

	it('an unrouted effect error still rethrows from the passive flush by default', () => {
		const Scene = defineUniversalComponent('object', () => {
			useEffect(
				() => {
					throw new Error('effect failed');
				},
				[],
				'exploding-effect',
			);
			return node('content', 'ready');
		});
		const { container, root, flushNext } = errorCallbackRoot();

		root.render(Scene, undefined);
		expect(() => flushNext()).toThrow('effect failed');
		expect(values(container)).toEqual({ content: 'ready' });
		root.unmount();
	});

	function failOnResumeScene() {
		const gate = deferred<string>();
		const handles = { failOnResume: false };
		const Scene = defineUniversalComponent('object', () => {
			const value = use(gate.promise);
			if (handles.failOnResume) throw new Error('replay render failed');
			return node('content', value);
		});
		return { Scene, gate, handles };
	}

	it('onUncaughtError consumes a render error thrown by a resumed suspense replay', async () => {
		const errors: unknown[] = [];
		const { Scene, gate, handles } = failOnResumeScene();
		const { container, root, flushAll } = errorCallbackRoot({
			onUncaughtError: (error) => errors.push(error),
		});

		expect(root.render(Scene, undefined).status).toBe('suspended');
		handles.failOnResume = true;
		gate.resolve('ready');
		await drainMicrotasks();
		expect(flushAll).not.toThrow();
		expect(errors).toHaveLength(1);
		expect(errors[0]).toMatchObject({ message: 'replay render failed' });
		expect(values(container)).toEqual({});
		root.unmount();
	});

	it('a render error thrown by a resumed suspense replay still rethrows by default', async () => {
		const { Scene, gate, handles } = failOnResumeScene();
		const { container, root, flushAll } = errorCallbackRoot();

		expect(root.render(Scene, undefined).status).toBe('suspended');
		handles.failOnResume = true;
		gate.resolve('ready');
		await drainMicrotasks();
		expect(flushAll).toThrow('replay render failed');
		expect(values(container)).toEqual({});
		root.unmount();
	});

	it('onUncaughtError consumes a transported suspense-replay render error instead of failing flushTransport', async () => {
		const errors: unknown[] = [];
		const { Scene, gate, handles } = failOnResumeScene();
		const transported = controlledTransportObjectRoot({
			onUncaughtError: (error) => errors.push(error),
		});

		const attempt = await transported.root.renderAsync(Scene, undefined);
		expect(attempt.status).toBe('suspended');
		handles.failOnResume = true;
		gate.resolve('ready');
		await expect(transported.root.flushTransport()).resolves.toBeUndefined();
		expect(errors).toHaveLength(1);
		expect(errors[0]).toMatchObject({ message: 'replay render failed' });
		await transported.root.unmountAsync();
	});

	it('onUncaughtError consumes a transported scheduled render error instead of failing flushTransport', async () => {
		const errors: unknown[] = [];
		const { Scene, handles } = failableScene();
		const transported = controlledTransportObjectRoot({
			onUncaughtError: (error) => errors.push(error),
		});

		await transported.root.renderAsync(Scene, undefined);
		expect(values(transported.container)).toEqual({ content: 'ready' });

		handles.fail();
		transported.flushNext();
		await expect(transported.root.flushTransport()).resolves.toBeUndefined();
		expect(errors).toHaveLength(1);
		expect(errors[0]).toMatchObject({ message: 'scheduled render failed' });
		expect(values(transported.container)).toEqual({ content: 'ready' });
		await transported.root.unmountAsync();
	});

	it('a transported scheduled render error still rejects flushTransport by default', async () => {
		const { Scene, handles } = failableScene();
		const transported = controlledTransportObjectRoot();

		await transported.root.renderAsync(Scene, undefined);
		handles.fail();
		transported.flushNext();
		await expect(transported.root.flushTransport()).rejects.toThrow('scheduled render failed');
		expect(values(transported.container)).toEqual({ content: 'ready' });
		await transported.root.unmountAsync();
	});

	describe.each(['synchronous', 'asynchronous'] as const)(
		'a request that fails behind a fallback, on a root with a %s host',
		(host) => {
			type SceneProps = { left?: string; unguarded?: boolean };

			function createRoot(rootOptions: UniversalRootOptions<ObjectHostContainer>) {
				const options = {
					scheduleMicrotask: queueMicrotask,
					scheduleTask: (callback: () => void) => void hostTask().then(callback),
					...rootOptions,
				};
				if (host === 'asynchronous') return controlledTransportObjectRoot(options);
				const container = createObjectContainer();
				return { container, root: createUniversalRoot(container, createObjectDriver(), options) };
			}

			// Two panels that show `loading` while they load, and nothing that catches
			// an error unless `catches`.
			async function panels(
				rootOptions: UniversalRootOptions<ObjectHostContainer> = {},
				catches = false,
			) {
				const requests: Record<string, Promise<string>> = {
					first: fulfilled('first'),
					never: new Promise(() => {}),
				};
				const setName: Record<string, (name: string) => void> = {};
				let increment!: () => void;
				let setTitle!: (title: string) => void;
				const Content = defineUniversalComponent('object', (props: { id: string; name: string }) =>
					node(props.id, use(requests[props.name])),
				);
				type PanelProps = { id: string; request?: string };
				const Panel = defineUniversalComponent('object', ({ id, request }: PanelProps) => {
					const [state, update] = useState('first', 'name');
					const name = request ?? state;
					setName[id] = update;
					const panel = () =>
						universalTry(
							() => universalComponent('object', Content, { id, name }),
							() => node(id, 'loading'),
						);
					return catches ? universalTry(panel, null, () => node(id, 'caught')) : panel();
				});
				const Counter = defineUniversalComponent('object', () => {
					const [count, setCount] = useState(0, 'count');
					increment = () => setCount((value) => value + 1);
					return node('count', count);
				});
				const Scene = defineUniversalComponent('object', (props: SceneProps) => {
					const [title, update] = useState('one', 'title');
					setTitle = update;
					return [
						node('title', title),
						universalComponent('object', Panel, { id: 'left', request: props.left }),
						universalComponent('object', Panel, { id: 'right' }),
						universalComponent('object', Counter, {}),
						props.unguarded &&
							universalComponent('object', Content, { id: 'unguarded', name: 'never' }),
					];
				});
				const { container, root } = createRoot(rootOptions);
				await root.renderAsync(Scene, {});
				return {
					root,
					Scene,
					increment: () => increment(),
					setTitle: (title: string) => setTitle(title),
					// Gives a panel a request. The test then lets it load, or fail.
					async load(id: string, name: string, update = (set: () => void) => set()) {
						const gate = deferred<() => string>();
						requests[name] ??= gate.promise.then((result) => result());
						update(() => setName[id](name));
						await settle();
						return async (result: () => string) => {
							gate.resolve(result);
							await settle();
						};
					},
					shown: () =>
						values({ ...container, children: container.children.filter((child) => child.visible) }),
				};
			}

			it.each([
				['an error', new Error('request failed')],
				['no reason', undefined],
			])('reports %s once and shows every other update', async (_case, error) => {
				const errors: unknown[] = [];
				const { root, increment, setTitle, load, shown } = await panels({
					onUncaughtError: (thrown) => void errors.push(thrown),
				});
				const finish = await load('left', 'second');
				await finish(() => {
					throw error;
				});
				const failed = { title: 'one', left: 'loading', right: 'first', count: 0 };
				expect(shown()).toEqual(failed);

				increment();
				await settle();
				expect(shown()).toEqual({ ...failed, count: 1 });
				startTransition(increment);
				await settle();
				expect(shown()).toEqual({ ...failed, count: 2 });
				startTransition(() => setTitle('two'));
				await settle();
				expect(shown()).toEqual({ ...failed, count: 2, title: 'two' });
				expect(errors).toEqual([error ?? null]);

				await load('left', 'first');
				expect(shown()).toEqual({ title: 'two', left: 'first', right: 'first', count: 2 });
				expect(errors).toHaveLength(1);
				await root.unmountAsync();
			});

			it('throws each error once by default', async () => {
				const uncaught: unknown[] = [];
				const { root, setTitle, load, shown } = await panels({
					scheduleMicrotask: (callback) =>
						queueMicrotask(() => {
							try {
								callback();
							} catch (caught) {
								uncaught.push(caught);
							}
						}),
				});
				const finishLeft = await load('left', 'second');
				const finishRight = await load('right', 'third');
				const errors = [new Error('left failed'), new Error('right failed')];
				await Promise.all([
					finishLeft(() => {
						throw errors[0];
					}),
					finishRight(() => {
						throw errors[1];
					}),
				]);
				setTitle('two');
				await settle();
				expect(shown()).toEqual({ title: 'two', left: 'loading', right: 'loading', count: 0 });

				// An asynchronous root throws nothing itself: each flush gets the next error.
				const flushed: unknown[] = [];
				for (let flush = 0; flush < 3; flush++) {
					await root.flushTransport().catch((caught) => void flushed.push(caught));
				}
				const [thrown, none] = host === 'synchronous' ? [uncaught, flushed] : [flushed, uncaught];
				expect(thrown).toHaveLength(2);
				expect(new Set(thrown)).toEqual(new Set(errors));
				expect(none).toEqual([]);
				await root.unmountAsync();
			});

			it('ends a transition that gives the hidden content a failing request', async () => {
				let setRequest!: (request: Promise<string>) => void;
				const Content = defineUniversalComponent('object', () => {
					const [request, update] = useState(fulfilled('first'), 'request');
					setRequest = update;
					return node('panel', use(request));
				});
				const Status = defineUniversalComponent('object', () =>
					node('status', useTransition('transition')[0] ? 'busy' : 'idle'),
				);
				const Scene = defineUniversalComponent('object', () => [
					universalTry(
						() => universalComponent('object', Content, {}),
						() => node('panel', 'loading'),
					),
					universalComponent('object', Status, {}),
				]);
				const errors: unknown[] = [];
				const { container, root } = createRoot({
					onUncaughtError: (error) => void errors.push(error),
				});
				await root.renderAsync(Scene, {});
				setRequest(new Promise(() => {}));
				await settle();
				const offline = new Error('offline');
				const failing = Promise.reject(offline);
				failing.catch(() => {});
				startTransition(() => setRequest(failing));
				await settle();
				await settle();
				const visible = container.children.filter((child) => child.visible);
				const shown = values({ ...container, children: visible });
				await root.unmountAsync();
				expect(shown).toEqual({ panel: 'loading', status: 'idle' });
				expect(errors).toEqual([offline]);
			});

			it.each(['show an error page', 'unmount the root'] as const)(
				'lets the handler %s',
				async (action) => {
					const ErrorPage = defineUniversalComponent('object', () => node('page', 'failed'));
					let handled: Promise<unknown> | undefined;
					const { root, load, shown } = await panels({
						onUncaughtError: () => {
							handled =
								action === 'unmount the root'
									? root.unmountAsync()
									: root.renderAsync(ErrorPage, undefined);
						},
					});
					const finish = await load('left', 'second');
					await finish(() => {
						throw new Error('request failed');
					});
					expect(handled).toBeDefined();
					await handled;
					expect(shown()).toEqual(action === 'unmount the root' ? {} : { page: 'failed' });
					await root.unmountAsync();
				},
			);

			it('throws from the render call that brings the failed request', async () => {
				const errors: unknown[] = [];
				const { root, Scene, load, shown } = await panels({
					onUncaughtError: (thrown) => void errors.push(thrown),
				});
				const finish = await load('right', 'second');
				await finish(() => {
					throw new Error('request failed');
				});
				await load('left', 'third');
				const loading = { title: 'one', left: 'loading', right: 'loading', count: 0 };
				expect(shown()).toEqual(loading);
				expect(errors).toHaveLength(1);
				await expect(root.renderAsync(Scene, { left: 'second' })).rejects.toThrow('request failed');
				expect(shown()).toEqual(loading);
				await root.unmountAsync();
			});

			it('reports a second failure once its transition commits', async () => {
				const errors: string[] = [];
				const { root, increment, load, shown } = await panels({
					onUncaughtError: (thrown) => void errors.push((thrown as Error).message),
				});
				const fail = (message: string) => () => {
					throw new Error(message);
				};
				await (
					await load('left', 'second')
				)(fail('second failed'));
				let right!: ReturnType<typeof load>;
				const finishLeft = await load('left', 'third', (set) =>
					startTransition(() => {
						set();
						right = load('right', 'fourth');
					}),
				);
				const finishRight = await right;
				await finishLeft(fail('third failed'));
				increment();
				await settle();
				increment();
				await settle();
				expect(errors).toEqual(['second failed']);
				await finishRight(() => 'fourth');
				expect(shown()).toEqual({ title: 'one', left: 'loading', right: 'fourth', count: 2 });
				expect(errors).toEqual(['second failed', 'third failed']);
				await root.unmountAsync();
			});

			it('reports the error while content without a fallback loads', async () => {
				const errors: unknown[] = [];
				const { root, Scene, setTitle, load } = await panels({
					onUncaughtError: (thrown) => void errors.push(thrown),
				});
				const finish = await load('left', 'second');
				void root.renderAsync(Scene, { unguarded: true }).catch(() => {});
				await finish(() => {
					throw new Error('request failed');
				});
				setTitle('two');
				await settle();
				expect(errors).toHaveLength(1);
				await root.unmountAsync();
			});

			it.each(['an urgent update', 'a transition'] as const)(
				'does not stop another panel that loads after %s',
				async (kind) => {
					const errors: unknown[] = [];
					const { root, increment, load, shown } = await panels({
						onUncaughtError: (thrown) => void errors.push(thrown),
					});
					const finishRight = await load('right', 'third', (set) => {
						const update = () => {
							set();
							increment();
						};
						if (kind === 'a transition') startTransition(update);
						else update();
					});
					const finishLeft = await load('left', 'second');
					await finishLeft(() => {
						throw new Error('request failed');
					});
					await finishRight(() => 'third');
					expect(shown()).toEqual({ title: 'one', left: 'loading', right: 'third', count: 1 });
					expect(errors).toHaveLength(1);
					await root.unmountAsync();
				},
			);

			it('keeps content on screen, and still fails a transition', async () => {
				const errors: unknown[] = [];
				const { root, increment, load, shown } = await panels({
					onUncaughtError: (thrown) => void errors.push(thrown),
				});
				const finish = await load('left', 'second');
				await finish(() => {
					throw new Error('request failed');
				});
				await load('left', 'first');
				const accepted = { title: 'one', left: 'first', right: 'first', count: 0 };
				await load('left', 'second');
				expect(shown()).toEqual(accepted);
				expect(errors).toHaveLength(2);

				// The panel loads when a transition gives it the failed request again.
				const finishThird = await load('left', 'third');
				await load('left', 'second', (set) =>
					startTransition(() => {
						set();
						increment();
					}),
				);
				expect(errors).toHaveLength(3);
				await finishThird(() => 'third');
				expect(shown()).toEqual({ ...accepted, left: 'third' });
				await root.unmountAsync();
			});

			it('reaches a `@catch` further out', async () => {
				const caught: unknown[] = [];
				const { root, load, shown } = await panels(
					{ onCaughtError: (thrown) => void caught.push(thrown) },
					true,
				);
				const finish = await load('left', 'second');
				await finish(() => {
					throw new Error('request failed');
				});
				expect(shown()).toEqual({ title: 'one', left: 'caught', right: 'first', count: 0 });
				expect(caught).toHaveLength(1);
				await root.unmountAsync();
			});
		},
	);
});
