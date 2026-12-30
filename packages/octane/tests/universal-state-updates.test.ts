import { describe, expect, it } from 'vitest';
import {
	type ObjectHostContainer,
	type UniversalAsyncCommitTransport,
	createObjectContainer,
	createObjectDriver,
	createUniversalRoot,
	defineUniversalComponent,
	flushUniversalSync,
	startTransition,
	universalComponent,
	universalFor,
	universalPlan,
	universalProps,
	universalValue,
	use,
	useLayoutEffect,
	useLinkedState,
	useReducer,
	useRef,
	useState,
} from '../src/universal-native.js';

const valuePlan = universalPlan('object', {
	kind: 'host',
	type: 'state-value',
	bindings: [['value', 0]],
});

function stateRoot<T>(initial: T, display: (value: T) => unknown = (value) => value) {
	let set!: (value: T | ((previous: T) => T)) => void;
	let get!: () => T;
	const Scene = defineUniversalComponent('object', (props: { duringRender?: () => void }) => {
		const [value, update, read] = useState(() => initial, 'state');
		set = update;
		get = read;
		props.duringRender?.();
		return universalValue(valuePlan, [display(value)]);
	});
	const scheduled: Array<() => void> = [];
	const container = createObjectContainer();
	const root = createUniversalRoot(container, createObjectDriver(), {
		scheduleMicrotask: (callback) => scheduled.push(callback),
	});
	root.render(Scene, {});
	return {
		container,
		root,
		Scene,
		set: (value: T | ((previous: T) => T)) => set(value),
		get: () => get(),
		flush() {
			for (let count = 0; scheduled.length !== 0; count++) {
				if (count === 50) throw new Error('Universal state updates did not settle.');
				scheduled.shift()!();
			}
		},
	};
}

