import { expect, it, onTestFinished } from 'vitest';
import {
	createScope,
	createFamily,
	createSignalMap,
	observeSignalChanges,
	ScopeDisposedError,
	SIGNAL_BINDING_READ,
	SIGNAL_BINDING_SUBSCRIBE,
	SignalWriteError,
} from 'octane/signals';
import { createKeylessScope, createSignalMap as createCoreMap } from 'octane/signals/core';
import { setNativeReadObserver, type NativeReadSource } from '../src/signals/read-protocol.js';

it('releases an empty key on last unlink and keeps older handles usable', () => {
	const scope = createScope({ scopeKey: 'readers' });
	onTestFinished(() => scope.dispose());
	const choices = createSignalMap<string, boolean>(scope);
	const a = choices.get('row');
	const b = choices.get('row');
	const seen: (boolean | undefined)[] = [];
	const stop = a.subscribe(() => seen.push(b.get()));
	const bound: (boolean | undefined)[] = [];
	const unbind = b[SIGNAL_BINDING_SUBSCRIBE](() => bound.push(a[SIGNAL_BINDING_READ]()));
	const live = choices.get('row');
	b.set(false);
	choices.get('row').set(undefined);
	stop();
	expect(choices.get('row')).toBe(live);
	unbind();
	const fresh = choices.get('row');
	expect(fresh).not.toBe(live);
	scope.set(fresh, true);
	expect(a.latest()).toBe(true);
	expect(b.snapshot()).toMatchObject({ status: 'ready', value: true });
	expect(scope.get(a)).toBe(true);
	a.set((v) => !v);
	expect(choices.snapshot()).toEqual(new Map([['row', false]]));
	expect(seen).toEqual([false, undefined]);
	expect(bound).toEqual(seen);
});

it('replays by key after release, without splitting an enclosing transaction', () => {
	const scope = createScope({ scopeKey: 'map' });
	const editor = createScope({ scopeKey: 'editor' });
	onTestFinished(() => scope.dispose());
	onTestFinished(() => editor.dispose());
	const choices = createSignalMap<string, boolean>(scope);
	const original = choices.get('row');
	original.set(true);
	const canceled = editor.transaction(() => {
		original.set(undefined);
		scope.transaction(() => choices.get('row').set(true));
	});
	expect(canceled.changes).toEqual([]);
	const edit = editor.transaction(() => original.set(undefined));
	const next = choices.get('row');
	expect(next).not.toBe(original);
	const heard: (boolean | undefined)[] = [];
	const stop = next.subscribe(() => heard.push(original.get()));
	edit.undo();
	expect(edit.changes[0].signal$.get()).toBe(true);
	expect(choices.snapshot()).toEqual(new Map([['row', true]]));
	edit.redo();
	stop();
	choices.get('row').set(false);
	expect(() =>
		editor.transaction<void>(() => {
			edit.undo();
			choices.get('row').set(undefined);
			throw new Error('abort');
		}),
	).toThrow('abort');
	expect(original.get()).toBe(false);
	expect(heard).toEqual([true, undefined]);
});

it.each([null, 'named'])('refreshes a cached %s derived read after a key is recreated', (key) => {
	const scope = createScope({ scopeKey: 'derived' });
	onTestFinished(() => scope.dispose());
	const choices = createSignalMap<string, boolean>(scope);
	const open$ = scope.derived$(key, () => choices.get('row').get() ?? false);
	expect(open$.get()).toBe(false);
	choices.get('row').set(true);
	expect(open$.get()).toBe(true);
	choices.get('row').set(undefined);
	expect(open$.get()).toBe(false);
	const heard: boolean[] = [];
	const stop = open$.subscribe(() => heard.push(open$.get()));
	choices.get('row').set(true);
	choices.get('row').set(undefined);
	stop();
	choices.get('row').set(true);
	expect(open$.get()).toBe(true);
	expect(heard).toEqual([true, false]);
});

it.each([false, true])('notifies both pre-read views of an unset key (reverse: %s)', (reverse) => {
	const scope = createScope({ scopeKey: 'two-views' });
	onTestFinished(() => scope.dispose());
	const choices = createSignalMap<string, boolean>(scope);
	const defaultOpen$ = scope.signal$(null, false);
	const view$ = () => scope.derived$(null, () => choices.get('row').get() ?? defaultOpen$.get());
	const views = [view$(), view$()];
	expect(views.map((view$) => view$.get())).toEqual([false, false]);
	if (reverse) views.reverse();
	const heard = views.map((view$) => {
		const changes: boolean[] = [];
		onTestFinished(view$.subscribe(() => changes.push(view$.get())));
		return changes;
	});

	// Reading a view again here could repair a missed notification.
	defaultOpen$.set(true);
	const edit = scope.transaction(() => choices.get('row').set(false));
	edit.undo();
	expect(heard).toEqual([
		[true, false, true],
		[true, false, true],
	]);
});

