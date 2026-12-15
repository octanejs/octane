/**
 * A universal root.render inside a transition belongs to that transition, as
 * React queues every root's update (custom renderers included) in the
 * transition's lane: `useTransition`'s isPending stays raised until the request
 * commits, including while the new tree is held suspended, and a boundary that
 * already shows content keeps it. A later root.render supersedes the held
 * request: an urgent one ends its transition, and a transition one carries it.
 *
 * Mirrors transition-root-request-pending.test.ts for DOM roots.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
	createObjectContainer,
	createObjectDriver,
	createUniversalRoot,
	defineUniversalComponent,
	startTransition,
	universalPlan,
	universalProps,
	universalTry,
	universalValue,
	use,
	useDeferredValue,
	useLayoutEffect,
	useState,
	useTransition,
	type ObjectHostContainer,
	type UniversalAsyncCommitTransport,
	type UniversalRenderable,
	type UniversalRoot,
} from '../src/universal.js';

interface Deferred {
	readonly promise: Promise<string>;
	resolve(value: string): void;
}

function deferred(): Deferred {
	let resolve!: (value: string) => void;
	const promise = new Promise<string>((done) => (resolve = done));
	return { promise, resolve };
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

const nodePlan = universalPlan('object', { kind: 'host', type: 'node', propsSlot: 0 });

function node(id: string, value: unknown): UniversalRenderable {
	return universalValue(nodePlan, [
		universalProps([
			['set', 'id', id],
			['set', 'value', value],
		]),
	]);
}

function text(container: ObjectHostContainer): string {
	// `label pending content`, e.g. `v1 * none`; an unmounted root is empty.
	const v = Object.fromEntries(
		container.children.map((child) => [child.props.id, child.props.value]),
	);
	if (container.children.length === 0) return '';
	const content = 'fallback' in v ? `[${v.fallback as string}]` : (v.content as string);
	return `${v.label as string} ${v.pending ? '*' : '-'} ${content}`;
}

type Props = { label: string; resource: Promise<string> | null };

const roots: UniversalRoot[] = [];
const transportedRoots: UniversalRoot[] = [];

afterEach(async () => {
	while (roots.length > 0) roots.pop()!.unmount();
	while (transportedRoots.length > 0) await transportedRoots.pop()!.unmountAsync();
});

/** A universal root showing its label, a useTransition indicator and its data. */
function mount(boundary: boolean) {
	const container = createObjectContainer();
	const root = createUniversalRoot(container, createObjectDriver());
	roots.push(root);
	let start!: (fn: () => void) => void;
	type SceneProps = Props & { extra?: Promise<string> };
	const Scene = defineUniversalComponent('object', (props: SceneProps) => {
		const [pending, startOwn] = useTransition('transition');
		start = startOwn;
		const content = () => node('content', props.resource ? use(props.resource) : 'none');
		return [
			node('label', props.label),
			node('pending', pending),
			boundary ? universalTry(content, () => node('fallback', 'loading')) : content(),
		];
	});
	root.render(Scene, { label: 'v1', resource: null });
	return {
		container,
		root,
		text: () => text(container),
		start: (fn: () => void) => start(fn),
		render: (label: string, resource: Promise<string> | null) =>
			root.render(Scene, { label, resource }),
		forget() {
			roots.splice(roots.indexOf(root), 1);
		},
	};
}

/** A separate universal root that only shows the global useTransition state. */
function probe() {
	const container = createObjectContainer();
	const root = createUniversalRoot(container, createObjectDriver());
	roots.push(root);
	const Probe = defineUniversalComponent('object', () => {
		const [pending] = useTransition('transition');
		return node('pending', pending);
	});
	root.render(Probe, undefined);
	return () => (container.children[0].props.value ? '*' : '-');
}