describe('universal queued state values', () => {
	it('preserves the order of replacement values and functional updates', () => {
		const state = stateRoot(1);
		flushUniversalSync(() => {
			state.set((value) => value + 2);
			expect(state.get()).toBe(3);
			state.set(10);
			expect(state.get()).toBe(10);
			state.set((value) => value * 3);
			expect(state.get()).toBe(30);
			state.set((value) => value + 4);
			expect(state.get()).toBe(34);
		});
		expect(state.container.children[0].props.value).toBe(34);
		flushUniversalSync(() => {
			state.set((value) => value + 100);
			state.set(0);
			expect(state.get()).toBe(0);
		});
		expect(state.container.children[0].props.value).toBe(0);
		state.root.unmount();
	});

	it('retains falsy replacements and function-valued state', () => {
		const values = stateRoot<undefined | null | false | number>(1);
		flushUniversalSync(() => {
			values.set(undefined);
			expect(values.get()).toBeUndefined();
			values.set(null);
			expect(values.get()).toBeNull();
			values.set(false);
			expect(values.get()).toBe(false);
			values.set(0);
			expect(values.get()).toBe(0);
		});
		expect(values.container.children[0].props.value).toBe(0);
		values.root.unmount();

		const functions = stateRoot(
			() => 1,
			(value) => value(),
		);
		flushUniversalSync(() => {
			functions.set(() => () => 7);
			expect(functions.get()()).toBe(7);
		});
		expect(functions.container.children[0].props.value).toBe(7);
		functions.root.unmount();
	});

	it('uses urgent values for urgent updaters while projecting and rebasing transition values', () => {
		const state = stateRoot(0);
		flushUniversalSync(() => {
			state.set(5);
			startTransition(() => {
				state.set(100);
				expect(state.get()).toBe(100);
			});
			let urgentInput = -1;
			state.set((value) => {
				urgentInput = value;
				return value + 1;
			});
			// The eager urgent calculation must not observe the parked transition.
			expect(urgentInput).toBe(5);
			expect(state.get()).toBe(101);
		});
		expect(state.container.children[0].props.value).toBe(6);
		state.flush();
		// The transition renders in a host task, never on the microtask flush; a
		// synchronous drain renders it at once.
		expect(state.container.children[0].props.value).toBe(6);
		flushUniversalSync(() => {});
		expect(state.container.children[0].props.value).toBe(101);
		state.root.unmount();
	});

	it('keeps an urgent replacement when an older transition is later replayed', () => {
		const state = stateRoot(0);
		flushUniversalSync(() => {
			startTransition(() => state.set(100));
			state.set(0);
			expect(state.get()).toBe(0);
		});
		expect(state.container.children[0].props.value).toBe(0);
		state.flush();
		expect(state.container.children[0].props.value).toBe(0);
		state.root.unmount();
	});

	it('reads the active draft before pending replacements and discards an aborted draft', () => {
		const state = stateRoot(0);
		state.set(10);
		let updated = false;
		let observed = -1;
		const prepared = state.root.prepare(state.Scene, {
			duringRender() {
				if (!updated) {
					updated = true;
					state.set((value) => value + 1);
				}
				observed = state.get();
			},
		});
		expect(prepared.status).toBe('prepared');
		expect(observed).toBe(11);
		expect(state.container.children[0].props.value).toBe(0);
		prepared.abort();
		expect(state.get()).toBe(10);
		state.root.render(state.Scene, {});
		expect(state.container.children[0].props.value).toBe(10);
		state.root.unmount();
	});

	it('keeps ancestor ref writes local across keyed siblings, nested preparations, and a retry', () => {
		const ids = Array.from({ length: 32 }, (_, index) => `item-${index}`);
		const container = createObjectContainer();
		const root = createUniversalRoot(container, createObjectDriver());
		const nestedContainer = createObjectContainer();
		const nestedRoot = createUniversalRoot(nestedContainer, createObjectDriver());
		const rowPlan = universalPlan('object', {
			kind: 'host',
			type: 'ref-row',
			bindings: [
				['id', 0],
				['before', 1],
				['after', 2],
				['predecessor', 3],
			],
		});
		const nestedPlan = universalPlan('object', {
			kind: 'host',
			type: 'nested-ref-result',
			bindings: [['value', 0]],
		});
		const lifecycle: string[] = [];
		const nestedReads: Array<{ outer: string; ownBefore: string; ownAfter: string }> = [];
		const resumedReads: string[] = [];
		const rowRefs = new Map<string, { current: string }>();
		let sharedRef!: { current: string };
		let nestedRef!: { current: string };
		const Nested = defineUniversalComponent(
			'object',
			({ outer, version }: { outer: { current: string }; version: string }) => {
				const own = useRef('nested:seed', 'nested-ref');
				nestedRef = own;
				const outerValue = outer.current;
				const ownBefore = own.current;
				own.current = `nested:${version}`;
				nestedReads.push({ outer: outerValue, ownBefore, ownAfter: own.current });
				return universalValue(nestedPlan, [outerValue]);
			},
		);
		const Row = defineUniversalComponent(
			'object',
			({
				id,
				version,
				shared,
				nested,
				previousId,
			}: {
				id: string;
				version: string;
				shared: { current: string };
				nested: boolean;
				previousId: string | null;
			}) => {
				const own = useRef('row:seed', 'row-ref');
				rowRefs.set(id, own);
				const predecessor = previousId === null ? null : rowRefs.get(previousId)!.current;
				own.current = `${version}:${id}`;
				useLayoutEffect(
					() => {
						lifecycle.push(`mount:${id}`);
						return () => lifecycle.push(`cleanup:${id}`);
					},
					[],
					'row-effect',
				);
				const before = shared.current;
				shared.current = `${version}:${id}`;
				if (nested) {
					const prepared = nestedRoot.prepare(Nested, { outer: shared, version: 'prepared' });
					prepared.abort();
					resumedReads.push(shared.current);
				}
				return universalValue(rowPlan, [id, before, shared.current, predecessor]);
			},
		);
		const Scene = defineUniversalComponent(
			'object',
			({
				order,
				version,
				retry = false,
			}: {
				order: string[];
				version: string;
				retry?: boolean;
			}) => {
				const [pass, setPass] = useState(0, 'scene-pass');
				if (retry && pass === 0) setPass(1);
				const shared = useRef('seed', 'shared-ref');
				sharedRef = shared;
				return universalFor(
					order,
					(id) => id,
					(id, index) =>
						universalComponent('object', Row, {
							id,
							version: `${version}:${pass}`,
							shared,
							nested: version === 'prepared' && id === 'item-16',
							previousId: index === 0 ? null : order[index - 1],
						}),
				);
			},
		);

		root.render(Scene, { order: ids, version: 'initial' });
		const committedRef = sharedRef;
		const originalRows = new Map(container.children.map((row) => [row.props.id, row]));
		expect(container.children.map((row) => row.props.before)).toEqual([
			'seed',
			...ids.slice(0, -1).map((id) => `initial:0:${id}`),
		]);
		expect(sharedRef.current).toBe(`initial:0:${ids.at(-1)}`);
		expect(container.children.map((row) => row.props.predecessor)).toEqual([
			null,
			...ids.slice(0, -1).map((id) => `initial:0:${id}`),
		]);
		expect(lifecycle.toSorted()).toEqual(ids.map((id) => `mount:${id}`).toSorted());
		nestedRoot.render(Nested, { outer: sharedRef, version: 'initial' });
		const nestedHost = nestedContainer.children[0];
		expect(nestedHost.props.value).toBe(`initial:0:${ids.at(-1)}`);
		expect(nestedRef.current).toBe('nested:initial');

		const prepared = root.prepare(Scene, { order: ids, version: 'prepared' });
		expect(prepared.status).toBe('prepared');
		expect(nestedReads.at(-1)).toEqual({
			outer: `initial:0:${ids.at(-1)}`,
			ownBefore: 'nested:initial',
			ownAfter: 'nested:prepared',
		});
		expect(resumedReads).toEqual(['prepared:0:item-16']);
		prepared.abort();
		expect(sharedRef).toBe(committedRef);
		expect(sharedRef.current).toBe(`initial:0:${ids.at(-1)}`);
		expect(nestedRef.current).toBe('nested:initial');
		expect(nestedContainer.children[0]).toBe(nestedHost);
		expect(nestedHost.props.value).toBe(`initial:0:${ids.at(-1)}`);
		expect(container.children.map((row) => row.props.after)).toEqual(
			ids.map((id) => `initial:0:${id}`),
		);
		expect(lifecycle).toHaveLength(ids.length);

		const reversed = [...ids].reverse();
		root.render(Scene, { order: reversed, version: 'retry', retry: true });
		expect(sharedRef).toBe(committedRef);
		expect(sharedRef.current).toBe(`retry:1:${reversed.at(-1)}`);
		expect(container.children.map((row) => row.props.after)).toEqual(
			reversed.map((id) => `retry:1:${id}`),
		);
		expect(container.children.map((row) => row.props.predecessor)).toEqual([
			null,
			...reversed.slice(0, -1).map((id) => `retry:1:${id}`),
		]);
		for (const row of container.children) expect(row).toBe(originalRows.get(row.props.id));
		expect(lifecycle).toHaveLength(ids.length);
		root.unmount();
		nestedRoot.unmount();
		expect(lifecycle.toSorted()).toEqual(
			ids.flatMap((id) => [`mount:${id}`, `cleanup:${id}`]).toSorted(),
		);
	});

	it('keeps a prepared ref write from events and outside reads until commit', () => {
		const container = createObjectContainer();
		const root = createUniversalRoot(container, createObjectDriver());
		const eventPlan = universalPlan('object', {
			kind: 'host',
			type: 'ref-event',
			bindings: [
				['value', 0],
				['onSelect', 1],
			],
		});
		const reads: string[] = [];
		let latestRef!: { current: string };
		const Scene = defineUniversalComponent('object', ({ value }: { value: string }) => {
			const latest = useRef(value, 'latest-ref');
			latest.current = value;
			latestRef = latest;
			return universalValue(eventPlan, [value, () => reads.push(`${value}:${latest.current}`)]);
		});

		root.render(Scene, { value: 'committed' });
		const host = container.children[0];
		const prepared = root.prepare(Scene, { value: 'prepared' });
		if (prepared.status !== 'prepared') throw new Error('Expected a prepared update.');
		// An event before commit runs the committed handler, and its ref read
		// matches that handler's own props (#1254).
		container.dispatchEvent(host, 'select', undefined);
		expect(reads).toEqual(['committed:committed']);
		expect(latestRef.current).toBe('committed');

		prepared.commit();
		container.dispatchEvent(host, 'select', undefined);
		expect(reads).toEqual(['committed:committed', 'prepared:prepared']);
		expect(latestRef.current).toBe('prepared');
		root.unmount();
	});

	it('stops a layout effect that updates state on every commit with the drain-limit error', () => {
		const container = createObjectContainer();
		const root = createUniversalRoot(container, createObjectDriver());
		let start!: () => void;
		const Loop = defineUniversalComponent('object', () => {
			const [count, setCount] = useState(0, 'count');
			const [looping, setLooping] = useState(false, 'looping');
			start = () => setLooping(true);
			useLayoutEffect(
				() => {
					if (looping) setCount(count + 1);
				},
				undefined,
				'loop-effect',
			);
			return universalValue(valuePlan, [count]);
		});
		root.render(Loop, {});
		try {
			expect(() => flushUniversalSync(() => start())).toThrow(
				'flushUniversalSync(): scheduler did not stabilize after 100 iterations — likely an infinite render loop',
			);
		} finally {
			root.unmount();
		}
	});

	it('retries a keyed render without publishing abandoned children or effects', () => {
		const container = createObjectContainer();
		const root = createUniversalRoot(container, createObjectDriver());
		const effects: string[] = [];
		const events: string[] = [];
		const rowPlan = universalPlan('object', { kind: 'host', type: 'row', propsSlot: 0 });
		const Row = defineUniversalComponent(
			'object',
			({ id, version }: { id: string; version: string }) => {
				const [clicks, setClicks] = useState(0, 'clicks');
				useLayoutEffect(
					() => {
						effects.push(`mount:${id}:${version}`);
						return () => effects.push(`cleanup:${id}:${version}`);
					},
					[version],
					'row-effect',
				);
				return universalValue(rowPlan, [
					universalProps([
						['set', 'id', id],
						['set', 'version', version],
						['set', 'clicks', clicks],
						[
							'set',
							'onPress',
							() => {
								events.push(`${id}:${version}:${clicks}`);
								setClicks((value) => value + 1);
							},
						],
					]),
				]);
			},
		);
		const Scene = defineUniversalComponent('object', ({ advance }: { advance: boolean }) => {
			const [stage, setStage] = useState(0, 'stage');
			if (advance && stage === 0) setStage(1);
			const version = `${advance ? 'next' : 'initial'}:${stage}`;
			useLayoutEffect(
				() => {
					effects.push(`mount:scene:${version}`);
					return () => effects.push(`cleanup:scene:${version}`);
				},
				[version],
				'scene-effect',
			);
			return universalFor(
				stage === 0 ? ['stable', 'obsolete'] : ['stable', 'fresh'],
				(id) => id,
				(id) => universalComponent('object', Row, { id, version }),
			);
		});

		root.render(Scene, { advance: false });
		const [stable, obsolete] = container.children;
		expect(container.children.map((row) => row.props.id)).toEqual(['stable', 'obsolete']);
		expect(effects.sort()).toEqual([
			'mount:obsolete:initial:0',
			'mount:scene:initial:0',
			'mount:stable:initial:0',
		]);
		effects.length = 0;

		root.render(Scene, { advance: true });
		const [survivor, fresh] = container.children;
		expect(survivor).toBe(stable);
		expect(fresh).not.toBe(obsolete);
		expect(container.children.map((row) => `${row.props.id}:${row.props.version}`)).toEqual([
			'stable:next:1',
			'fresh:next:1',
		]);
		expect(effects.sort()).toEqual([
			'cleanup:obsolete:initial:0',
			'cleanup:scene:initial:0',
			'cleanup:stable:initial:0',
			'mount:fresh:next:1',
			'mount:scene:next:1',
			'mount:stable:next:1',
		]);
		expect(() => container.dispatchEvent(obsolete, 'press', undefined)).toThrow(
			/unknown event target/,
		);

		flushUniversalSync(() => container.dispatchEvent(survivor, 'press', undefined));
		expect(events).toEqual(['stable:next:1:0']);
		expect(container.children[0]).toBe(stable);
		expect(container.children[0].props.clicks).toBe(1);
		flushUniversalSync(() => container.dispatchEvent(fresh, 'press', undefined));
		expect(events).toEqual(['stable:next:1:0', 'fresh:next:1:0']);
		expect(container.children[1]).toBe(fresh);
		expect(container.children[1].props.clicks).toBe(1);

		effects.length = 0;
		root.unmount();
		expect(effects.sort()).toEqual([
			'cleanup:fresh:next:1',
			'cleanup:scene:next:1',
			'cleanup:stable:next:1',
		]);
		expect(container.children).toEqual([]);
	});
});

