import { afterEach, describe, expect, it } from 'vitest';
import { createScope } from 'octane/signals';
import {
	createObjectContainer,
	createObjectDriver,
	createUniversalRoot,
	defineUniversalComponent,
	enableUniversalNativeReads,
	flushUniversalSync,
	type ObjectHostInstance,
	type UniversalHostBatch,
	universalPlan,
	universalScopedClass,
	universalValue,
	useState,
} from '../src/universal.js';
import {
	Counter,
	Forwarded,
	Gated,
	Reader,
	Rows,
	ScopedTone,
	cells,
	gate$,
	renders,
	ticks$,
	tone$,
} from './_fixtures/universal-signal-bindings.object.tsrx';

function text(parent: { readonly children: readonly ObjectHostInstance[] }): string {
	let output = '';
	for (const child of parent.children) {
		output += child.type === '#text' ? String(child.props.value) : text(child);
	}
	return output;
}

function mountObject(component: unknown) {
	const container = createObjectContainer();
	const driver = createObjectDriver();
	const batches: UniversalHostBatch[] = [];
	const prepareBatch = driver.prepareBatch.bind(driver);
	driver.prepareBatch = (target, batch, context) => {
		batches.push(batch);
		return prepareBatch(target, batch, context);
	};
	const root = createUniversalRoot(container, driver);
	root.render(component as never, undefined);
	return { container, root, batches };
}

const microtask = () => new Promise<void>((resolve) => queueMicrotask(resolve));

let unmount: (() => void) | null = null;

afterEach(() => {
	unmount?.();
	unmount = null;
	ticks$.set(0);
	gate$.set(true);
	tone$.set('calm');
	cells.forEach((cell, index) => cell.set(index));
	renders.counter = renders.row = renders.reader = 0;
});

describe('universal signal bindings', () => {
	it('mounts a host prop and a text child bound to signals with their current values', () => {
		ticks$.set(3);
		const { container, root } = mountObject(Counter);
		unmount = () => root.unmount();
		const view = container.children[0];
		expect(view.props.tone).toBe('calm');
		expect(text(container)).toBe('Ticks: 3');
	});

	it('updates only the bound host on a write, without rendering the component again', async () => {
		const { container, root, batches } = mountObject(Counter);
		unmount = () => root.unmount();
		const rendersAfterMount = renders.counter;
		const batchesAfterMount = batches.length;
		ticks$.set(1);
		await microtask();
		expect(text(container)).toBe('Ticks: 1');
		expect(renders.counter).toBe(rendersAfterMount);
		expect(batches.length).toBe(batchesAfterMount + 1);
		expect(batches.at(-1)!.commands).toEqual([
			expect.objectContaining({ op: 'update', props: { value: '1' } }),
		]);
	});

	it('coalesces writes in the same task into one batch with the last value', async () => {
		const { container, root, batches } = mountObject(Counter);
		unmount = () => root.unmount();
		const batchesAfterMount = batches.length;
		ticks$.set(1);
		ticks$.set(2);
		tone$.set('loud');
		await microtask();
		expect(batches.length).toBe(batchesAfterMount + 1);
		expect(batches.at(-1)!.commands.map((command) => command.op)).toEqual(['update', 'update']);
		expect(text(container)).toBe('Ticks: 2');
		expect(container.children[0].props.tone).toBe('loud');
		expect(renders.counter).toBe(1);
	});

	it('changes one row of a list with a single update command', async () => {
		const { container, root, batches } = mountObject(Rows);
		unmount = () => root.unmount();
		expect(text(container)).toBe('0123');
		const batchesAfterMount = batches.length;
		cells[2].set(20);
		await microtask();
		expect(text(container)).toBe('01203');
		expect(batches.length).toBe(batchesAfterMount + 1);
		const commands = batches.at(-1)!.commands;
		expect(commands.every((command) => command.op === 'update')).toBe(true);
		expect(commands).toHaveLength(2);
		expect(container.children[0].children[2].props.value).toBe(20);
	});

	it('stops updating a host after unmount', async () => {
		const { root, batches } = mountObject(Counter);
		root.unmount();
		const batchesAfterUnmount = batches.length;
		ticks$.set(5);
		await microtask();
		expect(batches.length).toBe(batchesAfterUnmount);
	});

	it('renders a component again when a signal its render read changes', async () => {
		const { container, root } = mountObject(Reader);
		unmount = () => root.unmount();
		expect(text(container)).toBe('0');
		ticks$.set(4);
		await microtask();
		await microtask();
		expect(text(container)).toBe('8');
		expect(renders.reader).toBe(2);
	});
});

