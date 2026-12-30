import { afterEach, describe, expect, it } from 'vitest';
import { createScope } from 'octane/signals';
import { installTestClock, type TestClock } from '../src/testing.js';
import {
	createObjectContainer,
	createObjectDriver,
	createUniversalRoot,
	defineUniversalComponent,
	enableUniversalNativeReads,
	flushUniversalSync,
	memo,
	startTransition,
	universalActivity,
	universalComponent,
	universalFor,
	universalHostBinding,
	universalPlan,
	universalProps,
	universalValue,
	useState,
} from '../src/universal-native.js';

function createSource<T>(initial: T) {
	let value = initial;
	let subscriptionCount = 0;
	let unsubscriptionCount = 0;
	const listeners = new Set<() => void>();
	return {
		get() {
			return value;
		},
		subscribe(notify: () => void) {
			subscriptionCount++;
			listeners.add(notify);
			return () => {
				unsubscriptionCount++;
				listeners.delete(notify);
			};
		},
		set(next: T) {
			value = next;
			for (const notify of [...listeners]) notify();
		},
		get listenerCount() {
			return listeners.size;
		},
		get subscriptionCount() {
			return subscriptionCount;
		},
		get unsubscriptionCount() {
			return unsubscriptionCount;
		},
		captureListener() {
			return [...listeners][0];
		},
	};
}

const rowPlan = universalPlan('object', {
	kind: 'host',
	type: 'row',
	bindings: [
		['active', 0],
		['label', 1],
	],
});