type Edit = (update: (previous: string) => string) => void;
type HookResult = readonly [value: string, edit: Edit, ...rest: unknown[]];

// Each hook starts over from `item` when the item changes.
const RESETTING_HOOKS = {
	useLinkedState: (item: string): HookResult =>
		useLinkedState(item, (next: string) => next, undefined, 'value'),
	useState(item: string): HookResult {
		const [value, setValue] = useState(item, 'value');
		const [previousItem, setPreviousItem] = useState(item, 'previous');
		if (previousItem !== item) {
			setPreviousItem(item);
			setValue(item);
		}
		return [value, setValue];
	},
	useReducer(item: string): HookResult {
		const [value, dispatch] = useReducer(
			(previous: string, update: string | ((previous: string) => string)) =>
				typeof update === 'function' ? update(previous) : update,
			item,
			undefined,
			'value',
		);
		const [previousItem, setPreviousItem] = useState(item, 'previous');
		if (previousItem !== item) {
			setPreviousItem(item);
			dispatch(item);
		}
		return [value, dispatch];
	},
};

type ResettingHook = keyof typeof RESETTING_HOOKS;
const RESETTING_HOOK_NAMES = Object.keys(RESETTING_HOOKS) as ResettingHook[];

// The host accepts or refuses a commit only when the test says so, as a host on
// another thread does.
function heldCommitRoot(hook: ResettingHook) {
	let controls!: {
		edit: Edit;
		setItem(item: string): void;
		setCount(count: number): void;
		setData(data: Promise<void>): void;
	};
	const Scene = defineUniversalComponent('object', () => {
		const [item, setItem] = useState('a', 'item');
		const [count, setCount] = useState(0, 'count');
		const [data, setData] = useState<Promise<void> | null>(null, 'data');
		const [value, edit] = RESETTING_HOOKS[hook](item);
		controls = { edit, setItem, setCount, setData };
		if (data !== null) use(data);
		return universalValue(valuePlan, [`${item}: ${value} (${count})`]);
	});
	const container = createObjectContainer();
	const objectDriver = createObjectDriver();
	const driver = {
		...objectDriver,
		capabilities: { ...objectDriver.capabilities, localHostCallbacks: false },
	};
	let answer: Promise<void> | null = null;
	const transport: UniversalAsyncCommitTransport<ObjectHostContainer> = {
		mode: 'async',
		prepareBatch(host, batch, identity) {
			const prepared = driver.prepareBatch(host, batch, {
				invokeLocalCallback() {
					throw new Error('This host has no local callbacks.');
				},
			});
			return {
				async apply(acknowledge) {
					await answer;
					prepared.apply();
					acknowledge({ ...identity, type: 'ack' });
				},
				abort: prepared.abort,
			};
		},
	};
	const work: Array<() => void> = [];
	const root = createUniversalRoot(container, driver, {
		transport,
		scheduleMicrotask: (callback) => work.push(callback),
		scheduleTask: (callback) => work.push(callback),
	});
	const settle = async () => {
		do {
			while (work.length !== 0) work.shift()!();
			await new Promise((resolve) => setImmediate(resolve));
		} while (work.length !== 0);
	};
	return {
		root,
		settle,
		shown: () => container.children[0].props.value,
		controls: () => controls,
		async mount() {
			const mounted = root.renderAsync(Scene, {});
			await settle();
			await mounted;
		},
		hold() {
			const held = Promise.withResolvers<void>();
			answer = held.promise;
			const finish = (end: () => void) => async () => {
				answer = null;
				end();
				await settle();
			};
			return {
				accept: finish(held.resolve),
				refuse: finish(() => held.reject(new Error('refused'))),
			};
		},
		async urgent(update: () => void) {
			root.eventScope('discrete', update);
			await settle();
		},
	};
}