describe('universal signal bindings through props and derived values', () => {
	it('binds a derived handle forwarded through a component to host props and text', async () => {
		const { container, root, batches } = mountObject(Forwarded);
		unmount = () => root.unmount();
		expect(text(container)).toBe('0');
		const batchesAfterMount = batches.length;
		ticks$.set(21);
		await microtask();
		expect(text(container)).toBe('42');
		expect(container.children[0].children[0].props.label).toBe(42);
		expect(renders.counter).toBe(1);
		expect(batches.length).toBe(batchesAfterMount + 1);
	});

	it('drops the subscription to a signal a later render no longer reads', async () => {
		const { container, root } = mountObject(Gated);
		unmount = () => root.unmount();
		expect(text(container)).toBe('0');
		gate$.set(false);
		await microtask();
		await microtask();
		expect(text(container)).toBe('off');
		const rendersWhenOff = renders.reader;
		ticks$.set(9);
		await microtask();
		await microtask();
		expect(renders.reader).toBe(rendersWhenOff);
		gate$.set(true);
		await microtask();
		await microtask();
		expect(text(container)).toBe('9');
	});
});

describe('universal scoped classes over signals', () => {
	it('appends scope classes to a plain class value', () => {
		expect(universalScopedClass(['a', { b: true }], 'scope-a')).toBe('a b scope-a');
	});

	it('binds a class handle with the scope classes appended', async () => {
		const { container, root, batches } = mountObject(ScopedTone);
		unmount = () => root.unmount();
		expect(container.children[0].props.class).toBe('calm scope-a');
		const batchesAfterMount = batches.length;
		tone$.set('loud');
		await microtask();
		expect(container.children[0].props.class).toBe('loud scope-a');
		expect(batches.length).toBe(batchesAfterMount + 1);
		expect(renders.counter).toBe(1);
	});
});