describe.each([
	['in a universalTry boundary', true],
	['at the root', false],
])('a root.render-only universal transition that suspends %s', (_, boundary) => {
	it('keeps isPending raised and the old content until the request commits', async () => {
		const r = mount(boundary);
		const pending = probe();
		const data = deferred();
		const timeline: string[] = [];
		const record = () => timeline.push(`${r.text()} / ${pending()}`);

		let status = '';
		r.start(() => {
			status = r.render('v2', data.promise).status;
		});
		// OCTANE DIVERGENCE: root.render still renders synchronously in a
		// transition and returns the suspended attempt; React defers it to the
		// transition lane. Either way nothing commits synchronously: no fallback,
		// and the isPending cue commits with the urgent work in the next microtask.
		record(); // synchronously after startTransition
		await drainMicrotasks();
		record(); // after the transition's promotion microtask
		await settle();
		record(); // after its host tasks
		data.resolve('ready');
		await settle();
		record();
		expect(status).toBe('suspended');
		expect(timeline).toEqual(['v1 - none / -', 'v1 * none / *', 'v1 * none / *', 'v2 - ready / -']);
	});

	it('ends when an urgent root.render replaces the held request', async () => {
		const r = mount(boundary);
		const pending = probe();
		const never = deferred();

		r.start(() => r.render('v2', never.promise));
		await settle();
		r.render('v3', null);
		await settle();
		expect({ screen: r.text(), pending: pending() }).toEqual({
			screen: 'v3 - none',
			pending: '-',
		});
	});

	it('ends with a later transition root.render once that one resolves', async () => {
		const r = mount(boundary);
		const pending = probe();
		const never = deferred();
		const data = deferred();

		r.start(() => r.render('v2', never.promise));
		await settle();
		startTransition(() => r.render('v3', data.promise));
		await settle();
		expect({ screen: r.text(), pending: pending() }).toEqual({
			screen: 'v1 * none',
			pending: '*',
		});

		data.resolve('ready');
		await settle();
		expect({ screen: r.text(), pending: pending() }).toEqual({
			screen: 'v3 - ready',
			pending: '-',
		});
	});

	it('ends when the root unmounts', async () => {
		const r = mount(boundary);
		const pending = probe();
		const never = deferred();

		r.start(() => r.render('v2', never.promise));
		await settle();
		expect(pending()).toBe('*');
		r.forget();
		r.root.unmount();
		await settle();
		expect(pending()).toBe('-');
	});
});

describe.each([
	['both in a universalTry boundary', true, true],
	['both at the root', false, false],
	['A in a boundary and B at the root', true, false],
])(
	'a universal transition that root.renders two roots that suspend %s',
	(_, boundaryA, boundaryB) => {
		function setupRoots() {
			const a = mount(boundaryA);
			const b = mount(boundaryB);
			const pending = probe();
			const dataA = deferred();
			const dataB = deferred();
			const text = () => `${a.text()} | ${b.text()} | ${pending()}`;
			const start = async () => {
				b.start(() => {
					a.render('A2', dataA.promise);
					b.render('B2', dataB.promise);
				});
				await settle();
				expect(text()).toBe('v1 * none | v1 * none | *');
			};
			return { a, b, dataA, dataB, text, start };
		}

		it('stays pending until both roots commit, A resolving first', async () => {
			const t = setupRoots();
			const timeline: string[] = [];
			t.b.start(() => {
				t.a.render('A2', t.dataA.promise);
				t.b.render('B2', t.dataB.promise);
			});
			await settle();
			timeline.push(t.text());
			t.dataA.resolve('ready');
			await settle();
			timeline.push(t.text());
			t.dataB.resolve('ready');
			await settle();
			timeline.push(t.text());
			// OCTANE DIVERGENCE (as for DOM roots): isPending stays raised until the
			// whole transition commits; React lets A's own indicator fall with A.
			expect(timeline).toEqual([
				'v1 * none | v1 * none | *',
				'A2 * ready | v1 * none | *',
				'A2 - ready | B2 - ready | -',
			]);
		});

		it('keeps the other root pending when an urgent root.render supersedes one', async () => {
			const t = setupRoots();
			await t.start();
			t.a.render('A3', null);
			await settle();
			expect(t.text()).toBe('A3 * none | v1 * none | *');

			t.dataB.resolve('ready');
			await settle();
			expect(t.text()).toBe('A3 - none | B2 - ready | -');
		});

		it('keeps the other root pending when one root unmounts', async () => {
			const t = setupRoots();
			await t.start();
			t.a.forget();
			t.a.root.unmount();
			await settle();
			expect(t.text()).toBe(' | v1 * none | *');

			t.dataB.resolve('ready');
			await settle();
			expect(t.text()).toBe(' | B2 - ready | -');
		});
	},
);