describe('universal host bindings', () => {
	it('binds a scoped signal to native row properties', () => {
		const scope = createScope({ scopeKey: 'native-host-binding' });
		const selected$ = scope.signal$('selected', 0);
		const container = createObjectContainer();
		const root = createUniversalRoot(container, createObjectDriver());
		const Rows = defineUniversalComponent('object', () =>
			[0, 1].map((id) =>
				universalValue(
					rowPlan,
					[universalHostBinding(selected$, (selected) => selected === id), `row:${id}`],
					id,
				),
			),
		);

		try {
			root.render(Rows, undefined);
			expect(container.children.map((row) => row.props.active)).toEqual([true, false]);
			flushUniversalSync(() => selected$.set(1));
			expect(container.children.map((row) => row.props.active)).toEqual([false, true]);
		} finally {
			root.unmount();
			scope.dispose();
		}
	});

	it('changes both selected rows in one accepted host update', () => {
		const source = createSource(0);
		const container = createObjectContainer();
		const baseDriver = createObjectDriver();
		const accepted: Array<[unknown, unknown]> = [];
		const driver = {
			...baseDriver,
			prepareBatch(
				target: typeof container,
				batch: (typeof container.commits)[number],
				context: Parameters<typeof baseDriver.prepareBatch>[2],
			) {
				const prepared = baseDriver.prepareBatch(target, batch, context);
				return {
					...prepared,
					apply() {
						prepared.apply();
						if (target.children.length === 2) {
							accepted.push([target.children[0].props.active, target.children[1].props.active]);
						}
					},
				};
			},
		};
		const root = createUniversalRoot(container, driver);
		const Rows = defineUniversalComponent('object', () => [
			universalValue(rowPlan, [universalHostBinding(source, (active) => active === 0), 'first']),
			universalValue(rowPlan, [universalHostBinding(source, (active) => active === 1), 'second']),
		]);

		root.render(Rows, undefined);
		const [first, second] = container.children;
		try {
			expect(accepted).toEqual([[true, false]]);
			flushUniversalSync(() => source.set(1));
			expect(accepted).toEqual([
				[true, false],
				[false, true],
			]);
			expect(container.children).toEqual([first, second]);
			expect([first.props.label, second.props.label]).toEqual(['first', 'second']);
		} finally {
			root.unmount();
		}
		expect(source.listenerCount).toBe(0);
	});

	it('keeps the accepted source connected across an aborted replacement', () => {
		const first = createSource(1);
		const second = createSource(10);
		const container = createObjectContainer();
		const root = createUniversalRoot(container, createObjectDriver());
		const Scene = defineUniversalComponent(
			'object',
			(props: { source: ReturnType<typeof createSource<number>>; label: string }) =>
				universalValue(rowPlan, [
					universalHostBinding(props.source, (value) => value),
					props.label,
				]),
		);

		root.render(Scene, { source: first, label: 'accepted' });
		const row = container.children[0];
		expect([first.subscriptionCount, first.unsubscriptionCount]).toEqual([1, 0]);
		try {
			const abandoned = root.prepare(Scene, { source: second, label: 'abandoned' });
			expect(abandoned.status).toBe('prepared');
			expect(row.props).toMatchObject({ active: 1, label: 'accepted' });
			abandoned.abort();
			expect(second.listenerCount).toBe(0);
			expect([first.subscriptionCount, first.unsubscriptionCount]).toEqual([1, 0]);
			expect([second.subscriptionCount, second.unsubscriptionCount]).toEqual([0, 0]);
			flushUniversalSync(() => first.set(2));
			expect(row.props).toMatchObject({ active: 2, label: 'accepted' });

			root.render(Scene, { source: second, label: 'next' });
			expect(container.children[0]).toBe(row);
			expect(row.props).toMatchObject({ active: 10, label: 'next' });
			expect(first.listenerCount).toBe(0);
			expect([first.subscriptionCount, first.unsubscriptionCount]).toEqual([1, 1]);
			expect([second.subscriptionCount, second.unsubscriptionCount]).toEqual([1, 0]);
			flushUniversalSync(() => first.set(3));
			expect(row.props.active).toBe(10);
			flushUniversalSync(() => second.set(11));
			expect(row.props.active).toBe(11);
		} finally {
			root.unmount();
		}
		expect(second.listenerCount).toBe(0);
		expect([second.subscriptionCount, second.unsubscriptionCount]).toEqual([1, 1]);
	});

	it('defers a source notification while a host transaction is prepared', () => {
		const source = createSource(0);
		const container = createObjectContainer();
		const root = createUniversalRoot(container, createObjectDriver());
		const Scene = defineUniversalComponent('object', (props: { label: string }) =>
			universalValue(rowPlan, [universalHostBinding(source, (value) => value), props.label]),
		);

		root.render(Scene, { label: 'old' });
		const row = container.children[0];
		try {
			const pending = root.prepare(Scene, { label: 'new' });
			expect(pending.status).toBe('prepared');
			expect(() => flushUniversalSync(() => source.set(1))).not.toThrow();
			expect(row.props).toMatchObject({ active: 0, label: 'old' });
			pending.commit();
			flushUniversalSync(() => {});
			expect(container.children[0]).toBe(row);
			expect(row.props).toMatchObject({ active: 1, label: 'new' });
		} finally {
			root.unmount();
		}
		expect(source.listenerCount).toBe(0);
	});

	it('replays a deferred source notification after aborting a host transaction', () => {
		const source = createSource(0);
		const container = createObjectContainer();
		const root = createUniversalRoot(container, createObjectDriver());
		const Scene = defineUniversalComponent('object', (props: { label: string }) =>
			universalValue(rowPlan, [universalHostBinding(source, (value) => value), props.label]),
		);

		root.render(Scene, { label: 'old' });
		const row = container.children[0];
		try {
			const pending = root.prepare(Scene, { label: 'discarded' });
			expect(pending.status).toBe('prepared');
			flushUniversalSync(() => source.set(1));
			expect(row.props).toMatchObject({ active: 0, label: 'old' });
			pending.abort();
			flushUniversalSync(() => {});
			expect(container.children[0]).toBe(row);
			expect(row.props).toMatchObject({ active: 1, label: 'old' });
		} finally {
			root.unmount();
		}
		expect(source.listenerCount).toBe(0);
	});

	it('applies two source changes to one host in the same accepted event update', () => {
		const active = createSource(false);
		const label = createSource('before');
		const container = createObjectContainer();
		const baseDriver = createObjectDriver();
		const accepted: Array<[unknown, unknown]> = [];
		const driver = {
			...baseDriver,
			prepareBatch(
				target: typeof container,
				batch: (typeof container.commits)[number],
				context: Parameters<typeof baseDriver.prepareBatch>[2],
			) {
				const prepared = baseDriver.prepareBatch(target, batch, context);
				return {
					...prepared,
					apply() {
						prepared.apply();
						if (target.children.length !== 0) {
							accepted.push([target.children[0].props.active, target.children[0].props.label]);
						}
					},
				};
			},
		};
		const root = createUniversalRoot(container, driver);
		const buttonPlan = universalPlan('object', { kind: 'host', type: 'button', propsSlot: 0 });
		const Scene = defineUniversalComponent('object', () => [
			universalValue(rowPlan, [
				universalHostBinding(active, (value) => value),
				universalHostBinding(label, (value) => value),
			]),
			universalValue(buttonPlan, [
				universalProps([
					[
						'set',
						'onSelect',
						() => {
							active.set(true);
							label.set('after');
						},
					],
				]),
			]),
		]);

		root.render(Scene, undefined);
		const row = container.children[0];
		try {
			expect(accepted).toEqual([[false, 'before']]);
			flushUniversalSync(() => container.dispatchEvent(container.children[1], 'select', undefined));
			expect(accepted).toEqual([
				[false, 'before'],
				[true, 'after'],
			]);
			expect(container.children[0]).toBe(row);
			expect([active.subscriptionCount, label.subscriptionCount]).toEqual([1, 1]);
		} finally {
			root.unmount();
		}
		expect([active.unsubscriptionCount, label.unsubscriptionCount]).toEqual([1, 1]);
	});

	it('connects a bound host property inside an ownerless list', () => {
		const source = createSource(0);
		const container = createObjectContainer();
		const baseDriver = createObjectDriver();
		const root = createUniversalRoot(container, {
			...baseDriver,
			capabilities: { ...baseDriver.capabilities, compilerLeafProps: true },
		});
		const Rows = defineUniversalComponent('object', () =>
			universalFor(
				[0, 1],
				(id) => id,
				(id) =>
					universalValue(rowPlan, [
						universalHostBinding(source, (active) => active === id),
						`row:${id}`,
					]),
				null,
				true,
			),
		);

		root.render(Rows, undefined);
		const [first, second] = container.children;
		try {
			expect([first.props.active, second.props.active]).toEqual([true, false]);
			flushUniversalSync(() => source.set(1));
			expect([first.props.active, second.props.active]).toEqual([false, true]);
			expect(source.listenerCount).toBe(1);
		} finally {
			root.unmount();
		}
		expect(source.listenerCount).toBe(0);
	});

	it('reconnects a hidden bound host with the latest source value on reveal', () => {
		const source = createSource(0);
		const container = createObjectContainer();
		const root = createUniversalRoot(container, createObjectDriver());
		const Scene = defineUniversalComponent('object', (props: { mode: 'visible' | 'hidden' }) =>
			universalActivity(props.mode, () =>
				universalValue(rowPlan, [universalHostBinding(source, (value) => value), 'bound']),
			),
		);

		root.render(Scene, { mode: 'visible' });
		const row = container.children[0];
		try {
			expect(row.props.active).toBe(0);
			expect(source.listenerCount).toBe(1);
			const abandoned = root.prepare(Scene, { mode: 'hidden' });
			abandoned.abort();
			expect(row.visible).toBe(true);
			expect(source.listenerCount).toBe(1);

			root.render(Scene, { mode: 'hidden' });
			expect(row.visible).toBe(false);
			expect(source.listenerCount).toBe(0);
			expect([source.subscriptionCount, source.unsubscriptionCount]).toEqual([1, 1]);
			flushUniversalSync(() => source.set(2));
			expect(row.props.active).toBe(0);

			root.render(Scene, { mode: 'visible' });
			expect(container.children[0]).toBe(row);
			expect(row.visible).toBe(true);
			expect(row.props.active).toBe(2);
			expect([source.subscriptionCount, source.unsubscriptionCount]).toEqual([2, 1]);
			flushUniversalSync(() => source.set(3));
			expect(row.props.active).toBe(3);
		} finally {
			root.unmount();
		}
		expect([source.listenerCount, source.unsubscriptionCount]).toEqual([0, 2]);
	});

	it('rejects a bound ref before accepting a host or subscribing', () => {
		const source = createSource(0);
		const container = createObjectContainer();
		const root = createUniversalRoot(container, createObjectDriver());
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'row',
			propsSlot: 0,
		});
		const Scene = defineUniversalComponent('object', () =>
			universalValue(plan, [
				universalProps([['set', 'ref', universalHostBinding(source, (value) => value)]]),
			]),
		);

		expect(() => root.render(Scene, undefined)).toThrow(/ordinary host property/i);
		expect(container.commits).toHaveLength(0);
		expect(container.children).toEqual([]);
		expect(container.instanceCount).toBe(0);
		expect(source.listenerCount).toBe(0);
		root.unmount();
	});

	it('rejects unsupported compact leaf bindings before accepting a host', () => {
		const source = createSource(0);
		const container = createObjectContainer();
		const baseDriver = createObjectDriver();
		const root = createUniversalRoot(container, {
			...baseDriver,
			capabilities: { ...baseDriver.capabilities, compilerLeafProps: true },
		});
		const leafPlan = universalPlan('object', {
			kind: 'host',
			type: 'row',
			bindings: [['active', 0]],
		});
		const Rows = defineUniversalComponent('object', () =>
			universalFor(
				[0],
				(id) => id,
				// The compiler's specialized leaf path passes its raw value slots.
				(id) =>
					[universalHostBinding(source, (active) => active === id)] as unknown as ReturnType<
						typeof universalValue
					>,
				null,
				true,
				true,
				undefined,
				leafPlan,
			),
		);

		expect(() => root.render(Rows, undefined)).toThrow(/compact.*binding|binding.*compact/i);
		expect(container.children).toEqual([]);
		expect(container.commits).toHaveLength(0);
		expect(container.instanceCount).toBe(0);
		expect(source.listenerCount).toBe(0);
		root.unmount();
	});

	it('reads the latest source in an explicit render and disconnects on unmount', () => {
		const source = createSource(1);
		const container = createObjectContainer();
		const pending: Array<() => void> = [];
		const root = createUniversalRoot(container, createObjectDriver(), {
			scheduleMicrotask: (callback) => pending.push(callback),
		});
		const Scene = defineUniversalComponent('object', (props: { label: string }) =>
			universalValue(rowPlan, [universalHostBinding(source, (value) => value), props.label]),
		);

		root.render(Scene, { label: 'before' });
		const row = container.children[0];
		const retiredListener = source.captureListener();
		source.set(2);
		root.render(Scene, { label: 'after' });
		expect(row.props).toMatchObject({ active: 2, label: 'after' });
		for (const callback of pending.splice(0)) callback();
		expect(row.props).toMatchObject({ active: 2, label: 'after' });

		root.unmount();
		expect(container.children).toEqual([]);
		expect(source.listenerCount).toBe(0);
		const accepted = container.commits.length;
		flushUniversalSync(() => {
			source.set(3);
			retiredListener?.();
		});
		for (const callback of pending.splice(0)) callback();
		expect(container.children).toEqual([]);
		expect(container.commits).toHaveLength(accepted);
	});

	it('allows a surviving row to update after a queued row was removed', () => {
		const first = createSource(0);
		const second = createSource(0);
		const container = createObjectContainer();
		const pending: Array<() => void> = [];
		const root = createUniversalRoot(container, createObjectDriver(), {
			scheduleMicrotask: (callback) => pending.push(callback),
		});
		const Scene = defineUniversalComponent('object', (props: { showFirst: boolean }) => [
			props.showFirst
				? universalValue(rowPlan, [universalHostBinding(first, (value) => value), 'first'], 'first')
				: null,
			universalValue(rowPlan, [universalHostBinding(second, (value) => value), 'second'], 'second'),
		]);
		const drain = () => {
			for (let index = 0; index < 20 && pending.length !== 0; index++) pending.shift()!();
			expect(pending).toEqual([]);
		};

		root.render(Scene, { showFirst: true });
		const surviving = container.children[1];
		first.set(1);
		root.render(Scene, { showFirst: false });
		expect(container.children).toEqual([surviving]);
		expect(first.listenerCount).toBe(0);
		drain();

		second.set(2);
		drain();
		expect(surviving.props).toMatchObject({ active: 2, label: 'second' });
		root.unmount();
		expect(second.listenerCount).toBe(0);
	});

	it('keeps bound properties responsive after a scheduled component render fails', () => {
		const source = createSource(0);
		const container = createObjectContainer();
		const pending: Array<() => void> = [];
		const errors: unknown[] = [];
		const root = createUniversalRoot(container, createObjectDriver(), {
			scheduleMicrotask: (callback) => pending.push(callback),
			onUncaughtError: (error) => errors.push(error),
		});
		let fail!: () => void;
		const Scene = defineUniversalComponent('object', () => {
			const [broken, setBroken] = useState(false, 'broken');
			fail = () => setBroken(true);
			if (broken) throw new Error('component render failed');
			return universalValue(rowPlan, [universalHostBinding(source, (value) => value), 'accepted']);
		});
		const drain = () => {
			for (let index = 0; index < 20 && pending.length !== 0; index++) pending.shift()!();
			expect(pending).toEqual([]);
		};

		root.render(Scene, undefined);
		const row = container.children[0];
		try {
			source.set(1);
			fail();
			drain();
			expect(errors).toHaveLength(1);
			expect(errors[0]).toMatchObject({ message: 'component render failed' });
			expect(row.props).toMatchObject({ active: 1, label: 'accepted' });
			source.set(2);
			drain();
			expect(row.props.active).toBe(2);
		} finally {
			root.unmount();
		}
		expect(source.listenerCount).toBe(0);
	});

	it('publishes a bound value and ordinary state change together for one event', () => {
		const source = createSource(0);
		const container = createObjectContainer();
		const root = createUniversalRoot(container, createObjectDriver());
		const buttonPlan = universalPlan('object', {
			kind: 'host',
			type: 'button',
			propsSlot: 0,
		});
		const Scene = defineUniversalComponent('object', () => {
			const [changed, setChanged] = useState(false, 'changed');
			return [
				universalValue(rowPlan, [
					universalHostBinding(source, (value) => value),
					changed ? 'after' : 'before',
				]),
				universalValue(buttonPlan, [
					universalProps([
						[
							'set',
							'onSelect',
							() => {
								source.set(1);
								setChanged(true);
							},
						],
					]),
				]),
			];
		});

		root.render(Scene, undefined);
		const row = container.children[0];
		const before = container.commits.length;
		flushUniversalSync(() => container.dispatchEvent(container.children[1], 'select', undefined));
		expect(row.props).toMatchObject({ active: 1, label: 'after' });
		expect(container.commits).toHaveLength(before + 1);
		root.unmount();
	});

	it('keeps earlier accepted hosts responsive if a later new source fails', () => {
		const first = createSource(1);
		const second = {
			get() {
				return 2;
			},
			subscribe(_notify: () => void): () => void {
				throw new Error('source subscription failed');
			},
		};
		const container = createObjectContainer();
		const root = createUniversalRoot(container, createObjectDriver());
		const Scene = defineUniversalComponent('object', () => [
			universalValue(rowPlan, [universalHostBinding(first, (value) => value), 'first']),
			universalValue(rowPlan, [universalHostBinding(second, (value) => value), 'second']),
		]);

		expect(() => root.render(Scene, undefined)).toThrow('source subscription failed');
		expect(container.children).toHaveLength(2);
		expect(first.listenerCount).toBe(1);
		flushUniversalSync(() => first.set(3));
		expect(container.children[0].props.active).toBe(3);
		root.unmount();
		expect(first.listenerCount).toBe(0);
	});

	it('keeps a previously mounted bound host connected if another source fails', () => {
		const healthy = createSource(0);
		const stableBinding = universalHostBinding(healthy, (value) => value);
		const failing = {
			get: () => 0,
			subscribe(_notify: () => void): () => void {
				throw new Error('new source subscription failed');
			},
		};
		const container = createObjectContainer();
		const root = createUniversalRoot(container, createObjectDriver());
		const Scene = defineUniversalComponent('object', (props: { add: boolean }) => [
			universalValue(rowPlan, [stableBinding, 'existing'], 'existing'),
			props.add
				? universalValue(rowPlan, [universalHostBinding(failing, (value) => value), 'new'], 'new')
				: null,
		]);

		root.render(Scene, { add: false });
		const existing = container.children[0];
		expect(healthy.listenerCount).toBe(1);
		try {
			expect(() => root.render(Scene, { add: true })).toThrow('new source subscription failed');
			expect(container.children).toHaveLength(2);
			expect(container.children[0]).toBe(existing);
			expect(healthy.listenerCount).toBe(1);
			flushUniversalSync(() => healthy.set(1));
			expect(existing.props.active).toBe(1);
		} finally {
			root.unmount();
		}
		expect(healthy.listenerCount).toBe(0);
	});

	it('disconnects after a source read fails following subscription', () => {
		let subscribed = false;
		const listeners = new Set<() => void>();
		const source = {
			get() {
				if (subscribed) throw new Error('source read failed');
				return 1;
			},
			subscribe(notify: () => void) {
				listeners.add(notify);
				subscribed = true;
				return () => listeners.delete(notify);
			},
		};
		const container = createObjectContainer();
		const root = createUniversalRoot(container, createObjectDriver());
		const Scene = defineUniversalComponent('object', () =>
			universalValue(rowPlan, [universalHostBinding(source, (value) => value), 'first']),
		);

		expect(() => root.render(Scene, undefined)).toThrow('source read failed');
		expect(listeners.size).toBe(0);
		root.unmount();
	});

	it('disconnects every removed host when one source cleanup throws', () => {
		const fault = new Error('first source cleanup failed');
		const firstListeners = new Set<() => void>();
		let staleListener: () => void = () => {};
		let firstCleanups = 0;
		const first = {
			get: () => 0,
			subscribe(notify: () => void) {
				firstListeners.add(notify);
				staleListener = notify;
				return () => {
					firstListeners.delete(notify);
					firstCleanups++;
					notify();
					throw fault;
				};
			},
		};
		const second = createSource(1);
		const third = createSource(2);
		const container = createObjectContainer();
		const root = createUniversalRoot(container, createObjectDriver());
		const Rows = defineUniversalComponent('object', () => [
			universalValue(rowPlan, [universalHostBinding(first, (value) => value), 'first'], 'first'),
			universalValue(rowPlan, [universalHostBinding(second, (value) => value), 'second'], 'second'),
			universalValue(rowPlan, [universalHostBinding(third, (value) => value), 'third'], 'third'),
		]);

		root.render(Rows, undefined);
		expect(() => root.unmount()).toThrow(fault);
		expect(container.children).toEqual([]);
		expect(container.instanceCount).toBe(0);
		expect(firstListeners.size).toBe(0);
		expect(firstCleanups).toBe(1);
		expect([second.listenerCount, third.listenerCount]).toEqual([0, 0]);
		expect([second.unsubscriptionCount, third.unsubscriptionCount]).toEqual([1, 1]);
		const accepted = container.commits.length;
		flushUniversalSync(() => {
			staleListener();
			second.set(3);
			third.set(4);
		});
		expect(container.commits).toHaveLength(accepted);
		root.unmount();
		expect(firstCleanups).toBe(1);
	});

	it('publishes a queued binding after an accepted scheduled host commit fails', () => {
		const source = createSource(0);
		const container = createObjectContainer();
		const baseDriver = createObjectDriver();
		const fault = new Error('host apply failed after acceptance');
		let failOnce = true;
		const driver = {
			...baseDriver,
			prepareBatch(
				target: typeof container,
				batch: (typeof container.commits)[number],
				context: Parameters<typeof baseDriver.prepareBatch>[2],
			) {
				const prepared = baseDriver.prepareBatch(target, batch, context);
				if (
					!batch.commands.some(
						(command) => command.op === 'update' && command.props.value === 'after',
					)
				) {
					return prepared;
				}
				return {
					...prepared,
					apply() {
						prepared.apply();
						if (failOnce) {
							failOnce = false;
							throw fault;
						}
					},
				};
			},
		};
		const pending: Array<() => void> = [];
		const thrown: unknown[] = [];
		const root = createUniversalRoot(container, driver, {
			scheduleMicrotask: (callback) => pending.push(callback),
		});
		const stagePlan = universalPlan('object', {
			kind: 'host',
			type: 'stage',
			bindings: [['value', 0]],
		});
		const Bound = memo(
			defineUniversalComponent('object', () =>
				universalValue(rowPlan, [universalHostBinding(source, (value) => value), 'bound']),
			),
		);
		let updateStage!: () => void;
		const Scene = defineUniversalComponent('object', () => {
			const [stage, setStage] = useState('before', 'stage');
			updateStage = () => setStage('after');
			return [universalComponent('object', Bound), universalValue(stagePlan, [stage])];
		});
		const drain = () => {
			for (let index = 0; index < 20 && pending.length !== 0; index++) {
				try {
					pending.shift()!();
				} catch (error) {
					thrown.push(error);
				}
			}
			expect(pending).toEqual([]);
		};

		root.render(Scene, undefined);
		const row = container.children[0];
		try {
			source.set(1);
			updateStage();
			drain();
			expect(thrown).toEqual([fault]);
			expect(container.children[0]).toBe(row);
			expect(container.children[1].props.value).toBe('after');
			expect(row.props.active).toBe(1);
			source.set(2);
			drain();
			expect(row.props.active).toBe(2);
		} finally {
			root.unmount();
		}
		expect(source.listenerCount).toBe(0);
	});

	it('reports both an accepted host failure and a queued source read failure', () => {
		const backing = createSource(0);
		const hostError = new Error('accepted host apply failed');
		const sourceError = new Error('bound source read failed');
		let failNextRead = false;
		const source = {
			get() {
				if (failNextRead) {
					failNextRead = false;
					throw sourceError;
				}
				return backing.get();
			},
			subscribe(notify: () => void) {
				return backing.subscribe(notify);
			},
		};
		const container = createObjectContainer();
		const baseDriver = createObjectDriver();
		const driver = {
			...baseDriver,
			prepareBatch(
				target: typeof container,
				batch: (typeof container.commits)[number],
				context: Parameters<typeof baseDriver.prepareBatch>[2],
			) {
				const prepared = baseDriver.prepareBatch(target, batch, context);
				if (
					!batch.commands.some(
						(command) => command.op === 'update' && command.props.value === 'after',
					)
				) {
					return prepared;
				}
				return {
					...prepared,
					apply() {
						prepared.apply();
						failNextRead = true;
						backing.set(1);
						throw hostError;
					},
				};
			},
		};
		const root = createUniversalRoot(container, driver);
		const stagePlan = universalPlan('object', {
			kind: 'host',
			type: 'stage',
			bindings: [['value', 0]],
		});
		const bound = universalHostBinding(source, (value) => value);
		const Bound = memo(
			defineUniversalComponent('object', () => universalValue(rowPlan, [bound, 'bound'])),
		);
		let updateStage!: () => void;
		const Scene = defineUniversalComponent('object', () => {
			const [stage, setStage] = useState('before', 'stage');
			updateStage = () => setStage('after');
			return [universalComponent('object', Bound), universalValue(stagePlan, [stage])];
		});

		root.render(Scene, undefined);
		const row = container.children[0];
		try {
			let reported: unknown;
			try {
				flushUniversalSync(() => updateStage());
			} catch (error) {
				reported = error;
			}
			expect(reported).toBeInstanceOf(AggregateError);
			expect((reported as AggregateError).errors).toEqual([hostError, sourceError]);
			expect(container.children[1].props.value).toBe('after');
			expect(row.props.active).toBe(0);
			flushUniversalSync(() => backing.set(2));
			expect(row.props.active).toBe(2);
		} finally {
			root.unmount();
		}
		expect(backing.listenerCount).toBe(0);
	});
});