describe('universal signal style-entry host mutations', () => {
	it('commits single-key style updates via prepareStyleEntry/commitStyleEntry and resyncs on revert or fallback', () => {
		enableUniversalNativeReads();
		const scope = createScope({ scopeKey: 'signal-style-entry-mutations' });
		const opacity$ = scope.signal$('opacity', 1);
		const other$ = scope.signal$('other', 0);
		const container = createObjectContainer();
		const baseDriver = createObjectDriver();
		let prepareBatchCalls = 0;
		let resetCalls = 0;
		let allowImmediate = true;
		let commitEntryReturns = true;
		const styleEntries: Array<{ id: number; key: string; value: unknown; cached: boolean }> = [];
		const propMutations: Array<{ name: string; value: unknown }> = [];

		const setNodeProps = (id: number, nextProps: Record<string, unknown>) => {
			const node = baseDriver.getPublicInstance(container, id) as {
				props: Record<string, unknown>;
			} | null;
			if (node) node.props = nextProps;
		};

		const stylePlan = universalPlan('object', {
			kind: 'host',
			type: 'view',
			bindings: [['style', 0]],
		});
		const siblingPlan = universalPlan('object', {
			kind: 'host',
			type: 'view',
			bindings: [['other', 0]],
		});

		const driver = {
			...baseDriver,
			prepareBatch(
				target: typeof container,
				batch: (typeof container.commits)[number],
				context: Parameters<typeof baseDriver.prepareBatch>[2],
			) {
				prepareBatchCalls++;
				return baseDriver.prepareBatch(target, batch, context);
			},
			mutations: {
				commitTextUpdate: () => 0 as const,
				commitPropUpdate(
					id: number,
					_type: string,
					name: string,
					value: unknown,
					nextProps: Readonly<Record<string, unknown>>,
				) {
					propMutations.push({ name, value });
					setNodeProps(id, { ...nextProps });
					return 1 as const;
				},
				resetAfterCommit() {
					resetCalls++;
				},
				prepareStyleEntry(id: number, source: { hostState: unknown }, key: string, value: unknown) {
					if (!allowImmediate) return null;
					const cached = source.hostState !== undefined;
					if (!cached) source.hostState = { id };
					styleEntries.push({ id, key, value, cached });
					return source.hostState;
				},
				commitStyleEntry(token: unknown, key: string, value: unknown) {
					if (!commitEntryReturns) return false;
					const { id } = token as { id: number };
					const node = baseDriver.getPublicInstance(container, id);
					if (node) {
						setNodeProps(id, {
							...node.props,
							style: { ...(node.props.style as Record<string, unknown>), [key]: value },
						});
					}
					return true;
				},
			},
		};

		const root = createUniversalRoot(container, driver);
		const Scene = defineUniversalComponent('object', () => [
			universalValue(stylePlan, [{ width: 10, opacity: opacity$ }]),
			universalValue(siblingPlan, [other$]),
		]);

		try {
			root.render(Scene, undefined);
			expect(prepareBatchCalls).toBe(1);
			expect(container.children[0].props.style).toEqual({ width: 10, opacity: 1 });

			// Pure single-key style flush: no prepareBatch, no resetAfterCommit.
			flushUniversalSync(() => opacity$.set(0.25));
			expect(prepareBatchCalls).toBe(1);
			expect(resetCalls).toBe(0);
			expect(styleEntries).toEqual([
				{ id: container.children[0].id, key: 'opacity', value: 0.25, cached: false },
			]);
			expect(container.children[0].props.style).toEqual({ width: 10, opacity: 0.25 });

			// Second immediate update reuses source.hostState.
			flushUniversalSync(() => opacity$.set(0.5));
			expect(styleEntries[1].cached).toBe(true);
			expect(resetCalls).toBe(0);

			// Reverting opacity back to its initial value (1) in a mixed flush must
			// still be detected (the record's style follows immediate commits) and
			// committed via commitPropUpdate.
			flushUniversalSync(() => {
				opacity$.set(1);
				other$.set(1);
			});
			expect(prepareBatchCalls).toBe(1);
			expect(resetCalls).toBe(1);
			expect(propMutations).toContainEqual({ name: 'style', value: { width: 10, opacity: 1 } });
			expect(container.children[0].props.style).toEqual({ width: 10, opacity: 1 });
			expect(container.children[1].props.other).toBe(1);

			// commitStyleEntry returning false falls back cleanly in a single pass without recursion.
			commitEntryReturns = false;
			flushUniversalSync(() => opacity$.set(0.75));
			expect(resetCalls).toBe(2);
			expect(container.children[0].props.style).toEqual({ width: 10, opacity: 0.75 });

			// prepareStyleEntry returning null falls back cleanly.
			commitEntryReturns = true;
			allowImmediate = false;
			flushUniversalSync(() => opacity$.set(0.9));
			expect(resetCalls).toBe(3);
			expect(container.children[0].props.style).toEqual({ width: 10, opacity: 0.9 });
		} finally {
			root.unmount();
			scope.dispose();
		}
	});

	const viewStylePlan = universalPlan('object', {
		kind: 'host',
		type: 'view',
		bindings: [['style', 0]],
	});

	/** Commits each style entry to the host id it was prepared for. */
	function styleEntryDriver(
		container: ReturnType<typeof createObjectContainer>,
		afterCommit: (id: number) => void = () => {},
	) {
		const baseDriver = createObjectDriver();
		const log = { entries: 0 };
		const setNodeProps = (id: number, nextProps: Record<string, unknown>) => {
			const node = baseDriver.getPublicInstance(container, id) as {
				props: Record<string, unknown>;
			} | null;
			if (node) node.props = nextProps;
		};
		const driver = {
			...baseDriver,
			mutations: {
				commitTextUpdate: () => 0 as const,
				commitPropUpdate(
					id: number,
					_type: string,
					_name: string,
					_value: unknown,
					nextProps: Readonly<Record<string, unknown>>,
				) {
					setNodeProps(id, { ...nextProps });
					return 1 as const;
				},
				resetAfterCommit() {},
				prepareStyleEntry: (id: number) => ({ id }),
				commitStyleEntry(token: unknown, key: string, value: unknown) {
					const { id } = token as { id: number };
					const node = baseDriver.getPublicInstance(container, id);
					if (!node) return false;
					setNodeProps(id, {
						...node.props,
						style: { ...(node.props.style as Record<string, unknown>), [key]: value },
					});
					log.entries++;
					afterCommit(id);
					return true;
				},
			},
		};
		return { driver, log };
	}

	it('updates a bound style that settles to a static value after immediate style entries', () => {
		enableUniversalNativeReads();
		const scope = createScope({ scopeKey: 'signal-style-entry-settle' });
		const opacity$ = scope.signal$('opacity', 1);
		const container = createObjectContainer();
		const { driver, log } = styleEntryDriver(container);
		let setAnimating!: (value: boolean) => void;
		const root = createUniversalRoot(container, driver);
		const Scene = defineUniversalComponent('object', () => {
			const [animating, update] = useState(true, 'animating');
			setAnimating = update;
			return universalValue(viewStylePlan, [{ width: 10, opacity: animating ? opacity$ : 1 }]);
		});

		try {
			root.render(Scene, undefined);
			flushUniversalSync(() => opacity$.set(0.25));
			flushUniversalSync(() => opacity$.set(0.6));
			expect(log.entries).toBe(2);
			expect(container.children[0].props.style).toEqual({ width: 10, opacity: 0.6 });

			// The static style equals the value from before the style entries.
			flushUniversalSync(() => setAnimating(false));
			expect(container.children[0].props.style).toEqual({ width: 10, opacity: 1 });
		} finally {
			root.unmount();
			scope.dispose();
		}
	});

	it('updates every root bound to one style object when one root commits style entries', () => {
		enableUniversalNativeReads();
		const scope = createScope({ scopeKey: 'signal-style-entry-roots' });
		const opacity$ = scope.signal$('opacity', 1);
		const shared = { width: 10, opacity: opacity$ };
		const Scene = defineUniversalComponent('object', () => universalValue(viewStylePlan, [shared]));
		const immediateContainer = createObjectContainer();
		const { driver, log } = styleEntryDriver(immediateContainer);
		const immediateRoot = createUniversalRoot(immediateContainer, driver);
		const batchedContainer = createObjectContainer();
		const batchedRoot = createUniversalRoot(batchedContainer, createObjectDriver());

		try {
			immediateRoot.render(Scene, undefined);
			batchedRoot.render(Scene, undefined);
			for (const opacity of [0.25, 0.5]) {
				flushUniversalSync(() => opacity$.set(opacity));
				expect(immediateContainer.children[0].props.style).toEqual({ width: 10, opacity });
				expect(batchedContainer.children[0].props.style).toEqual({ width: 10, opacity });
			}
			expect(log.entries).toBe(2);
		} finally {
			immediateRoot.unmount();
			batchedRoot.unmount();
			scope.dispose();
		}
	});

	it('keeps a write a style entry makes to a source already read in the same flush', () => {
		enableUniversalNativeReads();
		const scope = createScope({ scopeKey: 'signal-style-entry-reentrant' });
		const first$ = scope.signal$('first', 1);
		const second$ = scope.signal$('second', 1);
		const container = createObjectContainer();
		let wrote = false;
		const { driver } = styleEntryDriver(container, (id) => {
			// A synchronous host callback writes to the second row's source.
			if (!wrote && id === container.children[0].id) {
				wrote = true;
				second$.set(3);
			}
		});
		const root = createUniversalRoot(container, driver);
		const Scene = defineUniversalComponent('object', () => [
			universalValue(viewStylePlan, [{ opacity: first$ }]),
			universalValue(viewStylePlan, [{ opacity: second$ }]),
		]);

		try {
			root.render(Scene, undefined);
			flushUniversalSync(() => {
				first$.set(2);
				second$.set(2);
			});
			expect(wrote).toBe(true);
			expect(container.children[0].props.style).toEqual({ opacity: 2 });
			expect(container.children[1].props.style).toEqual({ opacity: 3 });
		} finally {
			root.unmount();
			scope.dispose();
		}
	});
});