describe('universal updates made between a render and its commit', () => {
	const cases = RESETTING_HOOK_NAMES.flatMap((hook) =>
		(
			['a transition', 'a transition after an edit', 'an urgent update after an edit'] as const
		).flatMap((first) =>
			(['finishes', 'fails'] as const).map((outcome) => ({ hook, first, outcome })),
		),
	);

	it.each(cases)(
		'keeps what $hook reset in $first when a newer transition $outcome',
		async ({ hook, first, outcome }) => {
			const { root, settle, shown, controls, mount, hold, urgent } = heldCommitRoot(hook);
			await mount();
			const commit = hold();
			const change = () => {
				if (first !== 'a transition') controls().edit((value) => value + '?');
				controls().setItem('b');
			};
			if (first === 'an urgent update after an edit') await urgent(change);
			else startTransition(change);
			await settle();
			expect(shown()).toBe('a: a (0)');
			const data = Promise.withResolvers<void>();
			startTransition(() => {
				controls().edit((value) => value + '!');
				controls().setData(data.promise);
			});
			await commit.accept();
			expect(shown()).toBe('b: b (0)');

			await urgent(() => controls().setCount(1));
			expect(shown()).toBe('b: b (1)');
			if (outcome === 'finishes') data.resolve();
			else data.reject(new Error('offline'));
			await settle();
			await urgent(() => controls().setCount(2));
			// useLinkedState drops an edit that was made for the previous item.
			const value = outcome === 'fails' || hook === 'useLinkedState' ? 'b' : 'b!';
			expect(shown()).toBe(`b: ${value} (2)`);
			await root.unmountAsync();
		},
	);

	it.each(['useState', 'useReducer'] as const)(
		'applies an urgent %s edit to the reset value',
		async (hook) => {
			const { root, settle, shown, controls, mount, hold, urgent } = heldCommitRoot(hook);
			await mount();
			const commit = hold();
			startTransition(() => controls().setItem('b'));
			await settle();
			startTransition(() => controls().edit((value) => value + '!'));
			await urgent(() => controls().edit((value) => value + '+'));
			await commit.accept();
			expect(shown()).toBe('b: b!+ (0)');
			await root.unmountAsync();
		},
	);

	it.each(RESETTING_HOOK_NAMES)(
		'keeps the old %s value when the host refuses the commit',
		async (hook) => {
			const { root, settle, shown, controls, mount, hold, urgent } = heldCommitRoot(hook);
			await mount();
			const commit = hold();
			startTransition(() => controls().setItem('b'));
			await settle();
			startTransition(() => {
				controls().edit((value) => value + '!');
				controls().setData(new Promise(() => {}));
			});
			await commit.refuse();
			await urgent(() => controls().setCount(1));
			expect(shown()).toBe('a: a (1)');
			await root.unmountAsync();
		},
	);

	it.each(['commit', 'abort'] as const)('keeps the right state on %s()', (end) => {
		let edit!: Edit;
		const Scene = defineUniversalComponent('object', ({ item }: { item: string }) => {
			const [value, update] = RESETTING_HOOKS.useState(item);
			edit = update;
			return universalValue(valuePlan, [`${item}: ${value}`]);
		});
		const container = createObjectContainer();
		const root = createUniversalRoot(container, createObjectDriver(), {
			scheduleMicrotask() {},
			scheduleTask() {},
		});
		root.render(Scene, { item: 'a' });
		const prepared = root.prepare(Scene, { item: 'b' });
		startTransition(() => edit((value) => value + '!'));
		if (prepared.status !== 'prepared') throw new Error('Expected a finished render.');
		prepared[end]();
		const item = end === 'commit' ? 'b' : 'a';
		root.render(Scene, { item });
		expect(container.children[0].props.value).toBe(`${item}: ${item}`);
		root.unmount();
	});
});
