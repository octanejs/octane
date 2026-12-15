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
	useTransition,
	type ObjectHostContainer,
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

afterEach(() => {
	while (roots.length > 0) roots.pop()!.unmount();
});

/** A universal root showing its label, a useTransition indicator and its data. */
function mount(boundary: boolean) {
	const container = createObjectContainer();
	const root = createUniversalRoot(container, createObjectDriver());
	roots.push(root);
	let start!: (fn: () => void) => void;
	const Scene = defineUniversalComponent('object', (props: Props) => {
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

		r.start(() => r.render('v2', data.promise));
		record(); // synchronously after startTransition
		await drainMicrotasks();
		record(); // after the transition's promotion microtask
		await settle();
		record(); // after its host tasks
		data.resolve('ready');
		await settle();
		record();
		expect(timeline).toEqual(['v1 * none / *', 'v1 * none / *', 'v1 * none / *', 'v2 - ready / -']);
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

describe('one transition across a DOM root and a universal root', () => {
	it('keeps the DOM isPending raised until the universal request commits', async () => {
		const {
			act,
			createElement: h,
			createRoot,
			flushSync,
			useTransition: useDomTransition,
		} = await import('octane');
		const u = mount(true);
		const universalPending = probe();
		const data = deferred();
		let go!: () => void;
		function App() {
			const [isPending, start] = useDomTransition(Symbol.for('mixed-transition'));
			go = () => start(() => u.render('U2', data.promise));
			return h('u', null, isPending ? '*' : '-');
		}
		const container = document.createElement('div');
		const domRoot = createRoot(container);
		flushSync(() => domRoot.render(App, {}));
		const text = () => `${container.textContent} | ${u.text()} | ${universalPending()}`;

		await act(async () => go());
		await settle();
		const held = text();
		data.resolve('ready');
		await act(async () => {});
		await settle();
		expect([held, text()]).toEqual(['* | v1 - none | -', '- | U2 - ready | -']);
		domRoot.unmount();
	});
});