/** Counts host batches the root applies, and fails the next one on request. */
interface HostControl {
	failNext: boolean;
	applied: number;
}

/**
 * An async transport that applies and acknowledges each batch on its own turn,
 * or rejects it before acknowledgement when `control.failNext` is set.
 */
function ackingTransport(control: HostControl): UniversalAsyncCommitTransport<ObjectHostContainer> {
	const driver = createObjectDriver();
	return {
		mode: 'async',
		prepareBatch(host, batch, identity) {
			const prepared = driver.prepareBatch(host, batch, {
				invokeLocalCallback() {
					throw new Error('This transport has no local callbacks.');
				},
			});
			return {
				async apply(acknowledge) {
					await Promise.resolve();
					if (control.failNext) {
						control.failNext = false;
						throw new Error('rejected before acknowledgement');
					}
					control.applied++;
					prepared.apply();
					acknowledge({ ...identity, type: 'ack' });
				},
				afterAccept: prepared.afterAccept,
				abort: prepared.abort,
			};
		},
	};
}

/**
 * A root whose scene also has local state and a deferred copy of its label, and
 * logs each committed `label/deferred` pair.
 */
async function mountStateful(boundary: boolean, transported = false) {
	const container = createObjectContainer();
	const objectDriver = createObjectDriver();
	const host: HostControl = { failNext: false, applied: 0 };
	// A synchronous driver whose next commit fails in the host, before it applies.
	const failingDriver: typeof objectDriver = {
		...objectDriver,
		prepareBatch(target, batch, context) {
			const prepared = objectDriver.prepareBatch(target, batch, context);
			return {
				...prepared,
				apply() {
					if (host.failNext) {
						host.failNext = false;
						throw new Error('host commit failed');
					}
					host.applied++;
					prepared.apply();
				},
			};
		},
	};
	const root = transported
		? createUniversalRoot(
				container,
				{
					...objectDriver,
					capabilities: { ...objectDriver.capabilities, localHostCallbacks: false },
				},
				{ transport: ackingTransport(host) },
			)
		: createUniversalRoot(container, failingDriver);
	const asyncErrors: unknown[] = [];
	const commits: string[] = [];
	let start!: (fn: () => void) => void;
	let setCount!: (value: number) => void;
	const Scene = defineUniversalComponent('object', (props: Props) => {
		const [pending, startOwn] = useTransition('transition');
		const [count, setOwnCount] = useState(0, 'count');
		const deferredLabel = useDeferredValue(props.label, 'deferred');
		start = startOwn;
		setCount = setOwnCount;
		if (props.label === 'boom') throw new Error('boom');
		useLayoutEffect(
			() => {
				commits.push(`${props.label}/${deferredLabel}`);
			},
			null,
			'log',
		);
		const content = () =>
			node(
				'content',
				(props.resource ? use(props.resource) : 'none') +
					(props.extra ? `+${use(props.extra)}` : ''),
			);
		return [
			node('label', props.label),
			node('pending', pending),
			node('count', count),
			boundary ? universalTry(content, () => node('fallback', 'loading')) : content(),
		];
	});
	// Returns the attempt's status; a transported render reports 'async'.
	const render = (
		label: string,
		resource: Promise<string> | null,
		extra?: Promise<string>,
	): string => {
		const props: SceneProps = extra ? { label, resource, extra } : { label, resource };
		if (!transported) return root.render(Scene, props).status;
		root.renderAsync(Scene, props).catch((error: unknown) => asyncErrors.push(error));
		return 'async';
	};
	if (transported) await root.renderAsync(Scene, { label: 'v1', resource: null });
	else root.render(Scene, { label: 'v1', resource: null });
	(transported ? transportedRoots : roots).push(root);
	commits.length = 0;
	return {
		root,
		commits,
		render,
		host,
		asyncErrors,
		prepare: (label: string, resource: Promise<string> | null) =>
			root.prepare(Scene, { label, resource }),
		start: (fn: () => void) => start(fn),
		setCount: (value: number) => setCount(value),
		text: () => {
			const v = Object.fromEntries(
				container.children.map((child) => [child.props.id, child.props.value]),
			);
			const content = 'fallback' in v ? `[${v.fallback as string}]` : (v.content as string);
			return `${v.label as string} ${v.pending ? '*' : '-'} ${content} #${v.count as number}`;
		},
	};
}

