import { describe, expect, it, vi } from 'vitest';
import { createRoot, type ComponentBody } from '../src/index.js';
import {
	createObjectContainer,
	createObjectDriver,
	createUniversalRoot,
	defineUniversalComponent,
	rendererRegion,
	startTransition as startUniversalTransition,
	universalActivity,
	universalComponent,
	universalFor,
	universalKey,
	universalPlan,
	universalTry,
	universalValue,
	use as useUniversal,
	useMemo as useUniversalMemo,
	useState as useUniversalState,
	type ObjectHostInstance,
	type RendererRegion,
} from '../src/universal.js';
import {
	AsyncHelperScene,
	EffectEventCleanupScene,
	ExternalStoreWithoutServerScene,
	ExternalStoreWithServerScene,
	KeyedFreshPromiseScene,
	LocalFreshPromiseScene,
	OptimisticOmittedReducerScene,
	RecursiveMultiRefScene,
	RootFreshPromiseScene,
	UnkeyedHostIdentityScene,
	WrongOwnerRegionPropScene,
} from './_fixtures/universal-semantics-regressions.object.tsrx';
import { ReverseOwnerDom } from './_fixtures/universal-reverse-owner.tsrx';

function objectRoot() {
	const container = createObjectContainer();
	const root = createUniversalRoot(container, createObjectDriver());
	return { container, root };
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((onResolve, onReject) => {
		resolve = onResolve;
		reject = onReject;
	});
	return { promise, resolve, reject };
}

async function flushMicrotasks(count = 8): Promise<void> {
	for (let index = 0; index < count; index++) await Promise.resolve();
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
		await flushMicrotasks();
		await hostTask();
	}
	await flushMicrotasks();
}

function allInstances(parent: { children: readonly ObjectHostInstance[] }): ObjectHostInstance[] {
	const output: ObjectHostInstance[] = [];
	for (const child of parent.children) output.push(child, ...allInstances(child));
	return output;
}

function instances(parent: { children: readonly ObjectHostInstance[] }, type: string) {
	return allInstances(parent).filter((instance) => instance.type === type);
}

function instance(parent: { children: readonly ObjectHostInstance[] }, type: string) {
	const match = instances(parent, type)[0];
	if (match === undefined) throw new Error(`Missing object host instance ${type}.`);
	return match;
}

function expectRegionUnusable(region: RendererRegion<any>): void {
	const element = document.createElement('div');
	document.body.appendChild(element);
	const root = createRoot(element);
	expect(() => root.render(region.component as ComponentBody<any>, region.props)).toThrow(
		/cannot attach before its universal region commits/,
	);
	root.unmount();
	element.remove();
}

interface FailedDraftProps {
	initial: string;
	text: string;
	duplicateKey: string;
	log: (entry: string) => void;
	captureState(value: {
		value: string;
		setValue: (value: string) => void;
		getValue: () => string;
	}): void;
	captureRegion(region: RendererRegion<any>): void;
}

const capabilityFailurePlan = universalPlan('object', {
	kind: 'host',
	type: 'capability-failure',
	bindings: [['region', 0]],
	children: [{ kind: 'text', slot: 1 }],
});
const duplicateChildPlan = universalPlan('object', { kind: 'host', type: 'duplicate-child' });
const duplicateKeyFailurePlan = universalPlan('object', {
	kind: 'host',
	type: 'duplicate-key-failure',
	bindings: [['region', 0]],
	children: [
		{ kind: 'slot', slot: 1 },
		{ kind: 'slot', slot: 2 },
	],
});

function captureFailedDraft(props: FailedDraftProps) {
	const [value, setValue, getValue] = useUniversalState(props.initial, 'escaped-state');
	props.captureState({ value, setValue, getValue });
	const region = rendererRegion('object', 'dom', ReverseOwnerDom, { log: props.log });
	props.captureRegion(region);
	return region;
}

const CapabilityFailureDraftScene = defineUniversalComponent('object', (props: FailedDraftProps) =>
	universalValue(capabilityFailurePlan, [captureFailedDraft(props), props.text]),
);

const DuplicateKeyFailureDraftScene = defineUniversalComponent(
	'object',
	(props: FailedDraftProps) => {
		const region = captureFailedDraft(props);
		const child = () => universalKey(props.duplicateKey, universalValue(duplicateChildPlan));
		return universalValue(duplicateKeyFailurePlan, [region, child(), child()]);
	},
);

const objectDriverLeafPlan = universalPlan('object', {
	kind: 'host',
	type: 'object-driver-leaf',
	bindings: [['label', 0]],
});
const objectDriverGroupPlan = universalPlan('object', {
	kind: 'host',
	type: 'object-driver-group',
	bindings: [['label', 0]],
	children: [{ kind: 'slot', slot: 1 }],
});
const ObjectDriverSiblingScene = defineUniversalComponent<{
	groups: Array<{ id: string; items: string[] }>;
}>('object', ({ groups }) =>
	universalFor(
		groups,
		(group) => group.id,
		(group) =>
			universalValue(objectDriverGroupPlan, [
				group.id,
				universalFor(
					group.items,
					(item) => item,
					(item) => universalValue(objectDriverLeafPlan, [item]),
				),
			]),
	),
);