it('keeps an effect live when another reader retains a previously cleared handle', () => {
	const scope = createScope({ scopeKey: 'effect' });
	onTestFinished(() => scope.dispose());
	const choices = createSignalMap<string, boolean>(scope);
	const retained = choices.get('row');
	retained.set(true);
	retained.set(undefined);
	const defaultOpen$ = scope.signal$(null, false);
	const open$ = scope.derived$(null, () => choices.get('row').get() ?? defaultOpen$.get());
	expect(open$.get()).toBe(false);
	// Both handles are empty but the retained one has a different revision.
	onTestFinished(retained.subscribe(() => {}));
	const visible: boolean[] = [];
	onTestFinished(
		scope.effect(() => {
			visible.push(open$.get());
		}),
	);
	defaultOpen$.set(true);
	expect(visible).toEqual([false, true]);
});

it.each([
	[false, undefined],
	[undefined, false],
] as const)(
	'revalidates a speculative read when %s is replaced by %s at the same revision',
	(before, after) => {
		const scope = createScope({ scopeKey: 'same-revision' });
		onTestFinished(() => scope.dispose());
		const choices = createSignalMap<string, boolean>(scope);
		const old = choices.get('row');
		old.set(true);
		old.set(before);
		const open$ = scope.derived$(null, () => old.get() ?? true);
		expect(open$[SIGNAL_BINDING_READ]()).toBe(before ?? true);

		if (before !== undefined) old.set(undefined);
		const live = choices.get('row');
		onTestFinished(live.subscribe(() => {}));
		live.set(true);
		live.set(after);
		onTestFinished(open$[SIGNAL_BINDING_SUBSCRIBE](() => {}, undefined, true));
		expect(open$[SIGNAL_BINDING_READ]()).toBe(after ?? true);
	},
);

it('keeps a reader first linked by an updater on the key being written', () => {
	const scope = createScope({ scopeKey: 'update' });
	onTestFinished(() => scope.dispose());
	const choices = createSignalMap<string, boolean>(scope);
	const open$ = scope.derived$('open', () => choices.get('row').get() ?? false);
	const idle$ = scope.derived$(null, () => choices.get('row').get());
	choices.get('row').set(() => {
		idle$.get();
		return !open$.get();
	});
	expect(open$.get()).toBe(true);
	choices.get('row').set(false);
	expect(open$.get()).toBe(false);
});

it('revalidates a render that subscribes after the empty address was replaced', () => {
	const scope = createScope({ scopeKey: 'render' });
	onTestFinished(() => scope.dispose());
	const choices = createSignalMap<number, string>(scope);
	const old = choices.get(1);
	let source: NativeReadSource | undefined;
	const previous = setNativeReadObserver((input) => {
		source = input;
	});
	try {
		old.get();
	} finally {
		setNativeReadObserver(previous);
	}
	const version = source!.getVersion();
	const live = choices.get(1);
	const release = live.subscribe(() => {});
	expect(source!.getVersion()).not.toBe(version);
	const seen: (string | undefined)[] = [];
	const stop = source!.subscribe(() => seen.push(old.get()), true);
	release();
	choices.get(1).set('live');
	choices.get(1).set(undefined);
	stop();
	expect(seen).toEqual(['live', undefined]);
	expect(choices.get(1)).not.toBe(live);
});

it('publishes the final value if a watched setup clears a key inside its updater', () => {
	const scope = createScope({ scopeKey: 'nested' });
	onTestFinished(() => scope.dispose());
	const choices = createSignalMap<string, boolean>(scope);
	const row = choices.get('row');
	row.set(true);
	const gate$ = scope.signal$(null, false);
	const input$ = scope.signal$(null, false, { watched: () => row.set(undefined) });
	const active$ = scope.derived$(null, () => gate$.get() && input$.get());
	onTestFinished(active$.subscribe(() => {}));
	scope.batch(() => {
		gate$.set(true);
		row.set(() => active$.get());
	});
	expect(row.get()).toBe(false);
	expect(choices.snapshot()).toEqual(new Map([['row', false]]));
});

it('keeps members private to the map and alive through effect cleanup', () => {
	const scope = createScope({ scopeKey: 'lifetime' });
	const choices = createSignalMap<string, number>(scope);
	const held = choices.get('a');
	held.set(1);
	const family = createFamily(scope, (_id: string) => held);
	expect(() => family.get('other')).toThrow(TypeError);
	let last: number | undefined;
	scope.effect(() => () => {
		last = choices.snapshot().get('a');
	});
	scope.dispose();
	expect(last).toBe(1);
	expect(() => held.get()).toThrow(ScopeDisposedError);
});