describe.each([
	['in a universalTry boundary', true],
	['at the root', false],
])('a held universal request with other work on its root, suspending %s', (_, boundary) => {
	it('commits urgent state against the old input and keeps the request', async () => {
		const r = await mountStateful(boundary);
		const data = deferred();

		r.start(() => r.render('v2', data.promise));
		await settle();
		r.setCount(1);
		await settle();
		const first = r.text();
		r.setCount(2);
		await settle();
		const second = r.text();
		data.resolve('ready');
		await settle();
		expect([first, second, r.text()]).toEqual(['v1 * none #1', 'v1 * none #2', 'v2 - ready #2']);
	});

	it('commits state staged in the same transition together with the request', async () => {
		const r = await mountStateful(boundary);
		const data = deferred();

		r.start(() => {
			r.setCount(1);
			r.render('v2', data.promise);
		});
		await settle();
		const held = r.text();
		data.resolve('ready');
		await settle();
		expect([held, r.text()]).toEqual(['v1 * none #0', 'v2 - ready #1']);
	});

	it('renders the new deferred value in the request commit', async () => {
		const r = await mountStateful(boundary);
		const data = deferred();

		r.start(() => r.render('v2', data.promise));
		await settle();
		data.resolve('ready');
		await settle();
		// React renders a transition with the new deferred value, so no commit
		// pairs the new label with the old deferred one.
		expect(new Set(r.commits.filter((pair) => pair.startsWith('v2')))).toEqual(new Set(['v2/v2']));
		expect(r.text()).toBe('v2 - ready #0');
	});
});

describe('a universal transition request that does not suspend', () => {
	it('commits at once and still commits state staged after it', async () => {
		const r = await mountStateful(false);
		let status = '';

		r.start(() => {
			status = r.render('v2', null);
			r.setCount(3);
		});
		const synchronous = r.text();
		await settle();
		// The request commits synchronously with the urgent isPending cue queued
		// before it; the state staged after it commits in the transition's pass.
		expect([status, synchronous, r.text()]).toEqual(['committed', 'v2 * none #0', 'v2 - none #3']);
	});
});

describe('a root.render after an async transition action awaits', () => {
	it('is urgent, as in React, while the action keeps isPending raised', async () => {
		const r = mount(true);
		const pending = probe();
		const gate = deferred();
		const never = deferred();

		startTransition(async () => {
			await Promise.resolve();
			r.render('v2', never.promise);
			await gate.promise;
		});
		await settle();
		const during = `${r.text()} / ${pending()}`;
		gate.resolve('done');
		await settle();
		expect([during, `${r.text()} / ${pending()}`]).toEqual([
			'v2 * [loading] / *',
			'v2 - [loading] / -',
		]);
	});
});

describe('a universal transition request whose render throws', () => {
	it('ends with the throw, and later transitions render the committed input', async () => {
		const r = await mountStateful(false);

		expect(() => r.start(() => r.render('boom', null))).toThrow('boom');
		await settle();
		const afterThrow = r.text();
		r.start(() => r.setCount(1));
		await settle();
		expect([afterThrow, r.text()]).toEqual(['v1 - none #0', 'v1 - none #1']);
	});
});