describe('universal runtime semantic regressions', () => {
	it('empties a wide object-driver parent and its root in one teardown batch', () => {
		const { container, root } = objectRoot();
		const items = Array.from({ length: 4_096 }, (_, index) => `item-${index}`);
		root.render(ObjectDriverSiblingScene, { groups: [{ id: 'wide', items }] });
		const group = container.children[0];
		expect(group.children).toHaveLength(items.length);
		expect(container.instanceCount).toBe(items.length + 1);

		root.unmount();

		expect(group.children).toEqual([]);
		expect(container.children).toEqual([]);
		expect(container.instanceCount).toBe(0);
	});

	it('preserves wide object-driver order when batched removals precede moves', () => {
		const { container, root } = objectRoot();
		const items = Array.from({ length: 4_096 }, (_, index) => `item-${index}`);
		root.render(ObjectDriverSiblingScene, { groups: [{ id: 'wide', items }] });
		const group = container.children[0];
		const survivorLabels = [items.at(-1)!, items[2_048]!, items[0]!];
		const survivors = new Map(
			group.children
				.filter((child) => survivorLabels.includes(child.props.label as string))
				.map((child) => [child.props.label, child]),
		);

		root.render(ObjectDriverSiblingScene, {
			groups: [{ id: 'wide', items: survivorLabels }],
		});

		expect(container.children).toEqual([group]);
		expect(group.children.map((child) => child.props.label)).toEqual(survivorLabels);
		for (const child of group.children) expect(child).toBe(survivors.get(child.props.label));
		expect(container.instanceCount).toBe(survivorLabels.length + 1);

		root.unmount();
		expect(container.children).toEqual([]);
		expect(container.instanceCount).toBe(0);
	});

	it('preserves object-driver sibling order and empties every detached parent', () => {
		const { container, root } = objectRoot();
		root.render(ObjectDriverSiblingScene, {
			groups: [
				{ id: 'a', items: ['a1', 'a2', 'a3', 'a4'] },
				{ id: 'b', items: ['b1', 'b2', 'b3'] },
				{ id: 'removed', items: ['r1', 'r2'] },
			],
		});
		const groupA = container.children[0];
		const groupB = container.children[1];
		const removedGroup = container.children[2];
		const retained = new Map(
			[...groupA.children, ...groupB.children].map((child) => [child.props.label, child]),
		);

		root.render(ObjectDriverSiblingScene, {
			groups: [
				{ id: 'b', items: ['b3', 'b1', 'b4'] },
				{ id: 'a', items: ['a4', 'a2'] },
				{ id: 'new', items: ['n1', 'n2'] },
			],
		});

		expect(container.children.map((group) => group.props.label)).toEqual(['b', 'a', 'new']);
		expect(container.children[0]).toBe(groupB);
		expect(container.children[1]).toBe(groupA);
		expect(groupB.children.map((child) => child.props.label)).toEqual(['b3', 'b1', 'b4']);
		expect(groupA.children.map((child) => child.props.label)).toEqual(['a4', 'a2']);
		for (const label of ['b3', 'b1', 'a4', 'a2']) {
			expect(allInstances(container).find((child) => child.props.label === label)).toBe(
				retained.get(label),
			);
		}
		expect(removedGroup.children).toEqual([]);

		const mountedGroups = [...container.children];
		root.unmount();
		expect(container.children).toEqual([]);
		expect(container.instanceCount).toBe(0);
		for (const group of mountedGroups) expect(group.children).toEqual([]);
	});

	it('retains fresh compiler-memoized promises through every initial suspension stratum', async () => {
		const { container, root } = objectRoot();
		const first = deferred<string>();
		const second = deferred<string>();
		const loadFirst = vi.fn(() => first.promise);
		const loadSecond = vi.fn(() => second.promise);
		const committed = vi.fn();

		const attempt = root.render(RootFreshPromiseScene, {
			input: 'initial',
			loadFirst,
			loadSecond,
			committed,
		});
		expect(attempt.status).toBe('suspended');
		expect(loadFirst).toHaveBeenCalledTimes(1);
		expect(loadSecond).not.toHaveBeenCalled();
		expect(container.commits).toHaveLength(0);

		first.resolve('first-value');
		await flushMicrotasks();
		expect(loadFirst).toHaveBeenCalledTimes(1);
		expect(loadSecond).toHaveBeenCalledOnce();
		expect(loadSecond).toHaveBeenCalledWith('initial', 'first-value');
		expect(container.commits).toHaveLength(0);

		second.resolve('second-value');
		await flushMicrotasks();
		expect(loadFirst).toHaveBeenCalledTimes(1);
		expect(loadSecond).toHaveBeenCalledTimes(1);
		expect(container.commits).toHaveLength(1);
		expect(instance(container, 'fresh-result').props).toMatchObject({
			input: 'initial',
			value: 'second-value',
		});
		expect(committed).toHaveBeenCalledOnce();
		root.unmount();
	});

	it('drops suspended memo replay state on explicit abort', async () => {
		const { container, root } = objectRoot();
		const firstLoads: ReturnType<typeof deferred<string>>[] = [];
		const loadFirst = vi.fn(() => {
			const value = deferred<string>();
			firstLoads.push(value);
			return value.promise;
		});
		const loadSecond = vi.fn(() => Promise.resolve('unused'));
		const props = {
			input: 'same-deps',
			loadFirst,
			loadSecond,
			committed: vi.fn(),
		};

		const aborted = root.render(RootFreshPromiseScene, props);
		expect(aborted.status).toBe('suspended');
		aborted.abort();
		firstLoads[0].resolve('aborted-value');
		await flushMicrotasks();
		expect(container.commits).toHaveLength(0);
		expect(loadFirst).toHaveBeenCalledOnce();

		const fresh = root.render(RootFreshPromiseScene, props);
		expect(fresh.status).toBe('suspended');
		expect(loadFirst).toHaveBeenCalledTimes(2);
		fresh.abort();
		root.unmount();
	});

	it.each([8, 128])('retains both request stages across %i sibling boundaries', async (count) => {
		const { container, root } = objectRoot();
		const inputs = Array.from({ length: count }, (_, index) => `row-${index}`);
		const first = new Map<string, ReturnType<typeof deferred<string>>>();
		const second = new Map<string, ReturnType<typeof deferred<string>>>();
		const loadFirst = vi.fn((input: string) => {
			const request = deferred<string>();
			first.set(input, request);
			return request.promise;
		});
		const loadSecond = vi.fn((input: string, value: string) => {
			expect(value).toBe(`first-${input}`);
			const request = deferred<string>();
			second.set(input, request);
			return request.promise;
		});
		const committed = vi.fn();
		const Scene = defineUniversalComponent('object', () =>
			inputs.map((input) =>
				universalTry(
					() =>
						universalComponent(
							'object',
							RootFreshPromiseScene,
							{ input, loadFirst, loadSecond, committed },
							input,
						),
					() => null,
				),
			),
		);
		root.render(Scene, undefined);
		expect(first.size).toBe(count);
		expect(container.children).toEqual([]);
		for (const input of inputs.toReversed()) first.get(input)!.resolve(`first-${input}`);
		await flushMicrotasks();
		expect(loadFirst).toHaveBeenCalledTimes(count);
		expect(second.size).toBe(count);
		expect(container.children).toEqual([]);
		for (const input of inputs.toReversed()) second.get(input)!.resolve(`second-${input}`);
		await flushMicrotasks();
		expect(loadFirst).toHaveBeenCalledTimes(count);
		expect(loadSecond).toHaveBeenCalledTimes(count);
		expect(container.children.map((child) => child.props)).toEqual(
			inputs.map((input) => ({ input, value: `second-${input}` })),
		);
		expect(committed).toHaveBeenCalledTimes(count);
		root.unmount();
		expect(container.children).toEqual([]);
	});

	it('drops an older suspended memo replay when newer props supersede it', async () => {
		const { container, root } = objectRoot();
		const firstByInput = new Map<string, ReturnType<typeof deferred<string>>>();
		const secondByInput = new Map<string, ReturnType<typeof deferred<string>>>();
		const loadFirst = vi.fn((input: string) => {
			const value = deferred<string>();
			firstByInput.set(input, value);
			return value.promise;
		});
		const loadSecond = vi.fn((input: string) => {
			const value = deferred<string>();
			secondByInput.set(input, value);
			return value.promise;
		});
		const committed = vi.fn();

		root.render(RootFreshPromiseScene, {
			input: 'old',
			loadFirst,
			loadSecond,
			committed,
		});
		root.render(RootFreshPromiseScene, {
			input: 'new',
			loadFirst,
			loadSecond,
			committed,
		});
		firstByInput.get('old')!.resolve('old-first');
		await flushMicrotasks();
		expect(loadSecond.mock.calls.some(([input]) => input === 'old')).toBe(false);
		expect(container.commits).toHaveLength(0);

		firstByInput.get('new')!.resolve('new-first');
		await flushMicrotasks();
		expect(loadSecond.mock.calls.filter(([input]) => input === 'new')).toHaveLength(1);
		secondByInput.get('new')!.resolve('new-second');
		await flushMicrotasks();
		expect(container.commits).toHaveLength(1);
		expect(instance(container, 'fresh-result').props).toMatchObject({
			input: 'new',
			value: 'new-second',
		});
		expect(committed).toHaveBeenCalledOnce();
		root.unmount();
	});

	it('retains one fresh promise per changed dependency until the update commits', async () => {
		const { container, root } = objectRoot();
		const firstByInput = new Map<string, ReturnType<typeof deferred<string>>>();
		const secondByInput = new Map<string, ReturnType<typeof deferred<string>>>();
		const loadFirst = vi.fn((input: string) => {
			const value = deferred<string>();
			firstByInput.set(input, value);
			return value.promise;
		});
		const loadSecond = vi.fn((input: string) => {
			const value = deferred<string>();
			secondByInput.set(input, value);
			return value.promise;
		});
		const committed = vi.fn();
		const props = (input: string) => ({ input, loadFirst, loadSecond, committed });

		root.render(RootFreshPromiseScene, props('a'));
		firstByInput.get('a')!.resolve('first-a');
		await flushMicrotasks();
		secondByInput.get('a')!.resolve('second-a');
		await flushMicrotasks();
		expect(committed).toHaveBeenCalledTimes(1);
		const retained = instance(container, 'fresh-result');

		const update = root.render(RootFreshPromiseScene, props('b'));
		expect(update.status).toBe('suspended');
		expect(instance(container, 'fresh-result')).toBe(retained);
		expect(retained.props.value).toBe('second-a');
		firstByInput.get('b')!.resolve('first-b');
		await flushMicrotasks();
		expect(loadFirst.mock.calls.filter(([input]) => input === 'b')).toHaveLength(1);
		expect(loadSecond.mock.calls.filter(([input]) => input === 'b')).toHaveLength(1);
		expect(committed).toHaveBeenCalledTimes(1);

		secondByInput.get('b')!.resolve('second-b');
		await flushMicrotasks();
		expect(loadFirst.mock.calls.filter(([input]) => input === 'b')).toHaveLength(1);
		expect(loadSecond.mock.calls.filter(([input]) => input === 'b')).toHaveLength(1);
		expect(container.commits).toHaveLength(2);
		expect(instance(container, 'fresh-result').props.value).toBe('second-b');
		expect(committed).toHaveBeenCalledTimes(2);
		root.unmount();
	});

	it('replays a fresh promise discarded by a local pending arm exactly once', async () => {
		const { container, root } = objectRoot();
		const value = deferred<string>();
		const load = vi.fn(() => value.promise);

		root.render(LocalFreshPromiseScene, { input: 'local', load });
		expect(load).toHaveBeenCalledOnce();
		expect(instances(container, 'local-pending')).toHaveLength(1);

		value.resolve('ready');
		await flushMicrotasks();
		expect(load).toHaveBeenCalledOnce();
		expect(instances(container, 'local-pending')).toHaveLength(0);
		expect(instance(container, 'local-result').props.value).toBe('ready');
		root.unmount();
	});

	it('isolates replayed promises for keyed owners sharing a hook slot and dependencies', async () => {
		const { container, root } = objectRoot();
		const pending: ReturnType<typeof deferred<string>>[] = [];
		const load = vi.fn(() => {
			const value = deferred<string>();
			pending.push(value);
			return value.promise;
		});

		root.render(KeyedFreshPromiseScene, { items: [{ id: 'a' }, { id: 'b' }], load });
		expect(load).toHaveBeenCalledTimes(2);
		expect(instances(container, 'keyed-pending')).toHaveLength(2);
		pending[0].resolve('value-a');
		pending[1].resolve('value-b');
		await flushMicrotasks();

		expect(load).toHaveBeenCalledTimes(2);
		expect(instances(container, 'keyed-result').map((child) => child.props.value)).toEqual([
			'value-a',
			'value-b',
		]);
		root.unmount();
	});

	it('replays pending memos for distinct nested siblings after a render-phase retry', async () => {
		const { container, root } = objectRoot();
		const requests = new Map<string, ReturnType<typeof deferred<string>>[]>();
		const load = vi.fn((id: string) => {
			const request = deferred<string>();
			const entries = requests.get(id) ?? [];
			entries.push(request);
			requests.set(id, entries);
			return request.promise;
		});
		const resultPlan = universalPlan('object', {
			kind: 'host',
			type: 'sibling-result',
			bindings: [
				['id', 0],
				['value', 1],
			],
		});
		const pendingPlan = universalPlan('object', {
			kind: 'host',
			type: 'sibling-pending',
			bindings: [['id', 0]],
		});
		const scenePlan = universalPlan('object', {
			kind: 'host',
			type: 'sibling-scene',
			children: [
				{ kind: 'slot', slot: 0 },
				{ kind: 'slot', slot: 1 },
			],
		});
		const Sibling = defineUniversalComponent('object', ({ id }: { id: string }) => {
			const request = useUniversalMemo(() => load(id), [], 'shared-request');
			return universalValue(resultPlan, [id, useUniversal(request)]);
		});
		const Scene = defineUniversalComponent('object', () => {
			const [pass, setPass] = useUniversalState(0, 'pass');
			if (pass === 0) setPass(1);
			const child = (id: string) =>
				universalTry(
					() => universalComponent('object', Sibling, { id }),
					() => universalValue(pendingPlan, [id]),
				);
			return universalValue(scenePlan, [child('a'), child('b')]);
		});

		root.render(Scene, undefined);
		expect(instances(container, 'sibling-pending').map((child) => child.props.id)).toEqual([
			'a',
			'b',
		]);
		const initialRequests = load.mock.calls.length;
		expect(requests.get('a')?.length).toBeGreaterThan(0);
		expect(requests.get('b')?.length).toBeGreaterThan(0);
		for (const [id, entries] of requests) {
			for (const [index, request] of entries.entries()) request.resolve(`${id}:${index}`);
		}
		await flushMicrotasks();

		expect(load).toHaveBeenCalledTimes(initialRequests);
		expect(instances(container, 'sibling-pending')).toHaveLength(0);
		expect(instances(container, 'sibling-result').map((child) => child.props.value)).toEqual([
			`a:${requests.get('a')!.length - 1}`,
			`b:${requests.get('b')!.length - 1}`,
		]);
		root.unmount();
	});

	it.each(['key', 'component'] as const)(
		'does not reuse a suspended request after its child %s changes',
		async (change) => {
			const { container, root } = objectRoot();
			const requests: ReturnType<typeof deferred<string>>[] = [];
			const result = universalPlan('object', {
				kind: 'host',
				type: 'result',
				bindings: [['value', 0]],
			});
			const renderChild = () => {
				const promise = useUniversalMemo(
					() => {
						const request = deferred<string>();
						requests.push(request);
						return request.promise;
					},
					[],
					'request',
				);
				return universalValue(result, [useUniversal(promise)]);
			};
			let Child = defineUniversalComponent('object', renderChild);
			let key = 0;
			const Scene = defineUniversalComponent('object', () =>
				universalComponent('object', Child, {}, key),
			);
			root.render(Scene, undefined);
			expect(requests).toHaveLength(1);
			if (change === 'key') key = -0;
			else Child = defineUniversalComponent('object', () => renderChild());
			requests[0].resolve('stale');
			await flushMicrotasks();
			expect(container.children).toEqual([]);
			expect(requests).toHaveLength(2);
			requests[1].resolve('fresh');
			await flushMicrotasks();
			expect(container.children.map((child) => child.props.value)).toEqual(['fresh']);
			root.unmount();
		},
	);

	it.each([3, 256])(
		'keeps pending requests with %i hidden Activities through a render-phase retry',
		async (count) => {
			const { container, root } = objectRoot();
			const ids = Array.from({ length: count }, (_, index) => String(index));
			const requests = new Map<string, ReturnType<typeof deferred<string>>[]>();
			const result = universalPlan('object', {
				kind: 'host',
				type: 'result',
				bindings: [['value', 0]],
			});
			const Scene = defineUniversalComponent('object', ({ pending }: { pending: boolean }) => {
				const [retried, setRetried] = useUniversalState(false, 'retried');
				if (pending && !retried) setRetried(true);
				return ids.map((id) =>
					universalActivity(pending ? 'hidden' : 'visible', () => {
						if (!pending) return universalValue(result, [id]);
						const promise = useUniversalMemo(
							() => {
								const request = deferred<string>();
								const previous = requests.get(id) ?? [];
								previous.push(request);
								requests.set(id, previous);
								return request.promise;
							},
							[],
							'shared-request',
						);
						return universalValue(result, [useUniversal(promise)]);
					}),
				);
			});
			root.render(Scene, { pending: false });
			const accepted = [...container.children];
			root.render(Scene, { pending: true });
			expect(container.children).toEqual(accepted);
			expect(accepted.map((child) => child.props.value)).toEqual(ids);
			expect(accepted.every((child) => !child.visible)).toBe(true);
			const pendingCounts = [...requests.values()].map((values) => values.length);
			for (const group of [[ids[1]], [ids[0]], ids.slice(2)]) {
				for (const id of group) requests.get(id)!.at(-1)!.resolve(`ready-${id}`);
				await flushMicrotasks();
				expect([...requests.values()].map((values) => values.length)).toEqual(pendingCounts);
				expect(container.children).toEqual(accepted);
			}
			expect(accepted.map((child) => child.props.value)).toEqual(ids.map((id) => `ready-${id}`));
			root.unmount();
			for (const values of requests.values()) {
				for (const request of values) request.resolve('abandoned');
			}
			await flushMicrotasks();
			expect(container.children).toEqual([]);
		},
	);

	it('keeps Effect Events callable through deletion and root-unmount cleanup phases', async () => {
		const removed = objectRoot();
		const removalLog: string[] = [];
		removed.root.render(EffectEventCleanupScene, {
			show: true,
			value: 'removed',
			log: removalLog.push.bind(removalLog),
		});
		await flushMicrotasks();
		removed.root.render(EffectEventCleanupScene, {
			show: false,
			value: 'removed',
			log: removalLog.push.bind(removalLog),
		});
		expect(removalLog).toEqual(['insertion:removed', 'layout:removed']);
		// Teardown flushes the queued deletion cleanup without mounting passive
		// bodies from the remaining tree.
		removed.root.unmount();
		expect(removalLog).toEqual(['insertion:removed', 'layout:removed', 'passive:removed']);
		await flushMicrotasks();

		const unmounted = objectRoot();
		const unmountLog: string[] = [];
		unmounted.root.render(EffectEventCleanupScene, {
			show: true,
			value: 'unmounted',
			log: unmountLog.push.bind(unmountLog),
		});
		await flushMicrotasks();
		unmounted.root.unmount();
		expect(unmountLog).toEqual(['insertion:unmounted', 'layout:unmounted']);
		await flushMicrotasks();
		expect(unmountLog).toEqual(['insertion:unmounted', 'layout:unmounted', 'passive:unmounted']);
	});

	it('parses the compiler slot when useOptimistic omits its reducer', async () => {
		const { container, root } = objectRoot();
		const action = deferred<void>();
		let update!: (value: string) => void;
		root.render(OptimisticOmittedReducerScene, {
			value: 'base',
			expose: (dispatch: (value: string) => void) => {
				update = dispatch;
			},
		});
		expect(instance(container, 'optimistic-result').props.value).toBe('base');
		startUniversalTransition(() => {
			update('optimistic');
			return action.promise;
		});
		await flushMicrotasks();
		expect(instance(container, 'optimistic-result').props.value).toBe('optimistic');
		action.resolve();
		await settle();
		expect(instance(container, 'optimistic-result').props.value).toBe('base');
		root.unmount();
	});

	it.each([
		['omitted server snapshot', ExternalStoreWithoutServerScene],
		['present server snapshot', ExternalStoreWithServerScene],
	])('parses stable useSyncExternalStore slots with %s', (_label, Component) => {
		const { container, root } = objectRoot();
		const log: string[] = [];
		const store = (name: string, value: string) => ({
			getSnapshot: () => value,
			getServerSnapshot: () => `server-${value}`,
			subscribe: (_notify: () => void) => {
				log.push(`subscribe:${name}`);
				return () => log.push(`unsubscribe:${name}`);
			},
		});
		const first = store('first', 'one');
		const second = store('second', 'two');

		root.render(Component, { includeFirst: true, first, second });
		expect(log).toEqual(['subscribe:first', 'subscribe:second']);
		expect(instance(container, 'store-result').props.value).toBe('two');
		log.length = 0;
		root.render(Component, { includeFirst: false, first, second });
		expect(log).toEqual(['unsubscribe:first']);
		root.unmount();
		expect(log).toEqual(['unsubscribe:first', 'unsubscribe:second']);
	});

	it('uses strict positional identity for unkeyed host children', () => {
		const { container, root } = objectRoot();
		const refs: string[] = [];
		const targetRef = (value: ObjectHostInstance | null) =>
			refs.push(value === null ? 'detach' : `attach:${value.id}`);

		root.render(UnkeyedHostIdentityScene, { leading: true, targetRef });
		const first = instance(container, 'target');
		expect(refs).toEqual([`attach:${first.id}`]);
		root.render(UnkeyedHostIdentityScene, { leading: false, targetRef });
		const second = instance(container, 'target');

		expect(second).not.toBe(first);
		expect(refs).toEqual([`attach:${first.id}`, 'detach', `attach:${second.id}`]);
		root.unmount();
		expect(refs.at(-1)).toBe('detach');
	});

	it('preserves ordered static, dynamic, and selected children through aborted plan updates', () => {
		const { container, root } = objectRoot();
		const leaf = universalPlan('object', { kind: 'host', type: 'dynamic' });
		const childPlan = universalPlan('object', { kind: 'host', type: 'component' });
		const Child = defineUniversalComponent('object', () => universalValue(childPlan));
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'ordered',
			children: [
				{ kind: 'host', type: 'first' },
				{ kind: 'range', children: [{ kind: 'host', type: 'range-child' }] },
				{ kind: 'slot', slot: 0 },
				{ kind: 'component', renderer: 'object', component: Child },
				{
					kind: 'if',
					conditionSlot: 1,
					then: { kind: 'host', type: 'yes' },
					else: { kind: 'host', type: 'no' },
				},
				{
					kind: 'switch',
					valueSlot: 1,
					cases: [[true, { kind: 'host', type: 'selected' }]],
					default: { kind: 'host', type: 'default' },
				},
				{ kind: 'host', type: 'last' },
			],
		});
		const Scene = defineUniversalComponent('object', ({ active }: { active: boolean }) =>
			universalValue(plan, [[null, [universalValue(leaf)], false], active]),
		);
		root.render(Scene, { active: true });
		const host = instance(container, 'ordered');
		const initial = [...host.children];
		expect(initial.map((child) => child.type)).toEqual([
			'first',
			'range-child',
			'dynamic',
			'component',
			'yes',
			'selected',
			'last',
		]);
		root.prepare(Scene, { active: false }).abort();
		expect(host.children).toEqual(initial);
		root.render(Scene, { active: false });
		expect(host.children.map((child) => child.type)).toEqual([
			'first',
			'range-child',
			'dynamic',
			'component',
			'no',
			'default',
			'last',
		]);
		for (const index of [0, 1, 2, 3, 6]) expect(host.children[index]).toBe(initial[index]);
		root.unmount();
		expect(container.children).toEqual([]);
	});

	it('keeps keyed scope state independent across list sites, reorder, and aborted work', () => {
		const { container, root } = objectRoot();
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'scope-value',
			bindings: [['value', 0]],
		});
		const Scene = defineUniversalComponent(
			'object',
			({ ids, prefix }: { ids: string[]; prefix: string }) =>
				['left', 'right'].map((site) =>
					universalFor(
						ids,
						(id) => id,
						(id) => {
							const [value] = useUniversalState(`${site}:${id}`, 'value');
							return universalValue(plan, [`${prefix}:${value}`]);
						},
					),
				),
		);
		root.render(Scene, { ids: ['a', 'b'], prefix: 'initial' });
		const initial = [...container.children];
		expect(initial.map((child) => child.props.value)).toEqual([
			'initial:left:a',
			'initial:left:b',
			'initial:right:a',
			'initial:right:b',
		]);
		root.prepare(Scene, { ids: ['b', 'c'], prefix: 'aborted' }).abort();
		expect(container.children).toEqual(initial);
		expect(container.children.map((child) => child.props.value)).toEqual([
			'initial:left:a',
			'initial:left:b',
			'initial:right:a',
			'initial:right:b',
		]);
		root.render(Scene, { ids: ['b', 'a'], prefix: 'updated' });
		expect(container.children).toEqual([initial[1], initial[0], initial[3], initial[2]]);
		expect(container.children.map((child) => child.props.value)).toEqual([
			'updated:left:b',
			'updated:left:a',
			'updated:right:b',
			'updated:right:a',
		]);
		root.unmount();
	});

	it.each(['array', 'host-props'] as const)(
		'rejects duplicate %s keys before publishing a mount or update',
		(mode) => {
			const { container, root } = objectRoot();
			const plan = universalPlan('object', { kind: 'host', type: 'keyed-value', propsSlot: 0 });
			const Scene = defineUniversalComponent(
				'object',
				({ keys }: { keys: Array<string | number | symbol> }) =>
					keys.map((key, index) =>
						mode === 'array'
							? universalKey(key, universalValue(plan, [{ value: index }]))
							: universalValue(plan, [{ key, value: index }]),
					),
			);
			const symbol = Symbol('same');
			for (const keys of [
				['same', 'same'],
				[0, -0],
				[NaN, NaN],
				[symbol, symbol],
			]) {
				expect(() => root.render(Scene, { keys })).toThrow(/Duplicate universal child key/);
				expect(container.children).toEqual([]);
			}
			root.render(Scene, { keys: ['a'] });
			const first = container.children[0];
			root.render(Scene, { keys: ['a', 'b'] });
			const accepted = [...container.children];
			expect(accepted[0]).toBe(first);
			expect(() => root.prepare(Scene, { keys: ['a', 'a'] })).toThrow(
				/Duplicate universal child key/,
			);
			expect(container.children).toEqual(accepted);
			root.render(Scene, { keys: ['b', 'a'] });
			expect(container.children).toEqual([accepted[1], accepted[0]]);
			root.unmount();
		},
	);

	it('rejects a duplicate key introduced during an earlier sibling render', () => {
		const { container, root } = objectRoot();
		const children: ReturnType<typeof universalComponent>[] = [];
		const Child = defineUniversalComponent('object', () => {
			if (children.length > 1) throw new Error('The duplicate child was evaluated.');
			children.push(children[0]);
			return null;
		});
		const Scene = defineUniversalComponent('object', () => children);
		children.push(universalComponent('object', Child, {}, 'same'));
		expect(() => root.render(Scene, undefined)).toThrow('Duplicate universal child key same.');
		expect(container.children).toEqual([]);
		root.unmount();
	});

	it('attaches and cleans recursive multi-ref arrays without publishing aborted work', () => {
		const { container, root } = objectRoot();
		const log: string[] = [];
		const oldObject = { current: null as ObjectHostInstance | null };
		const nextObject = { current: null as ObjectHostInstance | null };
		const abortedObject = { current: null as ObjectHostInstance | null };
		const callback = (name: string) => (value: ObjectHostInstance | null) => {
			log.push(`${name}:${value === null ? 'detach' : 'attach'}`);
		};
		const cleanupCallback = (name: string) => (_value: ObjectHostInstance | null) => {
			log.push(`${name}:attach`);
			return () => log.push(`${name}:cleanup`);
		};
		const oldCallback = callback('old-callback');
		const oldCleanup = cleanupCallback('old-cleanup');
		const nextCallback = callback('next-callback');
		const nextCleanup = cleanupCallback('next-cleanup');
		const abortedCallback = callback('aborted-callback');
		const abortedCleanup = cleanupCallback('aborted-cleanup');

		root.render(RecursiveMultiRefScene, {
			callback: oldCallback,
			objectRef: oldObject,
			cleanupCallback: oldCleanup,
			value: 'old',
		});
		const host = instance(container, 'multi-ref-host');
		expect(log).toEqual(['old-callback:attach', 'old-cleanup:attach']);
		expect(oldObject.current).toBe(host);

		const aborted = root.prepare(RecursiveMultiRefScene, {
			callback: abortedCallback,
			objectRef: abortedObject,
			cleanupCallback: abortedCleanup,
			value: 'aborted',
		});
		expect(aborted.status).toBe('prepared');
		aborted.abort();
		expect(log).toEqual(['old-callback:attach', 'old-cleanup:attach']);
		expect(oldObject.current).toBe(host);
		expect(abortedObject.current).toBe(null);

		root.render(RecursiveMultiRefScene, {
			callback: nextCallback,
			objectRef: nextObject,
			cleanupCallback: nextCleanup,
			value: 'next',
		});
		expect(log).toEqual([
			'old-callback:attach',
			'old-cleanup:attach',
			'old-callback:detach',
			'old-cleanup:cleanup',
			'next-callback:attach',
			'next-cleanup:attach',
		]);
		expect(oldObject.current).toBe(null);
		expect(nextObject.current).toBe(host);

		root.unmount();
		expect(log.slice(-2)).toEqual(['next-callback:detach', 'next-cleanup:cleanup']);
		expect(nextObject.current).toBe(null);
	});

	it('rejects a renderer-region prop owned by a different renderer before host publication', () => {
		const { container, root } = objectRoot();
		const region = rendererRegion('other', 'dom', ReverseOwnerDom, { log: () => {} });

		expect(() => root.render(WrongOwnerRegionPropScene, { region })).toThrow(
			/region owner "other" cannot be committed by root "object"/,
		);
		expect(container.commits).toHaveLength(0);
		expect(container.instanceCount).toBe(0);
		expect(container.children).toEqual([]);
		root.unmount();
	});

	it.each([
		['capability validation', CapabilityFailureDraftScene],
		['duplicate-key reconciliation', DuplicateKeyFailureDraftScene],
	])('disposes escaped draft handles after %s fails', (failure, Component) => {
		const container = createObjectContainer();
		const driver =
			failure === 'capability validation'
				? { ...createObjectDriver(), capabilities: { text: 'reject' as const } }
				: createObjectDriver();
		const root = createUniversalRoot(container, driver);
		let state:
			| {
					value: string;
					setValue: (value: string) => void;
					getValue: () => string;
			  }
			| undefined;
		let region: RendererRegion<any> | undefined;
		const props = {
			initial: 'initial',
			text: 'unsupported text',
			duplicateKey: 'same',
			regionComponent: ReverseOwnerDom,
			log: () => {},
			captureState: (next: typeof state) => {
				state = next;
			},
			captureRegion: (next: RendererRegion<any>) => {
				region = next;
			},
		};

		expect(() => root.render(Component, props)).toThrow(
			failure === 'capability validation'
				? /rejects primitive text children/
				: /Duplicate universal child key same/,
		);
		expect(container.commits).toHaveLength(0);
		expect(container.instanceCount).toBe(0);
		expect(state).toBeDefined();
		expect(state!.value).toBe('initial');
		expect(state!.getValue()).toBe('initial');
		state!.setValue('must-not-publish');
		expect(state!.getValue()).toBe('initial');
		expect(region).toBeDefined();
		expectRegionUnusable(region!);
		expect(container.commits).toHaveLength(0);
		expect(container.instanceCount).toBe(0);
		root.unmount();
	});

	// Module-scope helpers that JSX never mounts are ordinary functions, so the
	// universal compiler keeps `async`/`generator` helpers callable instead of
	// rejecting the module.
	it('runs module-scope async and generator helpers that JSX never mounts as components', async () => {
		const { container, root } = objectRoot();
		root.render(AsyncHelperScene, {});

		expect(instance(container, 'generator-value').props.value).toBe('from-generator');

		container.dispatchEvent(instance(container, 'async-action'), 'press', undefined);
		await flushMicrotasks();
		expect(instance(container, 'async-action').props.value).toBe('async-loaded');

		container.dispatchEvent(instance(container, 'arrow-action'), 'press', undefined);
		await flushMicrotasks();
		expect(instance(container, 'async-action').props.value).toBe('arrow-loaded');
		root.unmount();
	});
});