describe('universal in-process host mutations and mutableBatches', () => {
	const textPlan = universalPlan('object', {
		kind: 'host',
		type: 'box',
		bindings: [['label', 0]],
		children: [
			{
				kind: 'host',
				type: '#text',
				bindings: [['value', 1]],
			},
		],
	});

	const setObjectNodeProps = (
		driver: ReturnType<typeof createObjectDriver>,
		container: ReturnType<typeof createObjectContainer>,
		id: number,
		nextProps: Record<string, unknown>,
	) => {
		const node = driver.getPublicInstance(container, id) as {
			props: Record<string, unknown>;
		} | null;
		if (node) node.props = nextProps;
	};

	it('commits bound text and prop updates directly via driver.mutations and calls resetAfterCommit once', () => {
		const scope = createScope({ scopeKey: 'host-mutations-direct' });
		const label$ = scope.signal$('label', 'initial');
		const count$ = scope.signal$('count', 1);
		const container = createObjectContainer();
		const baseDriver = createObjectDriver();
		let prepareBatchCalls = 0;
		let resetCalls = 0;
		let noopReturn = false;
		const textMutations: Array<{ id: number; value: string; cached: boolean }> = [];
		const propMutations: Array<{
			id: number;
			type: string;
			name: string;
			value: unknown;
			cached: boolean;
		}> = [];

		const driver = {
			...baseDriver,
			capabilities: { ...baseDriver.capabilities, text: 'host' as const },
			prepareBatch(
				target: typeof container,
				batch: (typeof container.commits)[number],
				context: Parameters<typeof baseDriver.prepareBatch>[2],
			) {
				prepareBatchCalls++;
				return baseDriver.prepareBatch(target, batch, context);
			},
			mutations: {
				commitTextUpdate(id: number, value: string, record: { hostState: unknown }) {
					const cached = record.hostState !== undefined;
					if (!cached) record.hostState = { handle: `text:${id}` };
					textMutations.push({ id, value, cached });
					const node = baseDriver.getPublicInstance(container, id);
					if (node) setObjectNodeProps(baseDriver, container, id, { ...node.props, value });
					return noopReturn ? (2 as const) : (1 as const);
				},
				commitPropUpdate(
					id: number,
					type: string,
					name: string,
					value: unknown,
					nextProps: Readonly<Record<string, unknown>>,
					record: { hostState: unknown },
				) {
					const cached = record.hostState !== undefined;
					if (!cached) record.hostState = { handle: `prop:${id}` };
					propMutations.push({ id, type, name, value, cached });
					setObjectNodeProps(baseDriver, container, id, { ...nextProps });
					return noopReturn ? (2 as const) : (1 as const);
				},
				resetAfterCommit() {
					resetCalls++;
				},
			},
		};

		const root = createUniversalRoot(container, driver);
		const Scene = defineUniversalComponent('object', () =>
			universalValue(textPlan, [
				universalHostBinding(label$, (v) => v),
				universalHostBinding(count$, (v) => `count:${v}`),
			]),
		);

		try {
			root.render(Scene, undefined);
			expect(prepareBatchCalls).toBe(1);
			expect(resetCalls).toBe(0);

			flushUniversalSync(() => {
				label$.set('updated');
				count$.set(2);
			});
			expect(prepareBatchCalls).toBe(1);
			expect(resetCalls).toBe(1);
			expect(textMutations).toEqual([
				{ id: container.children[0].children[0].id, value: 'count:2', cached: false },
			]);
			expect(propMutations).toEqual([
				{
					id: container.children[0].id,
					type: 'box',
					name: 'label',
					value: 'updated',
					cached: false,
				},
			]);
			expect(container.children[0].props.label).toBe('updated');
			expect(container.children[0].children[0].props.value).toBe('count:2');

			// Status 2 (no-op) skips resetAfterCommit while preserving record.hostState.
			noopReturn = true;
			flushUniversalSync(() => {
				label$.set('noop-update');
				count$.set(3);
			});
			expect(prepareBatchCalls).toBe(1);
			expect(resetCalls).toBe(1);
			expect(textMutations[1].cached).toBe(true);
			expect(propMutations[1].cached).toBe(true);
		} finally {
			root.unmount();
			scope.dispose();
		}
	});

	it('falls back to prepareBatch for unhandled props (status 0) while preserving mixed direct mutations', () => {
		const scope = createScope({ scopeKey: 'host-mutations-fallback' });
		const direct$ = scope.signal$('direct', 'a');
		const batch$ = scope.signal$('batch', 1);
		const container = createObjectContainer();
		const baseDriver = createObjectDriver();
		let prepareBatchCalls = 0;
		let resetCalls = 0;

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
					_value: unknown,
					nextProps: Readonly<Record<string, unknown>>,
				) {
					if (name === 'label') {
						setObjectNodeProps(baseDriver, container, id, { ...nextProps });
						return 1 as const;
					}
					return 0 as const;
				},
				resetAfterCommit() {
					resetCalls++;
				},
			},
		};

		const root = createUniversalRoot(container, driver);
		const Scene = defineUniversalComponent('object', () => [
			universalValue(rowPlan, [0, universalHostBinding(direct$, (v) => v)]),
			universalValue(rowPlan, [universalHostBinding(batch$, (v) => v), 'fallback']),
		]);

		try {
			root.render(Scene, undefined);
			expect(prepareBatchCalls).toBe(1);

			flushUniversalSync(() => {
				direct$.set('b');
				batch$.set(2);
			});
			expect(prepareBatchCalls).toBe(2);
			expect(resetCalls).toBe(1);
			expect(container.children[0].props).toEqual({ active: 0, label: 'b' });
			expect(container.children[1].props).toEqual({ active: 2, label: 'fallback' });
		} finally {
			root.unmount();
			scope.dispose();
		}
	});

	it('handles direct mutations safely after a parent re-render replaces frozen record.props', () => {
		const scope = createScope({ scopeKey: 'host-mutations-rerender' });
		const label$ = scope.signal$('label', 'v1');
		const container = createObjectContainer();
		const baseDriver = createObjectDriver();
		let resetCalls = 0;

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
					setObjectNodeProps(baseDriver, container, id, { ...nextProps });
					return 1 as const;
				},
				resetAfterCommit() {
					resetCalls++;
				},
			},
		};

		let setActive!: (value: number) => void;
		const root = createUniversalRoot(container, driver);
		const Scene = defineUniversalComponent('object', () => {
			const [active, updateActive] = useState(0, 'active');
			setActive = updateActive;
			return universalValue(rowPlan, [active, universalHostBinding(label$, (v) => v)]);
		});

		try {
			root.render(Scene, undefined);
			flushUniversalSync(() => label$.set('v2'));
			expect(container.children[0].props).toEqual({ active: 0, label: 'v2' });

			// Parent re-render replaces record.props with a fresh frozen object.
			flushUniversalSync(() => setActive(1));
			expect(Object.isFrozen(container.children[0].props)).toBe(true);
			expect(container.children[0].props).toEqual({ active: 1, label: 'v2' });

			// Next direct mutation copy-on-writes cleanly instead of mutating frozen props.
			flushUniversalSync(() => label$.set('v3'));
			expect(resetCalls).toBe(2);
			expect(container.children[0].props).toEqual({ active: 1, label: 'v3' });
		} finally {
			root.unmount();
			scope.dispose();
		}
	});

	it('skips freezing transient batches when capabilities.mutableBatches is enabled without a transport', () => {
		const source = createSource(0);
		const container = createObjectContainer();
		const baseDriver = createObjectDriver();
		const observedFrozen: boolean[] = [];

		const mutableDriver = {
			...baseDriver,
			capabilities: { ...baseDriver.capabilities, mutableBatches: true },
			prepareBatch(
				target: typeof container,
				batch: (typeof container.commits)[number],
				context: Parameters<typeof baseDriver.prepareBatch>[2],
			) {
				observedFrozen.push(Object.isFrozen(batch) || Object.isFrozen(batch.commands));
				return baseDriver.prepareBatch(target, batch, context);
			},
		};

		const root = createUniversalRoot(container, mutableDriver);
		const Scene = defineUniversalComponent('object', () =>
			universalValue(rowPlan, [universalHostBinding(source, (v) => v), 'mutable']),
		);

		try {
			root.render(Scene, undefined);
			flushUniversalSync(() => source.set(1));
			expect(observedFrozen).toEqual([false, false]);
		} finally {
			root.unmount();
		}

		// With a transport attached, batches remain frozen even if mutableBatches is true.
		const transportContainer = createObjectContainer();
		const transportFrozen: boolean[] = [];
		let setActive!: (value: number) => void;
		const StatefulScene = defineUniversalComponent('object', () => {
			const [active, updateActive] = useState(0, 'active');
			setActive = updateActive;
			return universalValue(rowPlan, [active, 'transported']);
		});
		const transportRoot = createUniversalRoot(
			transportContainer,
			{
				...baseDriver,
				capabilities: { ...baseDriver.capabilities, mutableBatches: true },
			},
			{
				transport: {
					prepareBatch(_target, batch, prepare) {
						transportFrozen.push(Object.isFrozen(batch) && Object.isFrozen(batch.commands));
						return prepare(batch);
					},
				},
			},
		);
		try {
			transportRoot.render(StatefulScene, undefined);
			flushUniversalSync(() => setActive(1));
			expect(transportFrozen).toEqual([true, true]);
		} finally {
			transportRoot.unmount();
		}
	});

	it('ignores driver.mutations when a prop codec or update classifier is attached', () => {
		const source = createSource(0);
		const baseDriver = createObjectDriver();
		const Scene = defineUniversalComponent('object', () =>
			universalValue(rowPlan, [universalHostBinding(source, (v) => v), 'guarded']),
		);

		for (const mode of ['codec', 'updates'] as const) {
			const container = createObjectContainer();
			let mutationCalls = 0;
			let batchCalls = 0;
			const driver = {
				...baseDriver,
				...(mode === 'codec'
					? {
							props: {
								encode: ({ value }: { value: unknown }) => ({ kind: 'value' as const, value }),
							},
						}
					: {}),
				...(mode === 'updates'
					? {
							updates: {
								classify: () => 'update' as const,
							},
						}
					: {}),
				prepareBatch(
					target: typeof container,
					batch: (typeof container.commits)[number],
					context: Parameters<typeof baseDriver.prepareBatch>[2],
				) {
					batchCalls++;
					return baseDriver.prepareBatch(target, batch, context);
				},
				mutations: {
					commitTextUpdate() {
						mutationCalls++;
						return 1 as const;
					},
					commitPropUpdate() {
						mutationCalls++;
						return 1 as const;
					},
					resetAfterCommit() {
						mutationCalls++;
					},
				},
			};
			const root = createUniversalRoot(container, driver);
			try {
				root.render(Scene, undefined);
				flushUniversalSync(() => source.set(source.get() + 1));
				expect(mutationCalls).toBe(0);
				expect(batchCalls).toBe(2);
			} finally {
				root.unmount();
			}
		}
	});

	it('calls resetAfterCommit for direct mutations when the rest of the flush fails', () => {
		const direct = createSource('a');
		const batched = createSource('x');
		const applyFault = new Error('accepted host apply failed');
		const hookFault = new Error('commitPropUpdate failed');
		const resetFault = new Error('resetAfterCommit failed');
		const prepareFault = new Error('prepareBatch failed');
		const container = createObjectContainer();
		const baseDriver = createObjectDriver();
		let resetCalls = 0;
		let failReset = false;
		let failPrepare = false;
		const driver = {
			...baseDriver,
			prepareBatch(
				target: typeof container,
				batch: (typeof container.commits)[number],
				context: Parameters<typeof baseDriver.prepareBatch>[2],
			) {
				if (failPrepare) throw prepareFault;
				const prepared = baseDriver.prepareBatch(target, batch, context);
				if (!batch.commands.some((command) => command.op === 'update')) return prepared;
				return {
					...prepared,
					apply() {
						prepared.apply();
						throw applyFault;
					},
				};
			},
			mutations: {
				commitTextUpdate: () => 0 as const,
				commitPropUpdate(
					id: number,
					_type: string,
					_name: string,
					value: unknown,
					nextProps: Readonly<Record<string, unknown>>,
				) {
					if (value === 'throw') throw hookFault;
					// The command batch carries the second row.
					if (value === 'y') return 0 as const;
					setObjectNodeProps(baseDriver, container, id, { ...nextProps });
					return 1 as const;
				},
				resetAfterCommit() {
					resetCalls++;
					if (failReset) throw resetFault;
				},
			},
		};
		const root = createUniversalRoot(container, driver);
		const Scene = defineUniversalComponent('object', () => [
			universalValue(rowPlan, [0, universalHostBinding(direct, (v) => v)]),
			universalValue(rowPlan, [0, universalHostBinding(batched, (v) => v)]),
		]);

		try {
			root.render(Scene, undefined);

			// The fallback batch is accepted, then its apply throws.
			expect(() =>
				flushUniversalSync(() => {
					direct.set('b');
					batched.set('y');
				}),
			).toThrow(applyFault);
			expect(container.children[0].props.label).toBe('b');
			expect(container.children[1].props.label).toBe('y');
			expect(resetCalls).toBe(1);

			// A later hook throws; a throwing reset does not replace the flush's error.
			failReset = true;
			expect(() =>
				flushUniversalSync(() => {
					direct.set('c');
					batched.set('throw');
				}),
			).toThrow(hookFault);
			expect(container.children[0].props.label).toBe('c');
			expect(resetCalls).toBe(2);

			// prepareBatch rejects the fallback batch before anything is accepted.
			failReset = false;
			failPrepare = true;
			expect(() =>
				flushUniversalSync(() => {
					direct.set('d');
					batched.set('y');
				}),
			).toThrow(prepareFault);
			expect(container.children[0].props.label).toBe('d');
			expect(resetCalls).toBe(3);
		} finally {
			failPrepare = false;
			root.unmount();
		}
	});
});