describe('a universal transition request whose attempt ends uncommitted', () => {
	// root.prepare is a request too: it is the step render and renderAsync take.
	// Its caller owns the attempt, so aborting it discards the request.
	it('ends with a prepared attempt its caller aborts, committing nothing', async () => {
		const r = await mountStateful(false);
		let attempt!: ReturnType<typeof r.prepare>;

		r.start(() => {
			attempt = r.prepare('v2', null);
		});
		const prepared = attempt.status;
		attempt.abort();
		await settle();
		expect([prepared, attempt.status, r.text()]).toEqual(['prepared', 'aborted', 'v1 - none #0']);
	});

	// A synchronous host error is reported after the transaction is accepted, so
	// the request counts as committed (the failed host still shows v1): it must
	// neither retry nor keep isPending raised.
	it('does not retry a request whose synchronous host commit fails', async () => {
		const r = await mountStateful(false);
		let error: unknown = null;

		r.host.failNext = true;
		r.start(() => {
			try {
				r.render('v2', null);
			} catch (thrown) {
				error = thrown;
			}
		});
		await settle();
		const applied = r.host.applied;
		await settle();
		expect([String(error), r.text(), r.host.applied - applied]).toEqual([
			'Error: host commit failed',
			'v1 - none #0',
			0,
		]);
	});

	it('ends when the transport rejects it before acknowledgement, without retrying', async () => {
		const r = await mountStateful(false, true);

		r.host.failNext = true;
		r.start(() => r.render('v2', null));
		await settle();
		const applied = r.host.applied;
		await settle();
		expect([r.asyncErrors.map(String), r.text(), r.host.applied - applied]).toEqual([
			['Error: rejected before acknowledgement'],
			'v1 - none #0',
			0,
		]);
	});
});

// Ending a request ends only the root.render: state its transition staged on
// the same root still commits, against the committed input unless the root
// itself rendered the request.
describe('state staged with a universal request whose attempt ends uncommitted', () => {
	it('commits when the caller aborts the prepared attempt', async () => {
		const r = await mountStateful(false);
		let attempt!: ReturnType<typeof r.prepare>;

		r.start(() => {
			r.setCount(1);
			attempt = r.prepare('v2', null);
		});
		attempt.abort();
		await settle();
		expect([attempt.status, r.text()]).toEqual(['aborted', 'v1 - none #1']);
	});

	it('commits when the caller aborts the suspended attempt', async () => {
		const r = await mountStateful(true);
		const never = deferred();
		let attempt!: ReturnType<typeof r.prepare>;

		r.start(() => {
			r.setCount(1);
			attempt = r.prepare('v2', never.promise);
		});
		const status = attempt.status;
		attempt.abort();
		await settle();
		expect([status, r.text()]).toEqual(['suspended', 'v1 - none #1']);
	});

	it('commits when the transport rejects the request before acknowledgement', async () => {
		const r = await mountStateful(false, true);

		r.host.failNext = true;
		r.start(() => {
			r.setCount(1);
			r.render('v2', null);
		});
		await settle();
		expect([r.asyncErrors.map(String), r.text()]).toEqual([
			['Error: rejected before acknowledgement'],
			'v1 - none #1',
		]);
	});

	// The runtime aborting a stale attempt the caller still holds is not the
	// caller giving up: the request stays the root's input, and the root's own
	// pass renders it with the transition's state.
	it('still commits when the root prepares again before the caller commits', async () => {
		const r = await mountStateful(false);
		const other = probe();
		let attempt!: ReturnType<typeof r.prepare>;

		r.start(() => {
			r.setCount(1);
			attempt = r.prepare('v2', null);
		});
		await settle();
		expect([attempt.status, r.text(), other()]).toEqual(['aborted', 'v2 - none #1', '-']);
	});

	it('still commits when urgent state aborts a prepared attempt the caller holds', async () => {
		const r = await mountStateful(false);
		const other = probe();
		let attempt!: ReturnType<typeof r.prepare>;

		r.start(() => {
			r.setCount(1);
			attempt = r.prepare('v2', null);
		});
		r.setCount(2);
		await settle();
		expect([attempt.status, r.text(), other()]).toEqual(['aborted', 'v2 - none #2', '-']);
	});
});