it('tracks defined members across nested foreign transactions and selective undo', () => {
	const owner = createScope({ scopeKey: 'choices' });
	const outer = createScope({ scopeKey: 'editor' });
	onTestFinished(() => owner.dispose());
	onTestFinished(() => outer.dispose());
	const choices = createSignalMap<string, boolean>(owner);
	const a = choices.get('a');
	const b = choices.get('b');
	expect(choices.snapshot()).toEqual(new Map());
	const saved = new Map([['a', false]]);
	const edit = outer.transaction(() => {
		a.set(false);
		expect(choices.snapshot()).toEqual(saved);
		expect(() =>
			owner.transaction<void>(() => {
				a.set(undefined);
				choices.get('c').set(true);
				expect(choices.snapshot()).toEqual(new Map([['c', true]]));
				throw new Error('inner');
			}),
		).toThrow('inner');
		expect(choices.snapshot()).toEqual(saved);
	});
	const before = choices.snapshot();
	b.set(true);
	const both = new Map(saved).set('b', true);
	const onlyB = new Map([['b', true]]);
	outer.batch(() => {
		edit.undo();
		expect(choices.snapshot()).toEqual(onlyB);
		edit.redo();
		expect(choices.snapshot()).toEqual(both);
	});
	expect(() =>
		outer.transaction<void>(() => {
			owner.transaction(() => a.set(undefined));
			edit.undo();
			b.set(undefined);
			expect(choices.snapshot()).toEqual(new Map());
			throw new Error('outer');
		}),
	).toThrow('outer');
	expect(choices.snapshot()).toEqual(both);
	expect(before).toEqual(saved);
});

it('publishes membership with the value, before diagnostics and subscribers', () => {
	const scope = createScope({ scopeKey: 'delivery' });
	onTestFinished(() => scope.dispose());
	const choices = createSignalMap<string, number>(scope);
	const count = choices.get('count');
	const changes: Map<string, number>[] = [];
	const snapshots: Map<string, number>[] = [];
	onTestFinished(
		observeSignalChanges((cell, phase) => {
			if (cell === count && phase === 'change') changes.push(choices.snapshot());
		}),
	);
	onTestFinished(count.subscribe(() => snapshots.push(choices.snapshot())));
	const zero = new Map([['count', 0]]);
	const one = new Map([['count', 1]]);
	const edit = scope.transaction(() => {
		scope.set(count, 0);
		choices.get('count').set((n) => n! + 1);
	});
	edit.undo();
	edit.redo();
	expect(changes).toEqual([zero, one, new Map(), one]);
	expect(snapshots).toEqual([one, new Map(), one]);
	expect(() =>
		count.set(() => {
			throw new Error('failed');
		}),
	).toThrow('failed');
	expect(choices.snapshot()).toEqual(one);
});

it('keeps snapshot reads imperative and releases handles with a keyless scope', () => {
	const scope = createKeylessScope({ scopeKey: 'core' });
	const choices = createCoreMap<string, boolean>(scope);
	const empty = createCoreMap<string, number>(scope);
	const cell = choices.get('row');
	const edit = scope.transaction(() => cell.set(true));
	const seen: Map<string, boolean>[] = [];
	scope.effect(() => {
		seen.push(choices.snapshot());
	});
	const guarded = scope.derived$(null, () => cell.set(undefined));
	expect(() => guarded.get()).toThrow(SignalWriteError);
	expect(choices.snapshot().get('row')).toBe(true);
	cell.set(false);
	expect(seen).toEqual([new Map([['row', true]])]);
	const copy = choices.snapshot();
	copy.clear();
	expect(choices.snapshot().get('row')).toBe(false);
	scope.dispose();
	edit.undo();
	edit.redo();
	expect(() => cell.get()).toThrow(ScopeDisposedError);
	expect(() => choices.snapshot()).toThrow(ScopeDisposedError);
	expect(() => empty.snapshot()).toThrow(ScopeDisposedError);
});

it('preserves falsy entries and ignores canceled writes when replaying across maps', () => {
	const scope = createScope({ scopeKey: 'multiple' });
	onTestFinished(() => scope.dispose());
	const left = createSignalMap<number, string | null>(scope);
	const right = createSignalMap<number, boolean>(scope);
	const edit = scope.transaction(() => {
		for (let id = 0; id < 16; id++) left.get(id).set('');
		for (let id = 1; id < 16; id++) left.get(id).set(undefined);
		right.get(0).set(false);
	});
	left.get(1).set(null);
	edit.undo();
	expect(left.snapshot()).toEqual(new Map([[1, null]]));
	expect(right.snapshot().size).toBe(0);
	edit.redo();
	expect(left.snapshot()).toEqual(
		new Map([
			[0, ''],
			[1, null],
		]),
	);
	expect(right.snapshot()).toEqual(new Map([[0, false]]));
});