describe('host bindings while a transition waits or is paused', () => {
	// `budgetUnits: 1` yields to the host before nearly every row.
	let clock: TestClock | null = null;
	afterEach(() => {
		clock?.uninstall();
		clock = null;
	});

	const styledPlan = universalPlan('object', {
		kind: 'host',
		type: 'row',
		bindings: [
			['style', 0],
			['label', 1],
		],
	});
	const rowFault = new Error('row render failed');

	/**
	 * A heading bound to `beside`, then twenty rows whose first prop is `bind`'s
	 * result and whose label a transition changes. `bind` is called per row render:
	 * returning one shared binding keeps the rows' connections across renders, as
	 * a signal handle does. The label 'broken' makes the last row throw.
	 */
	function pausedRows(
		bind: (index: number) => unknown,
		driver: ReturnType<typeof createObjectDriver> = createObjectDriver(),
		container = createObjectContainer(),
		plan = rowPlan,
	) {
		clock = installTestClock({ budgetUnits: 1 });
		const microtasks: Array<() => void> = [];
		const tasks: Array<() => void> = [];
		let setLabel!: (label: string) => void;
		let setHeading!: (heading: string) => void;
		const beside = createSource(0);
		const Row = defineUniversalComponent('object', (props: { label: string; index: number }) => {
			if (props.label === 'broken' && props.index === 19) throw rowFault;
			return universalValue(plan, [bind(props.index), props.label]);
		});
		const Scene = defineUniversalComponent('object', () => {
			const [label, setLabelState] = useState('old', 'label');
			const [heading, setHeadingState] = useState('h0', 'heading');
			setLabel = setLabelState;
			setHeading = setHeadingState;
			return [
				universalValue(rowPlan, [universalHostBinding(beside, (value) => value), heading]),
				...Array.from({ length: 20 }, (_, index) =>
					universalComponent('object', Row, { label, index }, `row-${index}`),
				),
			];
		});
		const root = createUniversalRoot(container, driver, {
			scheduleMicrotask: (callback) => void microtasks.push(callback),
			scheduleTask: (callback) => void tasks.push(callback),
		});
		const flushMicrotasks = () => {
			for (let count = 0; microtasks.length > 0; count++) {
				if (count > 100) throw new Error('Microtasks did not stabilize.');
				microtasks.shift()!();
			}
		};
		const flushTask = () => {
			tasks.shift()!();
			flushMicrotasks();
		};
		root.render(Scene, undefined);
		return {
			container,
			root,
			tasks,
			beside,
			flushMicrotasks,
			/** Starts the transition to `label` and stops after its first slice. */
			pause(label = 'new') {
				startTransition(() => setLabel(label));
				flushMicrotasks();
				flushTask();
				expect(tasks).toHaveLength(1);
			},
			/** Runs the next host task, then the microtasks it queued, as a host does. */
			flushTask,
			flushTasks() {
				flushMicrotasks();
				for (let count = 0; tasks.length > 0; count++) {
					if (count > 100) throw new Error('Host tasks did not stabilize.');
					flushTask();
				}
			},
			relabel: (label: string) => startTransition(() => setLabel(label)),
			setHeading: (heading: string) => setHeading(heading),
			heading: () => container.children[0].props['label'],
			active: () => [...new Set(container.children.slice(1).map((row) => row.props['active']))],
			labels: () => [...new Set(container.children.slice(1).map((row) => row.props['label']))],
			versions: () => container.commits.map((batch) => batch.version),
		};
	}

	type PausedRows = ReturnType<typeof pausedRows>;

	/** An object driver that also applies binding updates through `driver.mutations`. */
	function mutatingDriver(container: ReturnType<typeof createObjectContainer>) {
		const base = createObjectDriver();
		const setProps = (id: number, props: Readonly<Record<string, unknown>>) => {
			(base.getPublicInstance(container, id) as { props: unknown }).props = props;
		};
		const log = { resets: 0 };
		const driver = {
			...base,
			mutations: {
				commitTextUpdate: () => 0 as const,
				commitPropUpdate(
					id: number,
					_type: string,
					_name: string,
					_value: unknown,
					nextProps: Readonly<Record<string, unknown>>,
				) {
					setProps(id, { ...nextProps });
					return 1 as const;
				},
				prepareStyleEntry: (id: number) => id,
				commitStyleEntry(id: unknown, key: string, value: unknown) {
					const { props } = base.getPublicInstance(container, id as number)!;
					setProps(id as number, { ...props, style: { [key]: value } });
					return true;
				},
				resetAfterCommit() {
					log.resets++;
				},
			},
		};
		return { driver, log };
	}

	it('publishes a write made between two slices before the next one', () => {
		const source = createSource(0);
		const rows = pausedRows(() => universalHostBinding(source, (value) => value));
		try {
			rows.pause();

			source.set(1);
			rows.flushMicrotasks();
			expect(rows.active()).toEqual([1]);
			// The transition is still paused: its label waits for the last slice.
			expect(rows.labels()).toEqual(['old']);
			expect(rows.tasks).toHaveLength(1);

			rows.flushTasks();
			expect(rows.active()).toEqual([1]);
			expect(rows.labels()).toEqual(['new']);
		} finally {
			rows.root.unmount();
		}
		expect(source.listenerCount).toBe(0);
	});

	// A signal handle binds through one shared object, as a binding created outside
	// the render does. Rows that rendered before the write hold the older value.
	it.each(['a signal handle', 'a binding created once'])(
		'ends on a value written between two slices for %s',
		(kind) => {
			enableUniversalNativeReads();
			const scope = createScope({ scopeKey: `paused-binding ${kind}` });
			const source$ = scope.signal$('source', 0);
			const custom = createSource(0);
			const binding = universalHostBinding(custom, (value) => value);
			const rows = pausedRows(() => (kind === 'a signal handle' ? source$ : binding));
			try {
				rows.pause();

				source$.set(1);
				custom.set(1);
				rows.flushMicrotasks();
				expect(rows.active()).toEqual([1]);
				expect(rows.labels()).toEqual(['old']);

				rows.flushTasks();
				expect(rows.labels()).toEqual(['new']);
				expect(rows.active()).toEqual([1]);
			} finally {
				rows.root.unmount();
				scope.dispose();
			}
		},
	);

	it('applies driver.mutations for a write made between two slices', () => {
		const source = createSource(0);
		const container = createObjectContainer();
		const { driver, log } = mutatingDriver(container);
		const rows = pausedRows(
			() => universalHostBinding(source, (value) => value),
			driver,
			container,
		);
		try {
			rows.pause();
			source.set(1);
			rows.flushMicrotasks();
			expect(rows.active()).toEqual([1]);
			expect(rows.labels()).toEqual(['old']);
			// A later slice that finds nothing changed applies nothing.
			rows.flushTask();
			expect(log.resets).toBe(1);

			rows.flushTasks();
			expect(rows.active()).toEqual([1]);
			expect(rows.labels()).toEqual(['new']);
		} finally {
			rows.root.unmount();
		}
	});

	it('publishes a write made before a transition’s first task', () => {
		const source = createSource(0);
		const rows = pausedRows(() => universalHostBinding(source, (value) => value));
		try {
			rows.relabel('new');
			rows.flushMicrotasks();
			expect(rows.tasks).toHaveLength(1);

			source.set(1);
			rows.flushMicrotasks();
			expect(rows.active()).toEqual([1]);
			expect(rows.labels()).toEqual(['old']);

			rows.flushTasks();
			expect(rows.active()).toEqual([1]);
			expect(rows.labels()).toEqual(['new']);
		} finally {
			rows.root.unmount();
		}
	});

	it('finishes a paused transition on a synchronous drain after a binding flush', () => {
		const source = createSource(0);
		const rows = pausedRows(() => universalHostBinding(source, (value) => value));
		try {
			rows.pause();
			source.set(1);
			rows.flushMicrotasks();
			expect(rows.labels()).toEqual(['old']);

			flushUniversalSync(() => {});
			expect(rows.labels()).toEqual(['new']);
			expect(rows.active()).toEqual([1]);
		} finally {
			rows.root.unmount();
		}
	});

	it('publishes a write after the commit of urgent work already scheduled', () => {
		const source = createSource(0);
		const rows = pausedRows(() => universalHostBinding(source, (value) => value));
		try {
			rows.pause();
			source.set(1);
			rows.setHeading('h1');
			rows.flushMicrotasks();
			expect(rows.heading()).toBe('h1');
			expect(rows.active()).toEqual([1]);
			expect(rows.labels()).toEqual(['old']);
			// The urgent commit's batch, then the binding's own.
			const [urgent, bound] = rows.container.commits.slice(-2);
			expect(urgent.commands).toHaveLength(1);
			expect(bound.commands).toHaveLength(20);

			rows.flushTasks();
			expect(rows.labels()).toEqual(['new']);
			expect(rows.active()).toEqual([1]);
		} finally {
			rows.root.unmount();
		}
	});

	it('unmounts cleanly while paused after a binding flush', () => {
		const source = createSource(0);
		const rows = pausedRows(() => universalHostBinding(source, (value) => value));
		rows.pause();
		source.set(1);
		rows.flushMicrotasks();
		rows.root.unmount();
		expect(rows.container.children).toHaveLength(0);
		expect(source.listenerCount).toBe(0);
		source.set(2);
		expect(() => rows.flushTasks()).not.toThrow();
		expect(rows.container.children).toHaveLength(0);
	});

	it('sends no batch for later slices that find nothing changed', () => {
		const source = createSource(0);
		const binding = universalHostBinding(source, (value) => value);
		const rows = pausedRows(() => binding);
		try {
			rows.pause();
			source.set(1);
			rows.flushMicrotasks();
			expect(rows.versions()).toEqual([1, 2]);
			while (rows.tasks.length > 0) {
				expect(rows.versions()).toEqual([1, 2]);
				rows.flushTask();
			}
			// The transition, then the rows it rendered before the write.
			expect(rows.versions()).toEqual([1, 2, 3, 4]);
			expect(rows.active()).toEqual([1]);
		} finally {
			rows.root.unmount();
		}
	});

	it('publishes a value that never compares equal once per write while paused', () => {
		const source = createSource(0);
		const binding = universalHostBinding(source, (value) => new Date(value));
		const rows = pausedRows(() => binding);
		const times = () => [...new Set((rows.active() as Date[]).map(Number))];
		try {
			rows.pause();
			const before = rows.versions().length;
			source.set(1);
			rows.flushMicrotasks();
			expect(times()).toEqual([1]);
			rows.flushTask();
			rows.flushTask();
			expect(rows.versions()).toHaveLength(before + 1);
			rows.flushTasks();
			expect(rows.labels()).toEqual(['new']);
			expect(times()).toEqual([1]);
		} finally {
			rows.root.unmount();
		}
	});

	it('ends on a style entry written between two slices', () => {
		enableUniversalNativeReads();
		const scope = createScope({ scopeKey: 'paused-style-entry' });
		const opacity$ = scope.signal$('opacity', 0);
		const style = { opacity: opacity$ };
		const container = createObjectContainer();
		const { driver } = mutatingDriver(container);
		// One bound row: the entry path takes only a style bound to a single host.
		const rows = pausedRows((index) => (index === 0 ? style : null), driver, container, styledPlan);
		try {
			rows.pause();
			opacity$.set(1);
			rows.flushMicrotasks();
			expect(container.children[1].props['style']).toEqual({ opacity: 1 });
			rows.flushTasks();
			expect(rows.labels()).toEqual(['new']);
			expect(container.children[1].props['style']).toEqual({ opacity: 1 });
		} finally {
			rows.root.unmount();
			scope.dispose();
		}
	});

	it.each([
		['urgent work preempts it', 'new', (rows: PausedRows) => rows.setHeading('h1')],
		['a newer transition restarts it', 'new', (rows: PausedRows) => rows.relabel('new')],
		['a later slice throws', 'broken', () => {}],
	] as const)('keeps a value published in a pause when %s', (_name, label, interrupt) => {
		const source = createSource(0);
		let reads = 0;
		const counted = {
			get() {
				reads++;
				return source.get();
			},
			subscribe: source.subscribe,
		};
		const binding = universalHostBinding(counted, (value) => value);
		const rows = pausedRows(() => binding);
		try {
			rows.pause(label);
			source.set(1);
			rows.flushMicrotasks();
			interrupt(rows);
			rows.flushMicrotasks();
			expect(rows.active()).toEqual([1]);
			if (label === 'broken') expect(() => rows.flushTasks()).toThrow(rowFault);
			rows.flushTasks();
			expect(rows.active()).toEqual([1]);
			expect(rows.labels()).toEqual([label === 'broken' ? 'old' : label]);

			// No row is still waiting to be read again: another source's flush reads none.
			reads = 0;
			const batches = rows.versions().length;
			rows.beside.set(1);
			rows.flushMicrotasks();
			expect(rows.container.children[0].props['active']).toBe(1);
			expect(rows.versions()).toHaveLength(batches + 1);
			expect(reads).toBe(0);
		} finally {
			rows.root.unmount();
		}
	});

	describe.each([
		['outside a pause', false],
		['inside a pause', true],
	] as const)('a host failure %s', (_name, paused) => {
		const hostFault = new Error('host failed');
		function failingRows(step: 'prepareBatch' | 'apply') {
			const source = createSource(0);
			const binding = universalHostBinding(source, (value) => value);
			const base = createObjectDriver();
			const host = { fail: false, failures: 0 };
			const rows = pausedRows(() => binding, {
				...base,
				prepareBatch(...args: Parameters<typeof base.prepareBatch>) {
					const fault = () => {
						host.failures++;
						throw hostFault;
					};
					if (host.fail && step === 'prepareBatch') fault();
					const prepared = base.prepareBatch(...args);
					const fails = host.fail;
					return {
						...prepared,
						apply() {
							prepared.apply();
							if (fails) fault();
						},
					};
				},
			});
			if (paused) rows.pause();
			host.fail = true;
			source.set(1);
			expect(() => rows.flushMicrotasks()).toThrow(hostFault);
			// Nothing retries on its own, in microtasks or in a later slice.
			rows.flushMicrotasks();
			if (paused) rows.flushTask();
			expect(host.failures).toBe(1);
			host.fail = false;
			return { source, rows, host };
		}

		it('rejecting the batch is reported once, and the next write publishes', () => {
			const { source, rows, host } = failingRows('prepareBatch');
			try {
				expect(rows.active()).toEqual([0]);
				source.set(2);
				rows.flushMicrotasks();
				expect(rows.active()).toEqual([2]);
				rows.flushTasks();
				expect(rows.active()).toEqual([2]);
				expect(rows.labels()).toEqual([paused ? 'new' : 'old']);
				expect(host.failures).toBe(1);
			} finally {
				rows.root.unmount();
			}
		});

		it('rejecting the batch leaves the value to the next transition commit', () => {
			const { rows, host } = failingRows('prepareBatch');
			try {
				if (!paused) rows.relabel('new');
				rows.flushTasks();
				expect(rows.active()).toEqual([1]);
				expect(rows.labels()).toEqual(['new']);
				expect(host.failures).toBe(1);
			} finally {
				rows.root.unmount();
			}
		});

		it('after acceptance is reported once and keeps the accepted value', () => {
			const { source, rows, host } = failingRows('apply');
			try {
				expect(rows.active()).toEqual([1]);
				source.set(2);
				rows.flushMicrotasks();
				expect(rows.active()).toEqual([2]);
				rows.flushTasks();
				expect(rows.active()).toEqual([2]);
				expect(rows.labels()).toEqual([paused ? 'new' : 'old']);
				expect(host.failures).toBe(1);
			} finally {
				rows.root.unmount();
			}
		});
	});
});