describe.each([
	['in a universalTry boundary', true],
	['at the root', false],
])('more work while a universal request suspends %s', (_, boundary) => {
	it('stays held when its retry suspends on a second resource', async () => {
		const r = await mountStateful(boundary);
		const first = deferred();
		const second = deferred();

		r.start(() => r.render('v2', first.promise, second.promise));
		await settle();
		first.resolve('a');
		await settle();
		const held = r.text();
		second.resolve('b');
		await settle();
		expect([held, r.text()]).toEqual(['v1 * none #0', 'v2 - a+b #0']);
	});

	it('carries a later hook transition on the same root with the request', async () => {
		const r = await mountStateful(boundary);
		const data = deferred();

		r.start(() => r.render('v2', data.promise));
		await settle();
		r.start(() => r.setCount(5));
		await settle();
		const held = r.text();
		data.resolve('ready');
		await settle();
		// Intended for now: a universal transition pass renders every scheduled
		// transition together, and a held request is one of them, so the state
		// waits for the request. React 19.2 also batches transitions into a shared
		// lane; Octane's DOM roots commit unrelated transitions independently.
		expect([held, r.text()]).toEqual(['v1 * none #0', 'v2 - ready #5']);
	});
});

describe('a universal transition renderAsync on a transported root', () => {
	it('keeps isPending raised until the request commits', async () => {
		const r = await mountStateful(true, true);
		const data = deferred();

		r.start(() => r.render('v2', data.promise));
		await settle();
		const held = r.text();
		data.resolve('ready');
		await settle();
		expect([held, r.text()]).toEqual(['v1 * none #0', 'v2 - ready #0']);
	});

	it('ends when an urgent renderAsync replaces the held request', async () => {
		const r = await mountStateful(true, true);
		const never = deferred();

		r.start(() => r.render('v2', never.promise));
		await settle();
		r.render('v3', null);
		await settle();
		expect(r.text()).toBe('v3 - none #0');
	});

	it('ends with a later transition renderAsync once that one resolves', async () => {
		const r = await mountStateful(true, true);
		const never = deferred();
		const data = deferred();

		r.start(() => r.render('v2', never.promise));
		await settle();
		startTransition(() => r.render('v3', data.promise));
		await settle();
		const held = r.text();
		data.resolve('ready');
		await settle();
		expect([held, r.text()]).toEqual(['v1 * none #0', 'v3 - ready #0']);
	});
});

// DOM and universal transitions are separate systems: each runtime tracks its
// own startTransition scopes and its own isPending. A universal root.render
// joins only a universal transition, and a DOM useTransition tracks only DOM
// work. React has one transition across every root; see
// docs/differences-from-react.md.
describe('DOM and universal transitions stay separate', () => {
	async function setup() {
		const {
			act,
			createElement: h,
			createRoot,
			flushSync,
			useTransition: useDomTransition,
		} = await import('octane');
		const u = mount(true);
		const universalPending = probe();
		let startDom!: (fn: () => void) => void;
		function App() {
			const [isPending, start] = useDomTransition(Symbol.for('mixed-transition'));
			startDom = start;
			return h('u', null, isPending ? '*' : '-');
		}
		const container = document.createElement('div');
		const domRoot = createRoot(container);
		flushSync(() => domRoot.render(App, {}));
		const text = () => `${container.textContent} | ${u.text()} | ${universalPending()}`;
		return { act, u, domRoot, text, startDom: (fn: () => void) => startDom(fn) };
	}

	it('renders a universal root.render inside a DOM startTransition urgently', async () => {
		const { act, u, domRoot, text, startDom } = await setup();
		const data = deferred();

		await act(async () => startDom(() => u.render('U2', data.promise)));
		await settle();
		// Urgent: the universal boundary shows its fallback, and neither isPending
		// tracks the universal request.
		const held = text();
		data.resolve('ready');
		await act(async () => {});
		await settle();
		expect([held, text()]).toEqual(['- | U2 - [loading] | -', '- | U2 - ready | -']);
		domRoot.unmount();
	});

	it('does not raise a DOM isPending for a universal transition request', async () => {
		const { act, u, domRoot, text } = await setup();
		const data = deferred();

		await act(async () => u.start(() => u.render('U2', data.promise)));
		await settle();
		const held = text();
		data.resolve('ready');
		await act(async () => {});
		await settle();
		expect([held, text()]).toEqual(['- | v1 * none | *', '- | U2 - ready | -']);
		domRoot.unmount();
	});
});
