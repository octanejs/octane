import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import * as ServerRuntime from 'octane/server';
import * as Signals from 'octane/signals';
import { createScope, type SignalHandle } from 'octane/signals';
import * as ClientSignals from 'octane/signals/client';
import * as ServerSignals from 'octane/signals/server';
import {
	createElement,
	createRoot,
	flushSync,
	hydrateRoot,
	use,
	type ComponentBody,
	type OctaneNode,
} from '../src/index.js';
import { forBlock, hostComponent } from '../src/internal/client.js';
import { act, mount } from './_helpers';
import { loadCompiledFixtureSource, loadServerFixture } from './_server-fixture';
import {
	List,
	MappedKeyOnly,
	MutableList,
	ListWithEmpty,
	ToggleableEmpty,
	DepPureList,
	CallBodyList,
	NestedConditionalActivityList,
	NestedConditionalCallBodyList,
	NestedConditionalList,
	NestedConditionalTransition,
	PureConditionalList,
	PlainCalleeList,
	KeyedSelectionList,
	KeyedSelectionConvertedList,
	KeyedSelectionProjectionList,
	KeyedSelectionControlledList,
	KeyedSelectionRenderableList,
	KeyedSelectionTransition,
	KeyedSelectionUuidList,
	MismatchedKeyedSelectionList,
	SharedKeyedSelectionList,
	FastHostKeyedList,
	FastHostConvertedList,
	FastHostMappedList,
	MappedPropBeforeKey,
	FastHostCustomList,
	FastHostRefList,
	FastHostControlledList,
	FastHostRenderCallList,
	FastHostTransitionList,
	FastRowContext,
	FastContextGetterList,
	FastRenderableProbe,
	FastMappedRenderableList,
	FastMappedBoundaryList,
	FastSuspendingGetterList,
	SuspendingRowHostList,
	SuspendingRowComponentList,
	SuspendingRowConditionalList,
	EarlySuspendingRowHostList,
	EarlySuspendingRowComponentList,
	InsertedRowList,
	InsertedHookRowList,
	NestedKeyedReorderList,
	NestedKeyedReorderBoundary,
	NestedKeyedReorderTransition,
	HostBindingList,
	HostMappedBindingList,
	countedRow,
	setExternal,
	setNestedConditionalActivityMode,
} from './_fixtures/for.tsrx';
import {
	CapturedSnapshotList,
	StrongAliasedContextRows,
	StrongCallableDependencies,
	StrongConstructedResultProp,
	StrongConstCustomHookContextRows,
	StrongCustomHookContext,
	StrongCyclicContextReaders,
	StrongFactoryReadProp,
	StrongMapJoinProp,
	StrongOptionalAliasedContextRows,
	StrongOptionalNamespaceContextRows,
	StrongShadowedAssignmentContextRows,
	StrongSignedZeroConstructedProp,
	StrongSignedZeroListProjections,
	StrongSuspenseLayoutEffect,
	StrongTheme,
	SnapshotCalculation,
	SnapshotMethodList,
	WrappedSnapshotCalculation,
	type StrongNumberProjectorConstructor,
	type StrongProjectorConstructor,
	type SnapshotRow,
} from './_fixtures/for-strong.tsrx';
import { SnapshotMappedList } from './_fixtures/for-mapped.js';

const labels = (r: ReturnType<typeof mount>) => r.findAll('li').map((li) => li.textContent);
const stripComments = (html: string) => html.replace(/<!--[\s\S]*?-->/g, '');

it('evaluates mapped JSX keys on the server even when row markup is static', () => {
	const trace: string[] = [];
	const rows = ['a', 'b', 'c'].map((id) => ({
		get id() {
			trace.push('key ' + id);
			return {
				[Symbol.toPrimitive](hint: string) {
					trace.push('coerce ' + id + ' ' + hint);
					if (id === 'a') {
						delete rows[1];
						rows.push({ id: 'later' });
					}
					return id;
				},
			} as unknown as string;
		},
	}));
	const server = loadServerFixture<{ MappedKeyOnly: typeof MappedKeyOnly }>(
		'packages/octane/tests/_fixtures/for.tsrx',
	);
	expect(
		ServerRuntime.renderToStaticMarkup(server.MappedKeyOnly, {
			rows,
			__items: (row: { id: string }) => row.id,
		}).html,
	).toBe('<ul><li></li><li></li></ul>');
	expect(trace).toEqual(['key a', 'coerce a default', 'key c', 'coerce c default']);
});

it.each([
	['text and entities', 'A &amp; B &#x1f4a1;', 'A &amp; B 💡'],
	['text with an embedded comment', 'A{/* comment */}Z', 'AZ'],
	['comment only', '{/* comment */}', ''],
])('evaluates mapped JSX keys with %s in server rows', (_kind, children, html) => {
	const source = `export function List({ rows }) @{
		<ul>{rows.map((row, index) => <li key={row.id}>${children}</li>)}</ul>
	}`;
	const { List } = loadCompiledFixtureSource(source, {
		id: 'static-mapped-key-reads.tsrx',
		mode: 'server',
	});
	const reads: string[] = [];
	const rows = ['a', 'b', 'c'].map((id) => ({
		get id() {
			reads.push('key ' + id);
			return {
				[Symbol.toPrimitive](hint: string) {
					reads.push('coerce ' + id + ' ' + hint);
					if (id === 'a') {
						Reflect.deleteProperty(rows, 1);
						rows.push({ id: 'later' });
					}
					return id;
				},
			} as unknown as string;
		},
	}));

	const result = ServerRuntime.renderToStaticMarkup(List, { rows });
	expect(reads).toEqual(['key a', 'coerce a default', 'key c', 'coerce c default']);
	expect(stripComments(result.html)).toBe(`<ul><li>${html}</li><li>${html}</li></ul>`);
});

describe('manual keyed lists', () => {
	it.each([
		['string', 'b'],
		['object', {}],
		['NaN', Number.NaN],
		['undefined', undefined],
	])('preserves a stable middle %s key across replacements and reorders', (_kind, key) => {
		type Row = { id: string; key: unknown };
		const ManualList: ComponentBody<{ items: Row[] }> = (props, scope) => {
			const parent = hostComponent(scope, 0, 'div', null);
			forBlock(
				scope,
				1,
				parent,
				props.items,
				(item) => item.key,
				(item, rowScope) => {
					hostComponent(rowScope, 0, 'input', { 'data-id': item.id, defaultValue: item.id });
				},
			);
		};
		const initial = [
			{ id: 'a', key: 'a' },
			{ id: 'b', key },
			{ id: 'c', key: 'c' },
		];
		const view = mount(ManualList, { items: initial });
		try {
			const survivor = view.find('[data-id="b"]') as HTMLInputElement;
			survivor.value = 'typed b';
			survivor.focus();
			const changed = { id: 'changed b', key };
			const originalLast = view.find('[data-id="c"]');
			view.update(ManualList, { items: [initial[2]!, changed, { id: 'new d', key: 'd' }] });
			expect(view.findAll('input').map((node) => node.getAttribute('data-id'))).toEqual([
				'c',
				'changed b',
				'new d',
			]);
			expect(view.findAll('input')[0]).toBe(originalLast);
			expect(view.findAll('input')[1]).toBe(survivor);
			expect(survivor.value).toBe('typed b');

			const replacements = [{ id: 'x', key: 'x' }, changed, { id: 'y', key: 'y' }];
			view.update(ManualList, { items: replacements });
			expect(view.findAll('input').map((node) => node.getAttribute('data-id'))).toEqual([
				'x',
				'changed b',
				'y',
			]);
			expect(view.findAll('input')[1]).toBe(survivor);
			expect(survivor.value).toBe('typed b');
			expect(document.activeElement).toBe(survivor);

			const beforeReorder = view.findAll('input');
			view.update(ManualList, { items: replacements.toReversed() });
			const reordered = view.findAll('input');
			for (let index = 0; index < reordered.length; index++)
				expect(reordered[index]).toBe(beforeReorder[beforeReorder.length - 1 - index]);

			const unequal = [replacements[0]!, changed, { id: 'z', key: 'z' }, { id: 'w', key: 'w' }];
			view.update(ManualList, { items: unequal });
			expect(view.findAll('input').map((node) => node.getAttribute('data-id'))).toEqual([
				'x',
				'changed b',
				'z',
				'w',
			]);
			expect(view.findAll('input')[1]).toBe(survivor);
			expect(view.findAll('input')[0]).toBe(beforeReorder[0]);

			const prefix = { id: 'prefix', key: 'prefix' };
			const suffix = { id: 'suffix', key: 'suffix' };
			view.update(ManualList, { items: [prefix, ...unequal, suffix] });
			const framed = view.findAll('input');
			view.update(ManualList, {
				items: [
					prefix,
					{ id: 'next x', key: 'next x' },
					{ id: 'latest b', key },
					{ id: 'next z', key: 'next z' },
					unequal[3]!,
					suffix,
				],
			});
			expect(view.findAll('input').map((node) => node.getAttribute('data-id'))).toEqual([
				'prefix',
				'next x',
				'latest b',
				'next z',
				'w',
				'suffix',
			]);
			expect(view.findAll('input')[0]).toBe(framed[0]);
			expect(view.findAll('input')[2]).toBe(survivor);
			expect(view.findAll('input')[4]).toBe(framed[4]);
			expect(view.findAll('input')[5]).toBe(framed[5]);
			expect(survivor.value).toBe('typed b');
			expect(document.activeElement).toBe(survivor);
		} finally {
			view.unmount();
		}
	});

	it.each(['x', 'a'])(
		'preserves other rows when a changing key getter settles on %s',
		(settledKey) => {
			type Row = { id: string; key: string };
			const ManualList: ComponentBody<{ items: Row[] }> = (props, scope) => {
				const parent = hostComponent(scope, 0, 'div', null);
				forBlock(
					scope,
					1,
					parent,
					props.items,
					(item) => item.key,
					(item, rowScope) => {
						hostComponent(rowScope, 0, 'input', { 'data-id': item.id, defaultValue: item.id });
					},
				);
			};
			const initial = ['a', 'b', 'c'].map((id) => ({ id, key: id }));
			const view = mount(ManualList, { items: initial });
			try {
				const survivor = view.find('[data-id="b"]') as HTMLInputElement;
				survivor.value = 'typed b';
				let firstRead = true;
				const incoming = {
					id: 'incoming',
					get key() {
						if (firstRead) {
							firstRead = false;
							return 'c';
						}
						return settledKey;
					},
				};
				view.update(ManualList, { items: [incoming, initial[1]!, { id: 'y', key: 'y' }] });
				expect(view.findAll('input').map((node) => node.getAttribute('data-id'))).toEqual([
					'incoming',
					'b',
					'y',
				]);
				expect(view.findAll('input')[1]).toBe(survivor);
				expect(survivor.value).toBe('typed b');
				view.update(ManualList, {
					items: [{ id: 'settled', key: settledKey }, initial[1]!, { id: 'y', key: 'y' }],
				});
				expect(view.findAll('input').map((node) => node.getAttribute('data-id'))).toEqual([
					'settled',
					'b',
					'y',
				]);
				expect(view.findAll('input')[1]).toBe(survivor);
				expect(survivor.value).toBe('typed b');
			} finally {
				view.unmount();
			}
		},
	);

	it('preserves object keys and callback arguments, and unmounts the root after an unhandled key error', () => {
		type Row = { id: string; label: string };
		type Props = { items: Row[]; getKey: (item: Row, index: number) => Row };
		const ManualList: ComponentBody<Props> = (props, scope) => {
			const parent = hostComponent(scope, 0, 'ul', null);
			forBlock(scope, 1, parent, props.items, props.getKey, (item, rowScope) => {
				hostComponent(
					rowScope,
					0,
					'li',
					{ 'data-id': item.id },
					createElement('input', { defaultValue: item.label }),
				);
			});
		};
		const initial = ['a', 'b', 'c'].map((id) => ({ id, label: id }));
		let current: Row[] = [];
		let failKey = false;
		const failure = new Error('key unavailable');
		const calls: unknown[][] = [];
		function getKey(this: void, item: Row, index: number): Row {
			calls.push([...arguments]);
			expect(this).toBeUndefined();
			expect(item).toBe(current[index]);
			if (failKey && item.id === 'new') throw failure;
			return item;
		}
		const view = mount(ManualList, { items: current, getKey });
		try {
			current = initial;
			view.update(ManualList, { items: current, getKey });
			const inputs = view.findAll('input') as HTMLInputElement[];
			for (const input of inputs) input.value = `typed:${input.value}`;
			current = initial.toReversed();
			view.update(ManualList, { items: current, getKey });
			const reversed = view.findAll('input') as HTMLInputElement[];
			for (let i = 0; i < reversed.length; i++) {
				expect(reversed[i]).toBe(inputs[inputs.length - 1 - i]);
				expect(reversed[i].value).toBe(`typed:${current[i].label}`);
			}

			current = [initial[2], { id: 'new', label: 'new' }, initial[0]];
			failKey = true;
			expect(() => view.update(ManualList, { items: current, getKey })).toThrow(failure);
			// An unhandled render error unmounts the entire failed root.
			expect(view.findAll('input')).toEqual([]);
			expect(inputs.every((input) => !input.isConnected)).toBe(true);

			failKey = false;
			// The public root remains reusable; retry mounts fresh inputs.
			view.update(ManualList, { items: current, getKey });
			expect(view.findAll('li').map((row) => row.getAttribute('data-id'))).toEqual([
				'c',
				'new',
				'a',
			]);
			expect((view.findAll('input') as HTMLInputElement[]).map((input) => input.value)).toEqual([
				'c',
				'new',
				'a',
			]);
			expect(calls.length).toBeGreaterThan(0);
			expect(calls.every((args) => args.length === 2)).toBe(true);
		} finally {
			view.unmount();
		}
	});

	it('retains edited inputs across mixed-key middle reorders and later replacements', () => {
		type Row = { id: string; key: unknown };
		type Props = { items: Row[] };
		const ManualList: ComponentBody<Props> = (props, scope) => {
			const parent = hostComponent(scope, 0, 'div', null);
			forBlock(
				scope,
				1,
				parent,
				props.items,
				(item) => item.key,
				(item, rowScope) => {
					hostComponent(rowScope, 0, 'input', { 'data-id': item.id, defaultValue: item.id });
				},
			);
		};
		const initial: Row[] = ['a', {}, 2, undefined, Symbol('e'), 'f'].map((key, index) => ({
			id: String.fromCharCode(97 + index),
			key,
		}));
		const view = mount(ManualList, { items: initial });
		try {
			const original = view.findAll('input') as HTMLInputElement[];
			const survivors = new Map(initial.map((item, index) => [item, original[index]]));
			for (const input of original) input.value = `typed:${input.value}`;
			const added: Row = { id: 'g', key: {} };
			const reordered = [initial[0], initial[3], added, initial[1], initial[4], initial[5]];
			view.update(ManualList, { items: reordered });
			const middle = view.findAll('input') as HTMLInputElement[];
			expect(middle.map((input) => input.getAttribute('data-id'))).toEqual([
				'a',
				'd',
				'g',
				'b',
				'e',
				'f',
			]);
			for (let i = 0; i < reordered.length; i++) {
				const before = survivors.get(reordered[i]);
				if (before !== undefined) {
					expect(middle[i]).toBe(before);
					expect(middle[i].value).toBe(`typed:${reordered[i].id}`);
				} else {
					expect(middle[i].value).toBe('g');
				}
			}
			expect(original[2].isConnected).toBe(false);
			const replacements: Row[] = [
				{ id: 'x', key: {} },
				{ id: 'y', key: 'y' },
				{ id: 'z', key: 9 },
			];
			view.update(ManualList, { items: replacements });
			const replaced = view.findAll('input') as HTMLInputElement[];
			expect(replaced.map((input) => input.value)).toEqual(['x', 'y', 'z']);
			for (const input of middle) expect(input.isConnected).toBe(false);
			for (const input of replaced) input.value = `typed:${input.value}`;
			view.update(ManualList, { items: replacements.toReversed() });
			const reversed = view.findAll('input') as HTMLInputElement[];
			for (let i = 0; i < reversed.length; i++) {
				expect(reversed[i]).toBe(replaced[replaced.length - 1 - i]);
				expect(reversed[i].value).toBe(`typed:${replacements[replacements.length - 1 - i].id}`);
			}
		} finally {
			view.unmount();
		}
	});
});

describe('forBlock — mount', () => {
	it('mounts an empty list', () => {
		const r = mount(List, { items: [] });
		expect(r.findAll('li')).toHaveLength(0);
		r.unmount();
	});

	it('mounts items in order', () => {
		const r = mount(List, {
			items: [
				{ id: 1, label: 'a' },
				{ id: 2, label: 'b' },
				{ id: 3, label: 'c' },
			],
		});
		expect(labels(r)).toEqual(['a', 'b', 'c']);
		r.unmount();
	});
});

describe('forBlock — reconciliation', () => {
	it('reverse — keeps DOM nodes, reorders', () => {
		const r = mount(MutableList);
		const before = r.findAll('li');
		r.click('#reverse');
		expect(labels(r)).toEqual(['c', 'b', 'a']);
		// Same DOM nodes, just reordered (LIS-keyed reconciliation).
		const after = r.findAll('li');
		expect(after[0]).toBe(before[2]);
		expect(after[1]).toBe(before[1]);
		expect(after[2]).toBe(before[0]);
		r.unmount();
	});

	it('swap first + last', () => {
		const r = mount(MutableList);
		r.click('#swap');
		expect(labels(r)).toEqual(['c', 'b', 'a']);
		r.unmount();
	});

	it('append at end keeps existing nodes', () => {
		const r = mount(MutableList);
		const before = r.findAll('li');
		r.click('#add');
		expect(labels(r)).toEqual(['a', 'b', 'c', 'd']);
		const after = r.findAll('li');
		expect(after[0]).toBe(before[0]);
		expect(after[2]).toBe(before[2]);
		r.unmount();
	});

	it('remove-first', () => {
		const r = mount(MutableList);
		r.click('#remove-first');
		expect(labels(r)).toEqual(['b', 'c']);
		r.unmount();
	});

	it('remove-middle', () => {
		const r = mount(MutableList);
		r.click('#remove-middle');
		expect(labels(r)).toEqual(['a', 'c']);
		r.unmount();
	});

	it('clear all', () => {
		const r = mount(MutableList);
		r.click('#clear');
		expect(labels(r)).toEqual([]);
		r.unmount();
	});

	it('add → reverse → remove permutation', () => {
		const r = mount(MutableList);
		r.click('#add'); // a b c d
		r.click('#reverse'); // d c b a
		r.click('#remove-middle'); // d c a
		expect(labels(r)).toEqual(['d', 'c', 'a']);
		r.unmount();
	});
});

describe('forBlock — @empty branch', () => {
	it('mounts the empty branch when items is empty', () => {
		const r = mount(ListWithEmpty, { items: [] });
		expect(r.findAll('.row')).toHaveLength(0);
		expect(r.findAll('.empty')).toHaveLength(1);
		expect(r.find('.empty').textContent).toBe('No items');
		r.unmount();
	});

	it('mounts items when items is non-empty (no empty branch shown)', () => {
		const r = mount(ListWithEmpty, {
			items: [
				{ id: 1, label: 'a' },
				{ id: 2, label: 'b' },
			],
		});
		expect(r.findAll('.row').map((li) => li.textContent)).toEqual(['a', 'b']);
		expect(r.findAll('.empty')).toHaveLength(0);
		r.unmount();
	});

	it('transitions empty → items → empty cleanly via state', () => {
		const r = mount(ToggleableEmpty);
		// initial state: 2 items
		expect(r.findAll('.row').map((li) => li.textContent)).toEqual(['a', 'b']);
		expect(r.findAll('.empty')).toHaveLength(0);
		// → empty
		r.click('#clear');
		expect(r.findAll('.row')).toHaveLength(0);
		expect(r.findAll('.empty')).toHaveLength(1);
		expect(r.find('.empty').textContent).toBe('No items');
		// → items again
		r.click('#restore');
		expect(r.findAll('.row').map((li) => li.textContent)).toEqual(['a', 'b']);
		expect(r.findAll('.empty')).toHaveLength(0);
		// → empty once more
		r.click('#clear');
		expect(r.findAll('.empty')).toHaveLength(1);
		r.unmount();
	});

	it('handles initial-empty → items transition (first render is empty)', () => {
		const r = mount(ListWithEmpty, { items: [] });
		expect(r.findAll('.empty')).toHaveLength(1);
		r.update(ListWithEmpty, {
			items: [
				{ id: 1, label: 'x' },
				{ id: 2, label: 'y' },
			],
		});
		expect(r.findAll('.empty')).toHaveLength(0);
		expect(r.findAll('.row').map((li) => li.textContent)).toEqual(['x', 'y']);
		r.unmount();
	});
});

describe('forBlock — a plain-callee projection stays reactive to its real inputs', () => {
	it('a body calling a module helper still renders a changed item value', () => {
		// `{fmtRow(item)}` is the shape of every `{formatPrice(cents)}` in real code.
		// Unlike an item METHOD call, its receiver cannot hide mutable state behind a
		// stable ref, so it does not disqualify the region from memoization. What must
		// hold regardless is the ordinary contract: an unrelated parent re-render keeps
		// the rendered text, and a real item change reaches the DOM.
		const r = mount(PlainCalleeList);
		expect(r.findAll('.pc-row').map((li) => li.textContent)).toEqual(['p1:0', 'p2:0']);

		r.click('#pc-rerender');
		expect(r.findAll('.pc-row').map((li) => li.textContent)).toEqual(['p1:0', 'p2:0']);

		r.click('#pc-bump');
		expect(r.findAll('.pc-row').map((li) => li.textContent)).toEqual(['p1:1', 'p2:0']);

		r.click('#pc-bump');
		expect(r.findAll('.pc-row').map((li) => li.textContent)).toEqual(['p1:2', 'p2:0']);
		r.unmount();
	});
});

describe('forBlock — live methods in compatibility mode', () => {
	it('keeps live item methods reactive in compatibility mode', () => {
		// The TanStack Table header pattern: stable item refs whose methods read
		// mutable state (`header.column.getIsSorted()`). Neither the item ref nor
		// any dep changes, so a PURE/DEP-PURE skip would freeze the output — the
		// compatibility compiler must keep these bodies live.
		const r = mount(CallBodyList);
		expect(r.findAll('.cb-row').map((li) => li.textContent)).toEqual(['r1:tick0', 'r2:tick0']);

		setExternal('tick1');
		r.click('#cb-rerender');
		expect(r.findAll('.cb-row').map((li) => li.textContent)).toEqual(['r1:tick1', 'r2:tick1']);
		r.unmount();
		setExternal('tick0'); // reset the module-level fixture state
	});

	it('re-evaluates item methods inside nested conditional markup', () => {
		const r = mount(NestedConditionalCallBodyList);
		expect(r.findAll('.nested-call-row').map((row) => row.textContent)).toEqual([
			'r1:tick0',
			'r2:tick0',
		]);

		setExternal('tick1');
		r.click('#nested-call-rerender');
		expect(r.findAll('.nested-call-row').map((row) => row.textContent)).toEqual([
			'r1:tick1',
			'r2:tick1',
		]);
		r.unmount();
		setExternal('tick0');
	});
});

describe('Strong list methods preserve snapshot and event semantics', () => {
	const row = (id: number, label: string): SnapshotRow => ({
		id,
		label,
		read(prefix) {
			return prefix + this.label;
		},
	});

	it.each([
		['keyed templates', SnapshotMethodList],
		['compatibility returned JSX', SnapshotMappedList],
	])('updates snapshots, arguments, and captured callbacks in %s', (_dialect, Component) => {
		const items = [row(1, 'apple'), row(2, 'banana')];
		const selected: string[] = [];
		const onSelect = (item: SnapshotRow) => selected.push('first:' + item.label);
		const r = mount(Component, { items, prefix: 'old:', onSelect });
		const original = r.findAll('li');
		const editor = r.find('input') as HTMLInputElement;
		editor.value = 'my draft';
		const text = () => r.findAll('.snapshot-label').map((element) => element.textContent);
		expect(text()).toEqual(['old:apple', 'old:banana']);

		const appended = [...items, row(3, 'cherry')];
		r.update(Component, { items: appended, prefix: 'old:', onSelect });
		expect(text()).toEqual(['old:apple', 'old:banana', 'old:cherry']);
		expect(r.findAll('li').slice(0, 2)).toEqual(original);
		expect(r.find('input')).toBe(editor);
		expect(editor.value).toBe('my draft');
		r.click('li[data-id="1"] button');

		r.update(Component, { items: appended, prefix: 'new:', onSelect });
		expect(text()).toEqual(['new:apple', 'new:banana', 'new:cherry']);
		const latestSelect = (item: SnapshotRow) => selected.push('latest:' + item.label);
		r.update(Component, { items: appended, prefix: 'new:', onSelect: latestSelect });
		r.click('li[data-id="1"] button');
		expect(selected).toEqual(['first:apple', 'latest:apple']);

		const replacement = row(1, 'apricot');
		const reordered = [appended[2]!, replacement, items[1]!];
		r.update(Component, { items: reordered, prefix: 'new:', onSelect: latestSelect });
		expect(text()).toEqual(['new:cherry', 'new:apricot', 'new:banana']);
		expect(r.findAll('li')[1]).toBe(original[0]);
		expect(r.findAll('li')[2]).toBe(original[1]);
		r.click('li[data-id="1"] button');
		expect(selected).toEqual(['first:apple', 'latest:apple', 'latest:apricot']);

		r.update(Component, { items: [replacement], prefix: 'last:', onSelect: latestSelect });
		expect(text()).toEqual(['last:apricot']);
		expect(r.find('li')).toBe(original[0]);
		r.update(Component, { items: [], prefix: 'last:', onSelect: latestSelect });
		expect(r.findAll('.snapshot-label')).toHaveLength(0);
		r.update(Component, { items, prefix: 'restored:', onSelect });
		expect(text()).toEqual(['restored:apple', 'restored:banana']);
		r.unmount();
	});

	it('keeps appended items when an original row removes itself using the captured list', () => {
		const diagnostic = vi.spyOn(console, 'log').mockImplementation(() => {});
		const r = mount(CapturedSnapshotList);
		try {
			const original = r.findAll('.captured-row');
			const text = () => r.findAll('.captured-row span').map((element) => element.textContent);
			r.click('#captured-append');
			expect(text()).toEqual(['apple', 'banana', 'cherry', 'item 4']);
			expect(r.findAll('.captured-row').slice(0, 3)).toEqual(original);
			r.click('.captured-row[data-id="1"] button');
			expect(text()).toEqual(['banana', 'cherry', 'item 4']);

			r.click('#captured-prepend');
			r.click('#captured-reverse');
			expect(text()).toEqual(['item 4', 'cherry', 'banana', 'item 5']);
			expect(r.findAll('.captured-row')[2]).toBe(original[1]);
			r.click('.captured-row[data-id="2"] button');
			expect(text()).toEqual(['item 4', 'cherry', 'item 5']);
			r.click('#captured-clear');
			expect(r.find('.captured-empty').textContent).toBe('Empty');
			r.click('#captured-append');
			expect(text()).toEqual(['item 6']);
		} finally {
			r.unmount();
			diagnostic.mockRestore();
		}
	});

	it.each([
		['direct methods', SnapshotCalculation],
		['same-module wrappers', WrappedSnapshotCalculation],
	])('updates calculations through %s when any input changes', (_shape, Component) => {
		const first = row(1, 'apple');
		const formatter = { read: (item: SnapshotRow, prefix: string) => prefix + item.label };
		const r = mount(Component, { item: first, prefix: 'first:', formatter });
		expect(r.find('p').textContent).toBe('first:apple');
		r.update(Component, { item: first, prefix: 'next:', formatter });
		expect(r.find('p').textContent).toBe('next:apple');
		const replacement = row(1, 'apricot');
		r.update(Component, { item: replacement, prefix: 'next:', formatter });
		expect(r.find('p').textContent).toBe('next:apricot');
		r.update(Component, {
			item: replacement,
			prefix: 'next:',
			formatter: { read: (item: SnapshotRow) => item.label + '!' },
		});
		expect(r.find('p').textContent).toBe('apricot!');
		r.unmount();
	});

	it('adopts Strong method rows and preserves edits and current handlers after hydration', () => {
		const items = [row(1, 'apple'), row(2, 'banana')];
		const selected: string[] = [];
		const props = {
			items,
			prefix: 'server:',
			onSelect: (item: SnapshotRow) => selected.push(item.label),
		};
		const server = loadServerFixture('packages/octane/tests/_fixtures/for-strong.tsrx', {
			compileOptions: { hmr: false, dev: false },
		});
		const container = document.createElement('div');
		document.body.appendChild(container);
		container.innerHTML = ServerRuntime.renderToString(server.SnapshotMethodList, props).html;
		const original = Array.from(container.querySelectorAll('li'));
		const editor = container.querySelector('input')!;
		editor.value = 'typed before hydration';
		const root = hydrateRoot(container, SnapshotMethodList, props);
		flushSync(() => {});
		expect(Array.from(container.querySelectorAll('li'))).toEqual(original);
		expect(container.querySelector('input')).toBe(editor);
		expect(editor.value).toBe('typed before hydration');

		flushSync(() =>
			root.render(SnapshotMethodList, {
				...props,
				items: [row(1, 'apricot'), items[1]!],
				prefix: 'client:',
			}),
		);
		expect(
			Array.from(container.querySelectorAll('.snapshot-label')).map((el) => el.textContent),
		).toEqual(['client:apricot', 'client:banana']);
		expect(Array.from(container.querySelectorAll('li'))).toEqual(original);
		(container.querySelector('button') as HTMLButtonElement).click();
		expect(selected).toEqual(['apricot']);
		root.unmount();
		container.remove();
	});
});

describe('Strong memoization preserves dependency and setup semantics', () => {
	it.each([
		[
			'member results after a call',
			StrongMapJoinProp,
			{ items: ['a', 'b'], project: (value: string) => value.toUpperCase() },
			'#strong-map-join',
			'A,B',
		],
		[
			'method results from a factory',
			StrongFactoryReadProp,
			{ factory: () => ({ read: (value: string) => `read:${value}` }), value: 'a' },
			'#strong-factory-read',
			'read:a',
		],
		[
			'properties of constructed values',
			StrongConstructedResultProp,
			{
				Projector: class {
					result: string;
					constructor(value: string) {
						this.result = `new:${value}`;
					}
				} satisfies StrongProjectorConstructor,
				value: 'a',
			},
			'#strong-constructed-result',
			'new:a',
		],
	] as const)(
		'mounts component props containing %s',
		(_label, Component, props, selector, value) => {
			const r = mount(Component as any, props);
			expect(r.find(selector).textContent).toBe(value);
			r.unmount();
		},
	);

	it('invalidates call helpers and method receivers when their immutable identities change', () => {
		const make = function (this: { prefix: string }) {
			const prefix = this.prefix;
			return (value: string) => prefix + value;
		};
		const tag = function (this: { prefix: string }, _strings: TemplateStringsArray, value: string) {
			return this.prefix + value;
		};
		const first = {
			value: 'value',
			format: (value: string) => `first:${value}`,
			tagger: { prefix: 'first:', make },
			template: { prefix: 'first:', tag },
		};
		const second = {
			value: 'value',
			format: (value: string) => `second:${value}`,
			tagger: { prefix: 'second:', make },
			template: { prefix: 'second:', tag },
		};
		const r = mount(StrongCallableDependencies, first);
		for (const selector of [
			'#strong-call',
			'#strong-apply',
			'#strong-bind',
			'#strong-produced-callee',
			'#strong-tag',
		]) {
			expect(r.find(selector).textContent).toBe('first:value');
		}

		r.update(StrongCallableDependencies, second);
		for (const selector of [
			'#strong-call',
			'#strong-apply',
			'#strong-bind',
			'#strong-produced-callee',
			'#strong-tag',
		]) {
			expect(r.find(selector).textContent).toBe('second:value');
		}
		r.unmount();
	});

	it.each([
		[
			'StrongMapJoinProp',
			StrongMapJoinProp,
			{ items: ['a', 'b'], project: (value: string) => value.toUpperCase() },
			'#strong-map-join',
			'A,B',
		],
		[
			'StrongFactoryReadProp',
			StrongFactoryReadProp,
			{ factory: () => ({ read: (value: string) => `read:${value}` }), value: 'a' },
			'#strong-factory-read',
			'read:a',
		],
		[
			'StrongConstructedResultProp',
			StrongConstructedResultProp,
			{
				Projector: class {
					result: string;
					constructor(value: string) {
						this.result = `new:${value}`;
					}
				} satisfies StrongProjectorConstructor,
				value: 'a',
			},
			'#strong-constructed-result',
			'new:a',
		],
	] as const)(
		'hydrates %s component props without replacing the output',
		(exportName, Component, props, selector, value) => {
			const server = loadServerFixture('packages/octane/tests/_fixtures/for-strong.tsrx', {
				compileOptions: { hmr: false, dev: false },
			});
			const container = document.createElement('div');
			document.body.appendChild(container);
			container.innerHTML = ServerRuntime.renderToString((server as any)[exportName], props).html;
			const original = container.querySelector(selector);
			const root = hydrateRoot(container, Component as any, props);
			flushSync(() => {});
			expect(container.querySelector(selector)).toBe(original);
			expect(original?.textContent).toBe(value);
			root.unmount();
			container.remove();
		},
	);

	it('hydrates and then invalidates changed callable and receiver identities', () => {
		const make = function (this: { prefix: string }) {
			const prefix = this.prefix;
			return (value: string) => prefix + value;
		};
		const tag = function (this: { prefix: string }, _strings: TemplateStringsArray, value: string) {
			return this.prefix + value;
		};
		const props = (prefix: string) => ({
			value: 'value',
			format: (value: string) => `${prefix}:${value}`,
			tagger: { prefix: `${prefix}:`, make },
			template: { prefix: `${prefix}:`, tag },
		});
		const first = props('first');
		const second = props('second');
		const selectors = [
			'#strong-call',
			'#strong-apply',
			'#strong-bind',
			'#strong-produced-callee',
			'#strong-tag',
		];
		const server = loadServerFixture('packages/octane/tests/_fixtures/for-strong.tsrx', {
			compileOptions: { hmr: false, dev: false },
		});
		const container = document.createElement('div');
		document.body.appendChild(container);
		container.innerHTML = ServerRuntime.renderToString(
			server.StrongCallableDependencies,
			first,
		).html;
		const original = selectors.map((selector) => container.querySelector(selector));
		const root = hydrateRoot(container, StrongCallableDependencies, first);
		flushSync(() => {});
		expect(selectors.map((selector) => container.querySelector(selector))).toEqual(original);

		flushSync(() => root.render(StrongCallableDependencies, second));
		for (const selector of selectors) {
			expect(container.querySelector(selector)?.textContent).toBe('second:value');
		}
		root.unmount();
		container.remove();
	});

	it('invalidates a child whose setup custom hook reads context', () => {
		function ContextHost(props: { value: string }): OctaneNode {
			return createElement(
				StrongTheme,
				{ value: props.value },
				createElement(StrongCustomHookContext, { context: StrongTheme }),
			);
		}
		const r = mount(ContextHost, { value: 'first' });
		expect(r.find('#strong-custom-hook-context').textContent).toBe('first');
		r.update(ContextHost, { value: 'second' });
		expect(r.find('#strong-custom-hook-context').textContent).toBe('second');
		r.unmount();
	});

	it('does not skip an aliased built-in hook in keyed-row setup', () => {
		const r = mount(StrongAliasedContextRows);
		expect(r.findAll('.strong-aliased-context-row').map((row) => row.textContent)).toEqual([
			'first',
			'first',
		]);
		r.click('#strong-aliased-context-update');
		expect(r.findAll('.strong-aliased-context-row').map((row) => row.textContent)).toEqual([
			'second',
			'second',
		]);
		r.unmount();
	});

	it('does not skip a const custom hook in keyed-row setup', () => {
		const r = mount(StrongConstCustomHookContextRows);
		expect(r.findAll('.strong-const-hook-context-row').map((row) => row.textContent)).toEqual([
			'first',
			'first',
		]);
		r.click('#strong-const-hook-context-update');
		expect(r.findAll('.strong-const-hook-context-row').map((row) => row.textContent)).toEqual([
			'second',
			'second',
		]);
		r.unmount();
	});

	it('does not skip an optional aliased built-in hook in keyed-row setup', () => {
		const r = mount(StrongOptionalAliasedContextRows);
		expect(r.findAll('.strong-optional-direct-context-row').map((row) => row.textContent)).toEqual([
			'first',
			'first',
		]);
		expect(r.findAll('.strong-optional-context-row').map((row) => row.textContent)).toEqual([
			'first',
			'first',
		]);
		expect(r.findAll('.strong-optional-custom-context-row').map((row) => row.textContent)).toEqual([
			'first',
			'first',
		]);
		expect(
			r.findAll('.strong-optional-namespace-context-row').map((row) => row.textContent),
		).toEqual(['first', 'first']);
		r.click('#strong-optional-context-update');
		expect(r.findAll('.strong-optional-direct-context-row').map((row) => row.textContent)).toEqual([
			'second',
			'second',
		]);
		expect(r.findAll('.strong-optional-context-row').map((row) => row.textContent)).toEqual([
			'second',
			'second',
		]);
		expect(r.findAll('.strong-optional-custom-context-row').map((row) => row.textContent)).toEqual([
			'second',
			'second',
		]);
		expect(
			r.findAll('.strong-optional-namespace-context-row').map((row) => row.textContent),
		).toEqual(['second', 'second']);
		r.unmount();
	});

	it('does not skip an optional namespace hook when it is the only keyed-row setup call', () => {
		const r = mount(StrongOptionalNamespaceContextRows);
		expect(
			r.findAll('.strong-optional-namespace-only-context-row').map((row) => row.textContent),
		).toEqual(['first', 'first']);
		r.click('#strong-optional-namespace-context-update');
		expect(
			r.findAll('.strong-optional-namespace-only-context-row').map((row) => row.textContent),
		).toEqual(['second', 'second']);
		r.unmount();
	});

	it('finds setup hooks through cyclic same-module call graphs independent of declaration order', () => {
		const r = mount(StrongCyclicContextReaders);
		expect(r.find('#strong-cycle-reader-a').textContent).toBe('first');
		expect(r.find('#strong-cycle-reader-c').textContent).toBe('first');
		r.click('#strong-cycle-context-update');
		expect(r.find('#strong-cycle-reader-a').textContent).toBe('second');
		expect(r.find('#strong-cycle-reader-c').textContent).toBe('second');
		r.unmount();
	});

	it('resolves shadowed assignments by binding when following same-module setup hooks', () => {
		const r = mount(StrongShadowedAssignmentContextRows);
		expect(r.find('.strong-shadow-context-row').textContent).toBe('first');
		r.click('#strong-shadow-context-update');
		expect(r.find('.strong-shadow-context-row').textContent).toBe('second');
		r.unmount();
	});

	it('uses SameValue semantics for newly cached constructor inputs', () => {
		const Projector = class {
			result: string;
			constructor(value: number) {
				this.result = Object.is(value, -0) ? '-0' : '+0';
			}
		} satisfies StrongNumberProjectorConstructor;
		const r = mount(StrongSignedZeroConstructedProp, { Projector, value: 0 });
		expect(r.find('#strong-signed-zero-constructor').textContent).toBe('+0');
		r.update(StrongSignedZeroConstructedProp, { Projector, value: -0 });
		expect(r.find('#strong-signed-zero-constructor').textContent).toBe('-0');
		r.unmount();
	});

	it('preserves signed-zero projection inputs through ordinary list caches', () => {
		const Projector = class {
			result: string;
			constructor(value: number) {
				this.result = Object.is(value, -0) ? '-0' : '+0';
			}
		} satisfies StrongNumberProjectorConstructor;
		const items = [{ id: 1 }];
		const r = mount(StrongSignedZeroListProjections, { items, Projector, value: 0 });
		expect(r.find('.strong-signed-zero-list-child').textContent).toBe('+0');
		expect(r.find('.strong-signed-zero-list-inline').textContent).toBe('+0');
		r.update(StrongSignedZeroListProjections, { items, Projector, value: -0 });
		expect(r.find('.strong-signed-zero-list-child').textContent).toBe('-0');
		expect(r.find('.strong-signed-zero-list-inline').textContent).toBe('-0');
		r.unmount();
	});

	it('reconnects cached-child layout effects after a Suspense reveal', async () => {
		let resolve!: (value: string) => void;
		const promise = new Promise<string>((done) => {
			resolve = done;
		});
		const log: string[] = [];
		let show!: () => void;
		const r = mount(StrongSuspenseLayoutEffect, {
			promise,
			log,
			bind: (next: () => void) => {
				show = next;
			},
		});
		await act(() => {});
		expect(log).toEqual(['create']);

		await act(() => show());
		expect(r.find('#strong-layout-effect-pending').textContent).toBe('pending');
		expect(log).toEqual(['create', 'destroy']);

		await act(() => resolve('ready'));
		expect(r.findAll('#strong-layout-effect-pending')).toHaveLength(0);
		expect(r.find('#strong-async-child').textContent).toBe('ready');
		expect(log).toEqual(['create', 'destroy', 'create']);
		r.unmount();
	});
});

describe('forBlock — DEP-PURE promotion compares deps with Object.is', () => {
	it('a NaN dep still promotes stable survivors to pure (bodies skipped)', () => {
		const r = mount(DepPureList);
		expect(r.findAll('.dp-row').map((li) => li.textContent)).toEqual(['row1:1', 'row2:1']);

		// Make the captured dep NaN (deps changed → this render's bodies re-run).
		r.click('#nanify');
		expect(r.findAll('.dp-row').map((li) => li.textContent)).toEqual(['row1:2', 'row2:2']);
		// Re-render with UNCHANGED deps ([NaN]).
		r.click('#rerender');
		// Object.is(NaN, NaN) → the pure promotion holds: survivor bodies are SKIPPED,
		// so no row re-reads its label — identical to any other stable dep. (Under a
		// `!==` compare, a NaN dep permanently defeated the promotion and the re-run
		// bodies would show :3.)
		expect(r.findAll('.dp-row').map((li) => li.textContent)).toEqual(['row1:2', 'row2:2']);
		r.unmount();
	});
});

describe('keyed rows with nested conditional content', () => {
	const makeRows = () => [
		{ id: 1, label: 'first' },
		{ id: 2, label: 'second' },
		{ id: 3, label: 'third' },
	];

	it('updates Activity visibility in stable keyed rows alongside host conditionals', () => {
		const items = [{ id: 1, label: 'first' }];
		const r = mount(NestedConditionalActivityList, { items, visible: true });
		const content = r.find('.nested-conditional-activity-content') as HTMLElement;

		try {
			expect(content.style.display).toBe('');

			setNestedConditionalActivityMode('hidden');
			r.update(NestedConditionalActivityList, { items: [...items], visible: true });
			expect(content.style.display).toBe('none');
			expect(r.find('.nested-conditional-activity-content')).toBe(content);

			setNestedConditionalActivityMode('visible');
			r.update(NestedConditionalActivityList, { items: [...items], visible: true });
			expect(content.style.display).toBe('');
			expect(r.find('.nested-conditional-activity-label').textContent).toBe('first');
		} finally {
			r.unmount();
			setNestedConditionalActivityMode('visible');
		}
	});

	it('preserves surviving rows while updating immutable values, editing state, and callbacks', () => {
		const initialItems = makeRows();
		const calls: string[] = [];
		const originalHandler = (id: number, prefix: string) => {
			calls.push('original:' + prefix + ':' + id);
		};
		const initialProps = {
			items: initialItems,
			editing: 2,
			prefix: 'before',
			onSelect: originalHandler,
		};
		const r = mount(NestedConditionalList, initialProps);
		const originalRows = r.findAll('li');
		const editor = r.find('.nested-conditional-editor') as HTMLInputElement;
		editor.value = 'uncommitted draft';

		const updatedItems = [
			initialItems[0]!,
			{ ...initialItems[1]!, label: 'updated second', completed: true },
			initialItems[2]!,
		];
		r.update(NestedConditionalList, { ...initialProps, items: updatedItems });
		expect(r.findAll('li')).toEqual(originalRows);
		expect(r.find('.completed .nested-conditional-label').textContent).toBe('updated second');
		expect(r.find('.nested-conditional-editor')).toBe(editor);
		expect(editor.value).toBe('uncommitted draft');

		const nextHandler = (id: number, prefix: string) => {
			calls.push('updated:' + prefix + ':' + id);
		};
		r.update(NestedConditionalList, {
			items: updatedItems,
			editing: 3,
			prefix: 'after',
			onSelect: nextHandler,
		});
		expect(r.findAll('li')).toEqual(originalRows);
		expect(r.findAll('li').map((row) => row.getAttribute('data-prefix'))).toEqual([
			'after',
			'after',
			'after',
		]);
		expect(r.find('.editing .nested-conditional-label').textContent).toBe('third');
		expect((r.find('.nested-conditional-editor') as HTMLInputElement).value).toBe('third');
		r.click('.editing .nested-conditional-action');
		expect(calls).toEqual(['updated:after:3']);
		r.unmount();
	});

	it('preserves conditional DOM and live events when surviving rows move or disappear', () => {
		const initialItems = makeRows();
		const selected: number[] = [];
		const props = {
			items: initialItems,
			editing: 2,
			prefix: 'row',
			onSelect: (id: number) => {
				selected.push(id);
			},
		};
		const r = mount(NestedConditionalList, props);
		const originalRows = r.findAll('li');
		const editor = r.find('.nested-conditional-editor') as HTMLInputElement;
		editor.value = 'keep my draft';

		const reordered = [initialItems[2]!, initialItems[1]!, initialItems[0]!];
		r.update(NestedConditionalList, { ...props, items: reordered });
		expect(r.findAll('li')).toEqual([originalRows[2], originalRows[1], originalRows[0]]);
		expect(r.find('.nested-conditional-editor')).toBe(editor);
		expect(editor.value).toBe('keep my draft');
		r.click('.editing .nested-conditional-action');

		r.update(NestedConditionalList, {
			...props,
			items: [reordered[0]!, reordered[2]!],
			editing: null,
		});
		expect(r.findAll('li')).toEqual([originalRows[2], originalRows[0]]);
		expect(r.findAll('.nested-conditional-editor')).toHaveLength(0);
		r.click('.nested-conditional-action');
		expect(selected).toEqual([2, 3]);
		r.unmount();
	});

	it('adopts server-rendered conditional rows while preserving inputs and live handlers', () => {
		const items = makeRows();
		const selected: number[] = [];
		const props = {
			items,
			editing: 2,
			prefix: 'hydrated',
			onSelect: (id: number) => {
				selected.push(id);
			},
		};
		const server = loadServerFixture('packages/octane/tests/_fixtures/for.tsrx', {
			compileOptions: { hmr: false, dev: false },
		});
		const container = document.createElement('div');
		document.body.appendChild(container);
		container.innerHTML = ServerRuntime.renderToString(server.NestedConditionalList, props).html;
		const originalRows = Array.from(container.querySelectorAll('li'));
		const originalEditor = container.querySelector(
			'.nested-conditional-editor',
		) as HTMLInputElement;
		originalEditor.value = 'typed before hydration';
		const root = hydrateRoot(container, NestedConditionalList, props);
		flushSync(() => {});

		expect(Array.from(container.querySelectorAll('li'))).toEqual(originalRows);
		expect(container.querySelector('.nested-conditional-editor')).toBe(originalEditor);
		expect(originalEditor.value).toBe('typed before hydration');

		flushSync(() => root.render(NestedConditionalList, { ...props, editing: 3 }));
		expect(Array.from(container.querySelectorAll('li'))).toEqual(originalRows);
		expect(container.querySelector('.editing .nested-conditional-label')?.textContent).toBe(
			'third',
		);
		(container.querySelector('.editing .nested-conditional-action') as HTMLButtonElement).click();
		expect(selected).toEqual([3]);

		root.unmount();
		container.remove();
	});

	it('keeps committed conditional-row bindings intact while a later transition sibling suspends', async () => {
		const items = makeRows();
		const initialPromise = Promise.resolve('initial');
		let resolveNext!: (value: string) => void;
		const nextPromise = new Promise<string>((resolve) => {
			resolveNext = resolve;
		});
		await Promise.resolve();
		const r = mount(NestedConditionalTransition, { items, initialPromise, nextPromise });
		await act(() => {});
		const originalRows = r.findAll('#nested-transition-list li');
		const rowLabels = () => r.findAll('.nested-transition-label').map((row) => row.textContent);
		expect(rowLabels()).toEqual(['initial:first', 'initial:second', 'initial:third']);
		expect(r.find('.nested-transition-detail').textContent).toBe('initial:first');

		r.click('#nested-transition-bump');
		expect(r.findAll('#nested-transition-list li')).toEqual(originalRows);
		expect(rowLabels()).toEqual(['initial:first', 'initial:second', 'initial:third']);
		expect(r.find('.nested-transition-detail').textContent).toBe('initial:first');
		expect(r.findAll('#nested-transition-fallback')).toHaveLength(0);

		await act(() => resolveNext('resolved'));
		expect(r.findAll('#nested-transition-list li')).toEqual(originalRows);
		expect(rowLabels()).toEqual(['pending:first', 'pending:second', 'pending:third']);
		expect(r.find('.nested-transition-detail').textContent).toBe('pending:first');

		r.click('#nested-transition-urgent');
		expect(rowLabels()).toEqual(['urgent:first', 'urgent:second', 'urgent:third']);
		expect(r.find('.nested-transition-detail').textContent).toBe('urgent:first');
		r.unmount();
	});
});

describe('forBlock — pure host-conditional item bodies', () => {
	it('skips identical-identity survivor bodies when siblings change', () => {
		const items = [countedRow(1, 'a', true), countedRow(2, 'b'), countedRow(3, 'c', true)];
		const r = mount(PureConditionalList, { items });
		try {
			expect(r.findAll('.pc-row').map((li) => li.textContent)).toEqual(['a:1', 'b:1', 'c:1']);
			expect(r.findAll('.pc-flag')).toHaveLength(2);

			// A new array carrying the SAME item objects for rows 1 and 3: only the
			// replaced middle row's body may run again — the pure survivors skip, so
			// they never re-read their labels (DepPureList's probe).
			r.update(PureConditionalList, {
				items: [items[0]!, countedRow(2, 'b2', true), items[2]!],
			});
			expect(r.findAll('.pc-row').map((li) => li.textContent)).toEqual(['a:1', 'b2:1', 'c:1']);
			// The changed row re-ran its conditional arm too.
			expect(r.findAll('.pc-flag')).toHaveLength(3);
		} finally {
			r.unmount();
		}
	});

	it('moves DOM on a keyed reorder without re-running survivor bodies', () => {
		const items = [countedRow(1, 'a', true), countedRow(2, 'b'), countedRow(3, 'c')];
		const r = mount(PureConditionalList, { items });
		try {
			const rows = r.findAll('li');
			const flag = r.find('.pc-flag');

			r.update(PureConditionalList, { items: [items[2]!, items[0]!, items[1]!] });
			expect(r.findAll('li')).toEqual([rows[2], rows[0], rows[1]]);
			// Reordered identical-identity survivors skipped their bodies: no label
			// is re-read even though positions changed, and the conditional DOM
			// moved with its row.
			expect(r.findAll('.pc-row').map((li) => li.textContent)).toEqual(['c:1', 'a:1', 'b:1']);
			expect(r.find('.pc-flag')).toBe(flag);
		} finally {
			r.unmount();
		}
	});
});

// A keyed row that reads a module `let` or a mutable global has no witness the
// survivor skip compares: item identity and the deps tuple both stay fixed while
// the read changes. Such rows must re-render on every parent render, in dev and
// production builds alike.
describe.each([false, true])('forBlock — rows reading module or global state (dev=%s)', (dev) => {
	const fixture = loadCompiledFixtureSource(
		readFileSync(resolve(process.cwd(), 'packages/octane/tests/_fixtures/for.tsrx'), 'utf8'),
		{
			id: '/packages/octane/tests/_fixtures/for.tsrx',
			mode: 'client',
			compileOptions: { dev, hmr: false },
		},
	);
	const items = [
		{ href: '/a', label: 'A' },
		{ href: '/b', label: 'B' },
		{ href: '#c', label: 'C' },
	];
	const active = (r: ReturnType<typeof mount>) =>
		r.findAll('li.active').map((li) => li.textContent);

	it.each(['ModuleLetConditionalList', 'ModuleLetTextList'])(
		'%s moves the active row when the module binding changes',
		async (name) => {
			const List = fixture[name] as ComponentBody;
			const r = mount(List, { items, n: 0 });
			try {
				expect(active(r)).toEqual(['A']);
				fixture.setActiveHref('/b');
				await act(() => r.update(List, { items, n: 1 }));
				expect(active(r)).toEqual(['B']);
			} finally {
				r.unmount();
				fixture.setActiveHref('/a');
			}
		},
	);

	it('re-evaluates a module read in a row that also captures a parent local', async () => {
		const List = fixture.ModuleLetDepList as ComponentBody;
		const r = mount(List, { items, prefix: '>' });
		try {
			expect(active(r)).toEqual(['>A']);
			fixture.setActiveHref('/b');
			// Same deps ([prefix]) and same item identities.
			await act(() => r.update(List, { items, prefix: '>' }));
			expect(active(r)).toEqual(['>B']);
		} finally {
			r.unmount();
			fixture.setActiveHref('/a');
		}
	});

	it('re-evaluates a destructured header default on survivors', async () => {
		const header = loadCompiledFixtureSource(
			`
			let fallbackLabel = 'module-a';
			export function setFallbackLabel(value) { fallbackLabel = value; }
			export function ModuleDefault(props) @{
				<ul>@for (const { id, label = fallbackLabel } of props.items; key id) {
					<li>{label as string}</li>
				}</ul>
			}
			export function LocalDefault(props) @{
				const fallback = props.fallback;
				<ul>@for (const { id, label = fallback } of props.items; key id) {
					<li>{label as string}</li>
				}</ul>
			}
		`,
			{ id: '/project/HeaderDefault.tsrx', mode: 'client', compileOptions: { dev, hmr: false } },
		);
		const rows = [{ id: 1 }, { id: 2, label: 'own' }];
		const byModule = mount(header.ModuleDefault as ComponentBody, { items: rows, n: 0 });
		const byLocal = mount(header.LocalDefault as ComponentBody, {
			items: rows,
			fallback: 'local-a',
		});
		try {
			expect(byModule.container.textContent).toBe('module-aown');
			expect(byLocal.container.textContent).toBe('local-aown');
			header.setFallbackLabel('module-b');
			await act(() =>
				byModule.update(header.ModuleDefault as ComponentBody, { items: rows, n: 1 }),
			);
			await act(() =>
				byLocal.update(header.LocalDefault as ComponentBody, { items: rows, fallback: 'local-b' }),
			);
			expect(byModule.container.textContent).toBe('module-bown');
			expect(byLocal.container.textContent).toBe('local-bown');
		} finally {
			byModule.unmount();
			byLocal.unmount();
		}
	});

	it('re-evaluates an @if over a mutable global', async () => {
		const List = fixture.LocationHashList as ComponentBody;
		const previous = location.hash;
		location.hash = '';
		const r = mount(List, { items, n: 0 });
		try {
			expect(active(r)).toEqual([]);
			location.hash = '#c';
			await act(() => r.update(List, { items, n: 1 }));
			expect(active(r)).toEqual(['C']);
		} finally {
			r.unmount();
			location.hash = previous;
		}
	});
});

describe('keyed list selection', () => {
	const makeRows = () => [
		{ id: 1, label: 'first' },
		{ id: 2, label: 'second' },
		{ id: 3, label: 'third' },
	];

	it('updates the previous and next selected rows without replacing their DOM nodes', () => {
		const items = makeRows();
		const r = mount(KeyedSelectionList, { items, selected: 1 });
		const originalRows = r.findAll('li');

		r.update(KeyedSelectionList, { items, selected: 3 });
		expect(r.findAll('li.selected').map((row) => row.textContent)).toEqual(['third']);
		expect(r.findAll('li')).toEqual(originalRows);

		r.update(KeyedSelectionList, { items, selected: 2 });
		expect(r.findAll('li.selected').map((row) => row.textContent)).toEqual(['second']);
		expect(r.findAll('li')).toEqual(originalRows);
		r.unmount();
	});

	it('handles missing, cleared, and repeated selections', () => {
		const items = makeRows();
		const r = mount(KeyedSelectionList, { items, selected: null });
		expect(r.findAll('li.selected')).toHaveLength(0);

		r.update(KeyedSelectionList, { items, selected: 99 });
		expect(r.findAll('li.selected')).toHaveLength(0);

		r.update(KeyedSelectionList, { items, selected: 2 });
		expect(r.find('.selected').textContent).toBe('second');

		r.update(KeyedSelectionList, { items, selected: 2 });
		expect(r.findAll('.selected')).toHaveLength(1);
		expect(r.find('.selected').textContent).toBe('second');

		r.update(KeyedSelectionList, { items, selected: null });
		expect(r.findAll('li.selected')).toHaveLength(0);
		r.unmount();
	});

	it('uses strict equality for NaN and signed-zero selection keys', () => {
		const items = [
			{ id: Number.NaN, label: 'not a number' },
			{ id: -0, label: 'zero' },
			{ id: 1, label: 'one' },
		];
		const r = mount(KeyedSelectionList, { items, selected: 1 });
		const originalRows = r.findAll('li');

		r.update(KeyedSelectionList, { items, selected: Number.NaN });
		expect(r.findAll('li.selected')).toHaveLength(0);

		r.update(KeyedSelectionList, { items, selected: -0 });
		expect(r.findAll('li.selected')).toEqual([originalRows[1]]);
		r.update(KeyedSelectionList, { items, selected: 0 });
		expect(r.findAll('li.selected')).toEqual([originalRows[1]]);
		r.update(KeyedSelectionList, { items, selected: 99 });
		expect(r.findAll('li.selected')).toHaveLength(0);

		const reordered = [items[2]!, items[0]!, items[1]!];
		r.update(KeyedSelectionList, { items: reordered, selected: Number.NaN });
		expect(r.findAll('li')).toEqual([originalRows[2], originalRows[0], originalRows[1]]);
		expect(r.findAll('li.selected')).toHaveLength(0);
		r.update(KeyedSelectionList, { items: reordered, selected: 0 });
		expect(r.findAll('li.selected')).toEqual([originalRows[1]]);
		r.unmount();
	});

	it('uses SameValue for other captures in a strict-equality selection list', () => {
		const items = makeRows();
		const r = mount(KeyedSelectionProjectionList, { items, selected: 1, projection: 0 });
		expect(r.findAll('li').map((row) => row.getAttribute('data-projection'))).toEqual([
			'Infinity',
			'Infinity',
			'Infinity',
		]);

		r.update(KeyedSelectionProjectionList, { items, selected: 1, projection: -0 });
		expect(r.findAll('li').map((row) => row.getAttribute('data-projection'))).toEqual([
			'-Infinity',
			'-Infinity',
			'-Infinity',
		]);
		expect(r.find('.selected').textContent).toBe('first');
		r.unmount();
	});

	it('matches selection against the authored custom key property', () => {
		const items = [
			{ uuid: 'a-1', label: 'first' },
			{ uuid: 'b-2', label: 'second' },
			{ uuid: 'c-3', label: 'third' },
		];
		const r = mount(KeyedSelectionUuidList, { items, selected: 'a-1' });
		const originalRows = r.findAll('li');

		r.update(KeyedSelectionUuidList, { items, selected: 'c-3' });
		expect(r.find('.selected').textContent).toBe('third');
		expect(r.findAll('li')).toEqual(originalRows);

		r.update(KeyedSelectionUuidList, { items, selected: 'missing' });
		expect(r.findAll('.selected')).toHaveLength(0);
		r.unmount();
	});

	it('updates every matching row when the selection property differs from the key', () => {
		const items = [
			{ uuid: 'a-1', id: 'shared', label: 'first' },
			{ uuid: 'b-2', id: 'other', label: 'second' },
			{ uuid: 'c-3', id: 'shared', label: 'third' },
		];
		const r = mount(MismatchedKeyedSelectionList, { items, selected: 'other' });

		r.update(MismatchedKeyedSelectionList, { items, selected: 'shared' });
		expect(r.findAll('.selected').map((row) => row.textContent)).toEqual(['first', 'third']);
		r.unmount();
	});

	it('updates every row when the selected value also drives another binding', () => {
		const items = makeRows();
		const r = mount(SharedKeyedSelectionList, { items, selected: 1 });

		r.update(SharedKeyedSelectionList, { items, selected: 3 });
		expect(r.findAll('li').map((row) => row.getAttribute('data-selected'))).toEqual([
			'3',
			'3',
			'3',
		]);
		expect(r.find('.selected').textContent).toBe('third');
		r.unmount();
	});

	it('updates every row when another captured parent value changes', () => {
		const items = makeRows();
		const r = mount(KeyedSelectionList, { items, selected: 1, prefix: 'before' });

		r.update(KeyedSelectionList, { items, selected: 3, prefix: 'after' });
		expect(r.findAll('li').map((row) => row.getAttribute('data-prefix'))).toEqual([
			'after',
			'after',
			'after',
		]);
		expect(r.find('.selected').textContent).toBe('third');

		r.update(KeyedSelectionList, { items, selected: 2, prefix: 'after' });
		expect(r.find('.selected').textContent).toBe('second');
		r.unmount();
	});

	it('preserves immutable row updates when returning to an earlier selected key', () => {
		const initialItems = makeRows();
		const r = mount(KeyedSelectionList, { items: initialItems, selected: 1 });
		const originalRows = r.findAll('li');

		r.update(KeyedSelectionList, { items: initialItems, selected: 2 });
		expect(r.findAll('li.selected')).toEqual([originalRows[1]]);

		const updatedItems = [
			initialItems[0]!,
			{ ...initialItems[1]!, label: 'updated second' },
			initialItems[2]!,
		];

		r.update(KeyedSelectionList, { items: updatedItems, selected: 1 });
		expect(labels(r)).toEqual(['first', 'updated second', 'third']);
		expect(r.findAll('li.selected')).toEqual([originalRows[0]]);
		expect(r.findAll('li')).toEqual(originalRows);

		r.update(KeyedSelectionList, { items: updatedItems, selected: 2 });
		expect(r.find('.selected').textContent).toBe('updated second');
		expect(labels(r)).toEqual(['first', 'updated second', 'third']);
		r.unmount();
	});

	it('reasserts controlled values in rows whose selection changes', () => {
		const items = makeRows();
		const r = mount(KeyedSelectionControlledList, { items, selected: 1 });
		const originalRows = r.findAll('li');
		const controls = r.findAll('input') as HTMLInputElement[];
		controls[0]!.focus();
		controls[0]!.value = 'changed outside render';
		controls[1]!.value = 'changed before selection';

		r.update(KeyedSelectionControlledList, { items, selected: 2 });
		expect(controls.map((control) => control.value)).toEqual(items.map((row) => row.label));
		expect(r.findAll('li.selected')).toEqual([originalRows[1]]);
		expect(r.findAll('li')).toEqual(originalRows);
		expect(r.findAll('input')).toEqual(controls);
		expect(document.activeElement).toBe(controls[0]);
		r.unmount();
	});

	it('keeps stable render-function children live when their rows are selected', () => {
		let first = 'first';
		let second = 'second';
		const items = [
			{
				id: 1,
				content: () =>
					createElement('span', { className: 'keyed-selection-readable-child' }, first),
			},
			{
				id: 2,
				content: () =>
					createElement('span', { className: 'keyed-selection-readable-child' }, second),
			},
			{ id: 3, content: 'third' },
		];
		const r = mount(KeyedSelectionRenderableList, { items, selected: 1 });
		const originalRows = r.findAll('li');
		const originalChildren = r.findAll('.keyed-selection-readable-child');
		expect(labels(r)).toEqual(['first', 'second', 'third']);

		first = 'updated first';
		second = 'updated second';
		r.update(KeyedSelectionRenderableList, { items, selected: 2 });
		expect(labels(r)).toEqual(['updated first', 'updated second', 'third']);
		expect(r.findAll('li.selected')).toEqual([originalRows[1]]);
		expect(r.findAll('li')).toEqual(originalRows);
		expect(r.findAll('.keyed-selection-readable-child')).toEqual(originalChildren);

		first = 'selected first again';
		r.update(KeyedSelectionRenderableList, { items, selected: 1 });
		expect(labels(r)).toEqual(['selected first again', 'updated second', 'third']);
		expect(r.findAll('li.selected')).toEqual([originalRows[0]]);
		expect(r.findAll('.keyed-selection-readable-child')).toEqual(originalChildren);
		r.unmount();
	});

	it('keeps selection correct across reordering, removal, clearing, and refill', () => {
		const initialItems = makeRows();
		const r = mount(KeyedSelectionList, { items: initialItems, selected: 2 });
		const selectedRow = r.find('.selected');
		const reordered = [initialItems[2]!, initialItems[1]!, initialItems[0]!];

		r.update(KeyedSelectionList, { items: reordered, selected: 2 });
		expect(labels(r)).toEqual(['third', 'second', 'first']);
		expect(r.find('.selected')).toBe(selectedRow);

		const withoutSelected = [reordered[0]!, reordered[2]!];
		r.update(KeyedSelectionList, { items: withoutSelected, selected: 2 });
		expect(labels(r)).toEqual(['third', 'first']);
		expect(r.findAll('.selected')).toHaveLength(0);

		r.update(KeyedSelectionList, { items: [], selected: null });
		expect(r.findAll('li')).toHaveLength(0);

		r.update(KeyedSelectionList, { items: initialItems, selected: 3 });
		expect(labels(r)).toEqual(['first', 'second', 'third']);
		expect(r.find('.selected').textContent).toBe('third');
		r.unmount();
	});

	it.each([
		['authored text casts', 'KeyedSelectionList'],
		['String() conversions', 'KeyedSelectionConvertedList'],
	] as const)(
		'adopts server-rendered rows with %s and keeps them live when selection changes',
		(_, name) => {
			const List = { KeyedSelectionList, KeyedSelectionConvertedList }[name];
			const items = makeRows();
			const props = { items, selected: 1, prefix: 'hydrated' };
			const server = loadServerFixture('packages/octane/tests/_fixtures/for.tsrx', {
				compileOptions: { hmr: false, dev: false },
			});
			const container = document.createElement('div');
			document.body.appendChild(container);
			container.innerHTML = ServerRuntime.renderToString(server[name], props).html;
			const originalRows = Array.from(container.querySelectorAll('li'));
			const root = hydrateRoot(container, List, props);
			flushSync(() => {});

			expect(Array.from(container.querySelectorAll('li'))).toEqual(originalRows);
			expect(container.querySelector('.selected')?.textContent).toBe('first');

			flushSync(() => root.render(List, { ...props, selected: 3 }));
			expect(Array.from(container.querySelectorAll('li'))).toEqual(originalRows);
			expect(container.querySelector('.selected')?.textContent).toBe('third');

			root.unmount();
			container.remove();
		},
	);

	it('keeps the committed selection while a later transition sibling suspends', async () => {
		const items = makeRows();
		const initialPromise = Promise.resolve('initial');
		let resolveNext!: (value: string) => void;
		const nextPromise = new Promise<string>((resolve) => {
			resolveNext = resolve;
		});
		await Promise.resolve();
		const r = mount(KeyedSelectionTransition, { items, initialPromise, nextPromise });
		await act(() => {});
		expect(r.find('#selection-transition-list .selected').textContent).toBe('first');
		expect(r.find('#selection-transition-value').textContent).toBe('initial');

		r.click('#selection-transition-bump');
		expect(r.find('#selection-transition-list .selected').textContent).toBe('first');
		expect(r.find('#selection-transition-value').textContent).toBe('initial');
		expect(r.findAll('#selection-transition-fallback')).toHaveLength(0);

		await act(() => resolveNext('resolved'));
		expect(r.find('#selection-transition-list .selected').textContent).toBe('second');
		expect(r.find('#selection-transition-value').textContent).toBe('resolved');

		r.click('#selection-transition-urgent');
		expect(r.findAll('#selection-transition-list .selected')).toHaveLength(1);
		expect(r.find('#selection-transition-list .selected').textContent).toBe('third');
		r.unmount();
	});
});

describe('keyed rows that suspend on their first mount', () => {
	const cases = [
		['a direct host root', SuspendingRowHostList],
		['a component whose only root is the row element', SuspendingRowComponentList],
		['a conditional whose arms are single row elements', SuspendingRowConditionalList],
	] as const;

	for (const [shape, List] of cases) {
		it(`leaves no partial row behind when ${shape} suspends, then shows the retried row`, async () => {
			let resolve!: (value: string) => void;
			const text = new Promise<string>((done) => {
				resolve = done;
			});
			const r = mount(List, { rows: ['b'], text });
			try {
				expect(r.find('#suspending-row-pending').textContent).toBe('loading');
				expect(r.findAll('.suspending-row')).toHaveLength(0);

				await act(async () => {
					resolve('R');
					await text;
				});
				expect(r.findAll('#suspending-row-pending')).toHaveLength(0);
				expect(stripComments(r.find('section').innerHTML)).toBe(
					'<ul id="suspending-row-list">' +
						'<li class="suspending-row">b<em class="suspending-row-detail">R</em></li>' +
						'</ul><b>tail</b>',
				);
			} finally {
				resolve('R');
				r.unmount();
			}
		});

		it(`keeps row order when ${shape} suspends after a completed sibling`, async () => {
			let resolve!: (value: string) => void;
			const text = new Promise<string>((done) => {
				resolve = done;
			});
			const r = mount(List, { rows: ['a', 'b'], text });
			try {
				expect(r.findAll('.suspending-row')).toHaveLength(0);

				await act(async () => {
					resolve('R');
					await text;
				});
				expect(stripComments(r.find('#suspending-row-list').innerHTML)).toBe(
					'<li class="suspending-row">a</li>' +
						'<li class="suspending-row">b<em class="suspending-row-detail">R</em></li>',
				);
			} finally {
				resolve('R');
				r.unmount();
			}
		});

		it(`leaves no partial row behind when ${shape} is inserted by an update and suspends`, async () => {
			let resolve!: (value: string) => void;
			const text = new Promise<string>((done) => {
				resolve = done;
			});
			const r = mount(List, { rows: ['a'], text });
			try {
				const survivor = r.find('.suspending-row');
				expect(stripComments(r.find('#suspending-row-list').innerHTML)).toBe(
					'<li class="suspending-row">a</li>',
				);

				r.update(List, { rows: ['b', 'a'], text });
				expect(r.find('#suspending-row-pending').textContent).toBe('loading');

				await act(async () => {
					resolve('R');
					await text;
				});
				expect(stripComments(r.find('#suspending-row-list').innerHTML)).toBe(
					'<li class="suspending-row">b<em class="suspending-row-detail">R</em></li>' +
						'<li class="suspending-row">a</li>',
				);
				expect(r.findAll('.suspending-row')[1]).toBe(survivor);
			} finally {
				resolve('R');
				r.unmount();
			}
		});
	}

	const earlyCases = [
		['a direct host row', EarlySuspendingRowHostList],
		['a component row', EarlySuspendingRowComponentList],
	] as const;

	for (const [shape, List] of earlyCases) {
		it(`keeps the committed row before ${shape} that suspends before creating its element`, async () => {
			let resolve!: (value: string) => void;
			const text = new Promise<string>((done) => {
				resolve = done;
			});
			const r = mount(List, { rows: ['a'], text });
			try {
				const survivor = r.find('.suspending-row');

				r.update(List, { rows: ['a', 'b'], text });
				expect(r.find('#suspending-row-pending').textContent).toBe('loading');

				await act(async () => {
					resolve('R');
					await text;
				});
				expect(stripComments(r.find('#suspending-row-list').innerHTML)).toBe(
					'<li class="suspending-row">a</li><li class="suspending-row">bR</li>',
				);
				expect(r.find('.suspending-row')).toBe(survivor);
			} finally {
				resolve('R');
				r.unmount();
			}
		});
	}
});

describe('large keyed list fills', () => {
	const makeRows = (length = 24) =>
		Array.from({ length }, (_, index) => ({ id: index + 1, label: `row ${index + 1}` }));

	it.each([
		['authored text', FastHostKeyedList, '#fast-host-keyed-list'],
		['String() conversions', FastHostConvertedList, '#fast-host-converted-list'],
	] as const)(
		'preserves row order, static siblings, delegated events, selection, and keyed identity with %s',
		(_, List, listId) => {
			const items = makeRows();
			const picked: number[] = [];
			const onPick = (id: number) => picked.push(id);
			const r = mount(List, { items: [], selected: null, onPick });

			r.update(List, { items, selected: 5, onPick });
			const rows = r.findAll('.fast-host-row');
			expect(rows.map((row) => row.textContent)).toEqual(items.map((row) => row.label));
			expect(rows.every((row) => row.isConnected)).toBe(true);
			expect(r.find(listId).firstElementChild?.className).toBe('fast-host-before');
			expect(r.find(listId).lastElementChild?.className).toBe('fast-host-after');
			expect(r.find('.fast-host-row.selected').textContent).toBe('row 5');

			r.click('[data-fast-host-id="5"]');
			expect(picked).toEqual([5]);
			r.update(List, { items, selected: 20, onPick });
			expect(r.findAll('.fast-host-row')).toEqual(rows);
			expect(r.find('.fast-host-row.selected').textContent).toBe('row 20');

			const changed = items.map((row) =>
				row.id === 12 ? { ...row, label: 'updated row 12' } : row,
			);
			r.update(List, { items: changed, selected: 12, onPick });
			expect(r.find('[data-fast-host-id="12"]').textContent).toBe('updated row 12');
			expect(r.findAll('.fast-host-row')).toEqual(rows);

			// Removing a row shifts the surviving suffix, including rows whose inputs
			// change in the same update. Reinsertions must keep those survivors alive.
			const removed = changed
				.filter((row) => row.id !== 5)
				.map((row) => (row.id === 20 ? { ...row, label: 'updated row 20' } : row));
			r.update(List, { items: removed, selected: 12, onPick });
			const survivors = rows.filter((_, index) => index !== 4);
			const remaining = r.findAll('.fast-host-row');
			expect(remaining).toHaveLength(survivors.length);
			remaining.forEach((row, index) => expect(row).toBe(survivors[index]));
			expect(r.find('[data-fast-host-id="20"]').textContent).toBe('updated row 20');
			r.update(List, { items: removed.slice(1), selected: 20, onPick });
			expect(r.find('.fast-host-row.selected')).toBe(rows[19]);
			r.click('[data-fast-host-id="20"]');
			expect(picked).toEqual([5, 20]);
			r.update(List, { items: changed, selected: 12, onPick });
			const restored = r.findAll('.fast-host-row');
			for (let index = 0; index < rows.length; index++) {
				if (index !== 0 && index !== 4) expect(restored[index]).toBe(rows[index]);
			}
			expect(r.find('[data-fast-host-id="20"]').textContent).toBe('row 20');

			const reversed = changed.toReversed();
			r.update(List, { items: reversed, selected: 12, onPick });
			expect(r.findAll('.fast-host-row')).toEqual(restored.toReversed());
			r.update(List, { items: [], selected: null, onPick });
			expect(r.findAll('.fast-host-row')).toHaveLength(0);
			r.update(List, { items, selected: 1, onPick });
			expect(r.findAll('.fast-host-row').map((row) => row.textContent)).toEqual(
				items.map((row) => row.label),
			);
			r.unmount();
		},
	);

	it('keeps mapped JSX rows interactive and reusable after an empty-to-populated update', () => {
		const items = makeRows();
		const picked: number[] = [];
		const onPick = (id: number) => picked.push(id);
		const r = mount(FastHostMappedList, { items: [], selected: null, onPick });

		r.update(FastHostMappedList, { items, selected: 6, onPick });
		const rows = r.findAll('.fast-host-mapped-row');
		expect(rows.map((row) => row.textContent)).toEqual(items.map((row) => row.label));
		expect(rows.every((row) => row.isConnected)).toBe(true);
		expect(r.find('.fast-host-mapped-row.selected').textContent).toBe('row 6');
		r.click('[data-fast-host-id="6"]');
		expect(picked).toEqual([6]);

		r.update(FastHostMappedList, { items: items.toReversed(), selected: 20, onPick });
		expect(r.findAll('.fast-host-mapped-row')).toEqual(rows.toReversed());
		expect(r.find('.fast-host-mapped-row.selected').textContent).toBe('row 20');
		r.unmount();
	});

	it('handles small lists and initially populated lists without changing their behavior', () => {
		const onPick = () => {};
		const small = makeRows(15);
		const large = makeRows();
		const r = mount(FastHostKeyedList, { items: [], selected: null, onPick });

		r.update(FastHostKeyedList, { items: small, selected: 15, onPick });
		expect(r.findAll('.fast-host-row')).toHaveLength(15);
		expect(r.find('.fast-host-row.selected').textContent).toBe('row 15');
		r.update(FastHostKeyedList, { items: [], selected: null, onPick });
		r.update(FastHostKeyedList, { items: makeRows(16), selected: 16, onPick });
		expect(r.findAll('.fast-host-row')).toHaveLength(16);
		expect(r.find('.fast-host-row.selected').textContent).toBe('row 16');
		r.unmount();

		const initiallyPopulated = mount(FastHostKeyedList, {
			items: large,
			selected: 24,
			onPick,
		});
		expect(initiallyPopulated.findAll('.fast-host-row')).toHaveLength(24);
		expect(initiallyPopulated.find('.fast-host-row.selected').textContent).toBe('row 24');
		initiallyPopulated.unmount();
	});

	it('retains the ordinary first-fill behavior when sibling rows share a key', () => {
		const items = makeRows();
		items[12] = { id: items[3]!.id, label: 'same key' };
		const onPick = () => {};
		const r = mount(FastHostKeyedList, { items: [], selected: null, onPick });

		r.update(FastHostKeyedList, { items, selected: null, onPick });
		expect(r.findAll('.fast-host-row').map((row) => row.textContent)).toEqual(
			items.map((row) => row.label),
		);
		r.update(FastHostKeyedList, { items: [], selected: null, onPick });
		expect(r.findAll('.fast-host-row')).toHaveLength(0);
		r.unmount();

		const mapped = mount(FastHostMappedList, { items: [], selected: null, onPick });
		mapped.update(FastHostMappedList, { items, selected: null, onPick });
		expect(mapped.findAll('.fast-host-mapped-row').map((row) => row.textContent)).toEqual(
			items.map((row) => row.label),
		);
		mapped.update(FastHostMappedList, { items: [], selected: null, onPick });
		expect(mapped.findAll('.fast-host-mapped-row')).toHaveLength(0);
		mapped.unmount();
	});

	it('connects custom-element descendants in their ordinary row-by-row order', () => {
		const observed: number[] = [];
		class FastHostRowElement extends HTMLDivElement {
			connectedCallback() {
				observed.push(
					this.ownerDocument.querySelectorAll('#fast-host-custom-list [is="octane-fast-host-row"]')
						.length,
				);
			}
		}
		customElements.define('octane-fast-host-row', FastHostRowElement, { extends: 'div' });
		const items = makeRows();
		const r = mount(FastHostCustomList, { items: [] });

		r.update(FastHostCustomList, { items });
		expect(observed).toEqual(items.map((_, index) => index + 1));
		expect(r.findAll('.fast-host-custom-row').map((row) => row.textContent)).toEqual(
			items.map((row) => row.label),
		);
		r.unmount();
	});

	it('attaches row refs only after their elements are connected and releases them on unmount', () => {
		const connected: boolean[] = [];
		let detached = 0;
		const onRef = (element: HTMLLIElement | null) => {
			if (element === null) detached++;
			else connected.push(element.isConnected);
		};
		const items = makeRows();
		const r = mount(FastHostRefList, { items: [], onRef });

		r.update(FastHostRefList, { items, onRef });
		expect(r.findAll('.fast-host-ref-row')).toHaveLength(items.length);
		expect(connected).toEqual(items.map(() => true));
		r.unmount();
		expect(detached).toBe(items.length);
	});

	it('preserves controlled input values, focus, and survivor identity', () => {
		const items = makeRows();
		const r = mount(FastHostControlledList, { items: [] });
		r.update(FastHostControlledList, { items });
		const controls = r.findAll('.fast-host-controlled-row') as HTMLInputElement[];
		controls[0]!.focus();
		expect(document.activeElement).toBe(controls[0]);
		expect(controls.map((control) => control.value)).toEqual(items.map((row) => row.label));

		const changed = items.map((row) => (row.id === 2 ? { ...row, label: 'updated' } : row));
		r.update(FastHostControlledList, { items: changed });
		expect(r.findAll('.fast-host-controlled-row')).toEqual(controls);
		expect(controls[1]!.value).toBe('updated');
		expect(document.activeElement).toBe(controls[0]);
		r.unmount();
	});

	it('renders every row before any of them connects, as React does', () => {
		const items = makeRows().map((row) => ({
			id: row.id,
			read: () =>
				String(
					document.querySelectorAll('#fast-host-render-call-list .fast-host-render-call-row')
						.length,
				),
		}));
		const r = mount(FastHostRenderCallList, { items: [] });
		r.update(FastHostRenderCallList, { items });
		expect(r.findAll('.fast-host-render-call-row').map((row) => row.textContent)).toEqual(
			items.map(() => '0'),
		);
		r.unmount();
	});

	it('evaluates implicit row getters in their represented context scope', () => {
		const items = makeRows().map(({ id }) => ({
			id,
			get label() {
				return `${use(FastRowContext)} ${id}`;
			},
		}));
		const r = mount(FastContextGetterList, { items: [], value: 'inside' });

		r.update(FastContextGetterList, { items, value: 'inside' });
		expect(r.findAll('.fast-context-getter-row').map((row) => row.textContent)).toEqual(
			items.map(({ id }) => `inside ${id}`),
		);
		r.unmount();
	});

	it('renders dynamic mapped component values before their rows connect', () => {
		const renderRows: number[] = [];
		const renderValues: string[] = [];
		const attached: boolean[] = [];
		const onRender = (connectedRows: number, value: string) => {
			renderRows.push(connectedRows);
			renderValues.push(value);
		};
		const onRef = (element: HTMLSpanElement | null) => {
			if (element !== null) attached.push(element.isConnected);
		};
		const items = makeRows().map(({ id }) => ({
			id,
			content: createElement(FastRenderableProbe, { onRender, onRef }),
		}));
		const r = mount(FastMappedRenderableList, { items: [], value: 'inside' });

		r.update(FastMappedRenderableList, { items, value: 'inside' });
		// Rows connect at commit, so no render sees one; refs attach after.
		expect(renderRows).toEqual(items.map(() => 0));
		expect(renderValues).toEqual(items.map(() => 'inside'));
		expect(attached).toEqual(items.map(() => true));
		expect(r.findAll('.fast-renderable-row').map((row) => row.textContent)).toEqual(
			items.map(() => 'inside'),
		);
		r.unmount();
	});

	it('disposes a throwing dynamic child together with every completed row', () => {
		let shouldThrow = true;
		let renders = 0;
		const attached: boolean[] = [];
		const onRender = () => {
			if (++renders === 12 && shouldThrow) throw new Error('child failed');
		};
		const onRef = (element: HTMLSpanElement | null) => {
			if (element !== null) attached.push(element.isConnected);
		};
		const items = makeRows().map(({ id }) => ({
			id,
			content: createElement(FastRenderableProbe, { onRender, onRef }),
		}));
		const r = mount(FastMappedBoundaryList, { items: [], value: 'inside' });

		r.update(FastMappedBoundaryList, { items, value: 'inside' });
		expect(r.findAll('.fast-renderable-row')).toHaveLength(0);
		expect(r.find('#fast-mapped-renderable-retry').textContent).toBe('child failed');
		expect(attached).toEqual([]);

		shouldThrow = false;
		r.click('#fast-mapped-renderable-retry');
		expect(r.findAll('.fast-renderable-row')).toHaveLength(items.length);
		expect(attached).toEqual(items.map(() => true));
		r.unmount();
	});

	it('rolls back an implicit getter suspension and remounts cleanly on resolution', async () => {
		let resolve!: (value: string) => void;
		const promise = new Promise<string>((done) => {
			resolve = done;
		});
		const items = makeRows().map(({ id, label }) => ({
			id,
			get label() {
				return id === 12 ? use(promise) : label;
			},
		}));
		const r = mount(FastSuspendingGetterList, { items: [] });

		r.update(FastSuspendingGetterList, { items });
		expect(r.findAll('.fast-suspending-getter-row')).toHaveLength(0);
		expect(r.find('#fast-suspending-getter-pending').textContent).toBe('loading');

		await act(() => resolve('resolved row 12'));
		expect(r.findAll('.fast-suspending-getter-row')).toHaveLength(items.length);
		expect(r.findAll('.fast-suspending-getter-row')[11]!.textContent).toBe('resolved row 12');
		r.unmount();
	});

	it('disposes every completed row when an implicit getter throws, then retries', () => {
		let shouldThrow = true;
		const items = makeRows().map(({ id, label }) => ({
			id,
			get label() {
				if (id === 12 && shouldThrow) throw new Error('row failed');
				return label;
			},
		}));
		const r = mount(FastSuspendingGetterList, { items: [] });

		r.update(FastSuspendingGetterList, { items });
		expect(r.findAll('.fast-suspending-getter-row')).toHaveLength(0);
		expect(r.find('#fast-suspending-getter-retry').textContent).toBe('row failed');

		shouldThrow = false;
		r.click('#fast-suspending-getter-retry');
		expect(r.findAll('.fast-suspending-getter-row').map((row) => row.textContent)).toEqual(
			makeRows().map((row) => row.label),
		);
		r.unmount();
	});

	it('unwinds completed rows when a key getter throws and evaluates each key only once', () => {
		let shouldThrow = true;
		const reads: number[] = [];
		const items = makeRows().map(({ id, label }) => ({
			get id() {
				reads.push(id);
				if (id === 12 && shouldThrow) throw new Error('key failed');
				return id;
			},
			label,
		}));
		const r = mount(FastSuspendingGetterList, { items: [] });

		r.update(FastSuspendingGetterList, { items });
		expect(reads).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
		expect(r.findAll('.fast-suspending-getter-row')).toHaveLength(0);
		expect(r.find('#fast-suspending-getter-retry').textContent).toBe('key failed');

		shouldThrow = false;
		reads.length = 0;
		r.click('#fast-suspending-getter-retry');
		expect(reads).toEqual(Array.from({ length: items.length }, (_, index) => index + 1));
		expect(r.findAll('.fast-suspending-getter-row')).toHaveLength(items.length);
		r.unmount();
	});

	it('discards a small keyed prefix after a key error and a later suspension', async () => {
		let failKey = true;
		let resolve!: (value: string) => void;
		const pending = new Promise<string>((done) => {
			resolve = done;
		});
		const abortedPrefixes: Element[][] = [];
		const items = makeRows(3).map(({ id, label }) => ({
			get id() {
				if (id === 3) {
					abortedPrefixes.push(
						Array.from(document.querySelectorAll('#fast-suspending-getter-list li')),
					);
					if (failKey) throw new Error('key failed');
				}
				return id;
			},
			get label() {
				return id === 3 ? use(pending) : label;
			},
		}));
		const r = mount(FastSuspendingGetterList, { items: [] });
		try {
			r.update(FastSuspendingGetterList, { items });
			expect(r.find('#fast-suspending-getter-retry').textContent).toBe('key failed');
			// The completed prefix renders off-document and never connects.
			expect(abortedPrefixes[0]).toHaveLength(0);
			expect(r.findAll('.fast-suspending-getter-row')).toHaveLength(0);

			failKey = false;
			r.click('#fast-suspending-getter-retry');
			expect(r.find('#fast-suspending-getter-pending').textContent).toBe('loading');
			// The retry builds a fresh body off-document too: its discarded prefix
			// never connects.
			expect(abortedPrefixes[1]).toHaveLength(0);
			expect(r.findAll('.fast-suspending-getter-row')).toHaveLength(0);

			await act(() => resolve('resolved row 3'));
			const rows = r.findAll('.fast-suspending-getter-row');
			expect(rows.map((row) => row.textContent)).toEqual(['row 1', 'row 2', 'resolved row 3']);
			expect(rows.every((row) => row.isConnected)).toBe(true);
			r.update(FastSuspendingGetterList, { items: items.toReversed() });
			expect(r.findAll('.fast-suspending-getter-row')).toEqual(rows.toReversed());
		} finally {
			resolve('resolved row 3');
			r.unmount();
		}
	});

	describe('compiled with native signal reads', () => {
		// Rows that read signals natively must leave signals writable once the
		// render returns, whether the fill completes, throws, or suspends. Dev
		// compiles mount every list through the ordinary row renderer.
		const source = `
import type { SignalHandle } from 'octane/signals';
import 'octane/signals';

export function NativeRows(props: {
	items: readonly { id: number; label: string | SignalHandle<string> }[];
}) @{
	@try {
		<ul>
			@for (const row of props.items; key row.id) {
				<li class="native-row">{row.label as string}</li>
			}
		</ul>
	} @pending {
		<span id="native-rows-pending">{'loading'}</span>
	} @catch (error) {
		<span id="native-rows-error">{(error as Error).message as string}</span>
	}
}
`;
		const rowText = (r: ReturnType<typeof mount>) =>
			r.findAll('.native-row').map((row) => row.textContent);
		const expectWritable = (key: string) => {
			const scope = createScope({ scopeKey: key });
			try {
				const probe$ = scope.signal$('probe', 0);
				probe$.set(1);
				expect(probe$.get()).toBe(1);
			} finally {
				scope.dispose();
			}
		};

		for (const strong of [false, true]) {
			const { NativeRows } = loadCompiledFixtureSource(source, {
				id: `/native-fast-host-rows-${strong}.tsrx`,
				mode: 'client',
				compileOptions: { dev: false, hmr: false, strong, nativeReads: true },
				runtimeModules: {
					'octane/signals': Signals,
					'octane/signals/client': ClientSignals,
					'octane/signals/server': ServerSignals,
				},
			});
			const mode = strong ? 'Strong' : 'production';

			it(`keeps signals writable and rows live after an empty list fills (${mode})`, () => {
				const scope = createScope({ scopeKey: `native-fast-host-fill-${mode}` });
				const label$ = scope.signal$('label', 'live row');
				const items: { id: number; label: string | SignalHandle<string> }[] = makeRows();
				items[7] = { id: 8, label: label$ };
				const expected = makeRows().map((row) => row.label);
				const r = mount(NativeRows, { items: [] });
				try {
					r.update(NativeRows, { items });
					expected[7] = 'live row';
					expect(rowText(r)).toEqual(expected);
					expectWritable(`native-fast-host-fill-probe-${mode}`);

					flushSync(() => label$.set('updated row'));
					expected[7] = 'updated row';
					expect(rowText(r)).toEqual(expected);
				} finally {
					r.unmount();
					scope.dispose();
				}
			});

			it(`keeps signals writable after a filling row throws (${mode})`, () => {
				const items = makeRows().map(({ id, label }) => ({
					id,
					get label() {
						if (id === 8) throw new Error('row failed');
						return label;
					},
				}));
				const r = mount(NativeRows, { items: [] });
				try {
					r.update(NativeRows, { items });
					expect(r.find('#native-rows-error').textContent).toBe('row failed');
					expectWritable(`native-fast-host-throw-${mode}`);
				} finally {
					r.unmount();
				}
			});

			it(`keeps signals writable while and after a filling row suspends (${mode})`, async () => {
				let resolve!: (value: string) => void;
				const promise = new Promise<string>((done) => {
					resolve = done;
				});
				const items = makeRows().map(({ id, label }) => ({
					id,
					get label() {
						return id === 8 ? use(promise) : label;
					},
				}));
				const r = mount(NativeRows, { items: [] });
				try {
					r.update(NativeRows, { items });
					expect(r.find('#native-rows-pending').textContent).toBe('loading');
					expectWritable(`native-fast-host-pending-${mode}`);

					await act(() => resolve('resolved row'));
					const expected = makeRows().map((row) => row.label);
					expected[7] = 'resolved row';
					expect(rowText(r)).toEqual(expected);
					expectWritable(`native-fast-host-resolved-${mode}`);
				} finally {
					resolve('resolved row');
					r.unmount();
				}
			});
		}
	});

	it('adopts a populated server list without replacing its original rows or losing events', () => {
		const items = makeRows();
		const picked: number[] = [];
		const onPick = (id: number) => picked.push(id);
		const props = { items, selected: 8, onPick };
		const server = loadServerFixture('packages/octane/tests/_fixtures/for.tsrx', {
			compileOptions: { hmr: false, dev: false },
		});
		const container = document.createElement('div');
		document.body.appendChild(container);
		container.innerHTML = ServerRuntime.renderToString(server.FastHostKeyedList, props).html;
		const originalRows = Array.from(container.querySelectorAll('.fast-host-row'));
		const root = hydrateRoot(container, FastHostKeyedList, props);
		flushSync(() => {});

		expect(Array.from(container.querySelectorAll('.fast-host-row'))).toEqual(originalRows);
		expect(container.querySelector('.fast-host-row.selected')?.textContent).toBe('row 8');
		flushSync(() => (container.querySelector('[data-fast-host-id="8"]') as HTMLElement).click());
		expect(picked).toEqual([8]);
		flushSync(() => root.render(FastHostKeyedList, { ...props, selected: 12 }));
		expect(Array.from(container.querySelectorAll('.fast-host-row'))).toEqual(originalRows);
		expect(container.querySelector('.fast-host-row.selected')?.textContent).toBe('row 12');
		root.unmount();
		container.remove();
	});

	it('rolls back a suspended transition fill and restores the full list when it retries', async () => {
		const items = makeRows();
		const initialPromise = Promise.resolve('initial');
		let resolveNext!: (value: string) => void;
		const nextPromise = new Promise<string>((resolve) => {
			resolveNext = resolve;
		});
		await Promise.resolve();
		const r = mount(FastHostTransitionList, { items, initialPromise, nextPromise });
		await act(() => {});
		expect(r.findAll('.fast-host-transition-row')).toHaveLength(0);
		expect(r.find('#fast-host-transition-value').textContent).toBe('initial');

		r.click('#fast-host-transition-fill');
		expect(r.findAll('.fast-host-transition-row')).toHaveLength(0);
		expect(r.find('#fast-host-transition-value').textContent).toBe('initial');
		expect(r.findAll('#fast-host-transition-fallback')).toHaveLength(0);

		await act(() => resolveNext('resolved'));
		expect(r.findAll('.fast-host-transition-row').map((row) => row.textContent)).toEqual(
			items.map((row) => row.label),
		);
		expect(r.find('#fast-host-transition-value').textContent).toBe('resolved');
		r.unmount();
	});
});

describe('nested keyed list reordering', () => {
	const makeGroups = (length = 11) =>
		Array.from({ length }, (_, groupIndex) => {
			const id = groupIndex + 1;
			return {
				id,
				label: `group ${id}`,
				rows: Array.from({ length: 17 + (groupIndex % 5) }, (_, rowIndex) => ({
					id: id * 100 + rowIndex + 1,
					label: `row ${id}:${rowIndex + 1}`,
				})),
			};
		});

	const reorderGroups = (groups: ReturnType<typeof makeGroups>, prefix = 'updated') =>
		groups.toReversed().map((group) => ({
			...group,
			label: `${prefix} group ${group.id}`,
			rows: group.rows.toReversed().map((row) => ({
				...row,
				label: `${prefix} row ${row.id}`,
			})),
		}));

	const expectGroups = (r: ReturnType<typeof mount>, groups: ReturnType<typeof makeGroups>) => {
		const renderedGroups = r.findAll('.nested-reorder-group');
		expect(renderedGroups.map((group) => Number(group.getAttribute('data-reorder-group')))).toEqual(
			groups.map((group) => group.id),
		);
		for (let index = 0; index < groups.length; index++) {
			const group = groups[index]!;
			const renderedGroup = renderedGroups[index]!;
			expect(renderedGroup.querySelector('h3')?.textContent).toBe(group.label);
			const rows = Array.from(renderedGroup.querySelectorAll('.nested-reorder-row'));
			expect(rows.map((row) => Number(row.getAttribute('data-reorder-row')))).toEqual(
				group.rows.map((row) => row.id),
			);
			expect(rows.map((row) => row.textContent)).toEqual(group.rows.map((row) => row.label));
		}
	};

	it('keeps every group and row alive when both nesting levels reorder together', () => {
		const warmRows = Array.from({ length: 29 }, (_, index) => ({
			id: index + 1,
			label: `warm row ${index + 1}`,
		}));
		const warm = mount(List, { items: warmRows });
		warm.update(List, { items: warmRows.toReversed() });
		warm.unmount();

		const groups = makeGroups();
		const picked: Array<[number, number]> = [];
		const onPick = (groupId: number, rowId: number) => picked.push([groupId, rowId]);
		const r = mount(NestedKeyedReorderList, { groups, onPick });
		const groupNodes = new Map(
			r
				.findAll('.nested-reorder-group')
				.map((group) => [Number(group.getAttribute('data-reorder-group')), group]),
		);
		const rowNodes = new Map(
			r
				.findAll('.nested-reorder-row')
				.map((row) => [Number(row.getAttribute('data-reorder-row')), row]),
		);
		const preservedButton = r.find('[data-reorder-row="112"] button') as HTMLButtonElement;
		preservedButton.focus();
		expect(document.activeElement).toBe(preservedButton);

		const reversed = groups.toReversed().map((group, groupIndex) => {
			const split = 2 + (groupIndex % 5);
			const rows = [...group.rows.slice(split), ...group.rows.slice(0, split)];
			return {
				...group,
				label: `updated group ${group.id}`,
				rows: rows.map((row) => ({ ...row, label: `updated row ${row.id}` })),
			};
		});
		r.update(NestedKeyedReorderList, { groups: reversed, onPick });
		expectGroups(r, reversed);
		for (const group of reversed) {
			expect(r.find(`[data-reorder-group="${group.id}"]`)).toBe(groupNodes.get(group.id));
			for (const row of group.rows) {
				expect(r.find(`[data-reorder-row="${row.id}"]`)).toBe(rowNodes.get(row.id));
			}
		}
		expect(r.find('[data-reorder-row="112"] button')).toBe(preservedButton);
		preservedButton.focus();
		expect(document.activeElement).toBe(preservedButton);
		r.click('[data-reorder-row="112"] button');
		expect(picked).toEqual([[1, 112]]);

		const shortened = reversed
			.slice(0, 8)
			.toReversed()
			.map((group) => ({
				...group,
				label: `short group ${group.id}`,
				rows: group.rows
					.slice(0, 13)
					.toReversed()
					.map((row) => ({ ...row, label: `short row ${row.id}` })),
			}));
		r.update(NestedKeyedReorderList, { groups: shortened, onPick });
		expectGroups(r, shortened);
		for (const group of shortened) {
			expect(r.find(`[data-reorder-group="${group.id}"]`)).toBe(groupNodes.get(group.id));
			for (const row of group.rows) {
				expect(r.find(`[data-reorder-row="${row.id}"]`)).toBe(rowNodes.get(row.id));
			}
		}
		r.unmount();
	});

	it('adopts server-rendered nested rows and preserves their identity during both reorders', () => {
		const groups = makeGroups(8);
		const picked: Array<[number, number]> = [];
		const onPick = (groupId: number, rowId: number) => picked.push([groupId, rowId]);
		const props = { groups, onPick };
		const server = loadServerFixture('packages/octane/tests/_fixtures/for.tsrx', {
			compileOptions: { hmr: false, dev: false },
		});
		const container = document.createElement('div');
		document.body.appendChild(container);
		container.innerHTML = ServerRuntime.renderToString(server.NestedKeyedReorderList, props).html;
		const groupNodes = new Map(
			Array.from(container.querySelectorAll('.nested-reorder-group')).map((group) => [
				Number(group.getAttribute('data-reorder-group')),
				group,
			]),
		);
		const rowNodes = new Map(
			Array.from(container.querySelectorAll('.nested-reorder-row')).map((row) => [
				Number(row.getAttribute('data-reorder-row')),
				row,
			]),
		);
		const root = hydrateRoot(container, NestedKeyedReorderList, props);
		flushSync(() => {});
		expect(Array.from(container.querySelectorAll('.nested-reorder-group'))).toEqual([
			...groupNodes.values(),
		]);

		const reordered = reorderGroups(groups, 'hydrated');
		flushSync(() => root.render(NestedKeyedReorderList, { groups: reordered, onPick }));
		expect(
			Array.from(container.querySelectorAll('.nested-reorder-group')).map((group) =>
				Number(group.getAttribute('data-reorder-group')),
			),
		).toEqual(reordered.map((group) => group.id));
		for (const group of reordered) {
			expect(container.querySelector(`[data-reorder-group="${group.id}"]`)).toBe(
				groupNodes.get(group.id),
			);
			for (const row of group.rows) {
				expect(container.querySelector(`[data-reorder-row="${row.id}"]`)).toBe(
					rowNodes.get(row.id),
				);
			}
		}
		flushSync(() =>
			(container.querySelector('[data-reorder-row="112"] button') as HTMLButtonElement).click(),
		);
		expect(picked).toEqual([[1, 112]]);
		root.unmount();
		container.remove();
	});

	it('recovers when a nested survivor throws during simultaneous parent and child reorders', () => {
		const groups = makeGroups();
		const onPick = () => {};
		const r = mount(NestedKeyedReorderBoundary, { groups, onPick });
		let shouldThrow = true;
		const reordered = reorderGroups(groups).map((group) => ({
			...group,
			rows: group.rows.map((row) =>
				row.id === 112
					? {
							id: row.id,
							get label() {
								if (shouldThrow) throw new Error('nested row failed');
								return 'recovered nested row';
							},
						}
					: row,
			),
		}));

		r.update(NestedKeyedReorderBoundary, { groups: reordered, onPick });
		expect(r.findAll('.nested-reorder-row')).toHaveLength(0);
		expect(r.find('#nested-reorder-retry').textContent).toBe('nested row failed');

		shouldThrow = false;
		r.click('#nested-reorder-retry');
		expectGroups(r, reordered);
		expect(r.find('[data-reorder-row="112"]').textContent).toBe('recovered nested row');
		const resized = reorderGroups(reordered.slice(0, 7), 'after retry');
		r.update(NestedKeyedReorderBoundary, { groups: resized, onPick });
		expectGroups(r, resized);
		r.unmount();
	});

	it('retries a nested survivor suspension and then reorders a differently sized list', async () => {
		const groups = makeGroups();
		const onPick = () => {};
		const r = mount(NestedKeyedReorderBoundary, { groups, onPick });
		let resolve!: (value: string) => void;
		const promise = new Promise<string>((done) => {
			resolve = done;
		});
		const reordered = reorderGroups(groups).map((group) => ({
			...group,
			rows: group.rows.map((row) =>
				row.id === 112
					? {
							id: row.id,
							get label() {
								return use(promise);
							},
						}
					: row,
			),
		}));

		r.update(NestedKeyedReorderBoundary, { groups: reordered, onPick });
		expect(r.find('#nested-reorder-pending').textContent).toBe('loading');

		await act(() => resolve('row 1:12'));
		const resolved = reordered.map((group) => ({
			...group,
			rows: group.rows.map((row) => ({
				id: row.id,
				label: row.id === 112 ? 'row 1:12' : row.label,
			})),
		}));
		expectGroups(r, resolved);
		const resized = reorderGroups(resolved.slice(0, 7), 'after resolution');
		r.update(NestedKeyedReorderBoundary, { groups: resized, onPick });
		expectGroups(r, resized);
		r.unmount();
	});

	it('preserves committed nested rows through a suspended transition and a later urgent reorder', async () => {
		const groups = makeGroups();
		const nextGroups = groups.toReversed().map((group) => ({
			...group,
			rows: group.rows.toReversed().map((row) => ({ ...row })),
		}));
		const picked: Array<[number, number]> = [];
		const onPick = (groupId: number, rowId: number) => picked.push([groupId, rowId]);
		const initialPromise = Promise.resolve('initial');
		let resolveNext!: (value: string) => void;
		const nextPromise = new Promise<string>((resolve) => {
			resolveNext = resolve;
		});
		await Promise.resolve();
		const r = mount(NestedKeyedReorderTransition, {
			initialGroups: groups,
			nextGroups,
			initialPromise,
			nextPromise,
			onPick,
		});
		await act(() => {});
		const originalGroups = r.findAll('.nested-reorder-group');
		const originalRows = new Map(
			r
				.findAll('.nested-reorder-row')
				.map((row) => [Number(row.getAttribute('data-reorder-row')), row]),
		);
		expect(r.find('#nested-reorder-transition-value').textContent).toBe('initial');

		r.click('#nested-reorder-transition-start');
		expect(r.findAll('.nested-reorder-group')).toEqual(originalGroups);
		expect(r.find('#nested-reorder-transition-value').textContent).toBe('initial');
		expect(r.findAll('#nested-reorder-transition-pending')).toHaveLength(0);

		await act(() => resolveNext('resolved'));
		expect(r.find('#nested-reorder-transition-value').textContent).toBe('resolved');
		r.click('#nested-reorder-transition-urgent');
		expectGroups(r, nextGroups);
		for (const group of nextGroups) {
			for (const row of group.rows) {
				expect(r.find(`[data-reorder-row="${row.id}"]`)).toBe(originalRows.get(row.id));
			}
		}
		r.click('[data-reorder-row="112"] button');
		expect(picked).toEqual([[1, 112]]);
		r.unmount();
	});
});

it('reads a mapped prop before the following key during mount and hydration', () => {
	function props() {
		let marker = '-';
		return {
			rows: ['a', 'b'].map((id) => ({
				get id() {
					marker = id;
					return id;
				},
				read: () => marker,
			})),
		};
	}
	const markers = (host: Element) =>
		Array.from(host.querySelectorAll('li'), (row) => row.getAttribute('data-marker'));
	const expected = ['-', 'a'];
	const view = mount(MappedPropBeforeKey, props());
	try {
		expect(markers(view.container)).toEqual(expected);
	} finally {
		view.unmount();
	}

	const server = loadServerFixture<{ MappedPropBeforeKey: typeof MappedPropBeforeKey }>(
		'packages/octane/tests/_fixtures/for.tsrx',
	);
	const host = document.body.appendChild(document.createElement('div'));
	try {
		host.innerHTML = ServerRuntime.renderToString(server.MappedPropBeforeKey, props()).html;
		expect(markers(host)).toEqual(expected);
		const rows = Array.from(host.querySelectorAll('li'));
		const errors: unknown[] = [];
		const root = hydrateRoot(host, MappedPropBeforeKey, props(), {
			onRecoverableError: (error) => errors.push(error),
		});
		try {
			flushSync(() => {});
			expect(markers(host)).toEqual(expected);
			Array.from(host.querySelectorAll('li')).forEach((row, i) => expect(row).toBe(rows[i]));
			expect(errors).toEqual([]);
		} finally {
			root.unmount();
		}
	} finally {
		host.remove();
	}
});

it.each([
	['a trailing spread key', 'key={row.id} {...row.props}'],
	['a spread-only key', '{...row.props}'],
	['the last explicit key', 'key={row.id} key={row.props.key}'],
])('uses %s for mapped row identity', (_, attributes) => {
	const source = `export function List({ rows }) @{
		<ul>{rows.map(row => <li ${attributes} />)}</ul>
	}`;
	const { List } = loadCompiledFixtureSource(source, { id: 'mapped-keys.tsrx', mode: 'client' });
	const props = (revision: number) => ({
		rows: ['a', 'b'].map((id) => ({ id, props: { key: id + revision } })),
	});
	const view = mount(List, props(0));
	try {
		const first = view.findAll('li');
		view.update(List, props(1));
		const second = view.findAll('li');
		expect(second).toHaveLength(2);
		second.forEach((row, i) => expect(row).not.toBe(first[i]));
	} finally {
		view.unmount();
	}
});

it('reads a mutable mapped component tag before evaluating its key', () => {
	const source = `
		function Early() @{ <li>early</li> }
		function Late() @{ <li>late</li> }
		let Selected = Early;
		function select(row) {
			Selected = Late;
			return row.id;
		}
		export function List({ rows }) @{
			<ul>{rows.map(row => <Selected key={select(row)} />)}</ul>
		}
	`;
	const id = 'mapped-tag.tsrx';
	const props = { rows: [{ id: 'a' }, { id: 'b' }] };
	const { List: ClientList } = loadCompiledFixtureSource(source, { id, mode: 'client' });
	const { List: ServerList } = loadCompiledFixtureSource(source, { id, mode: 'server' });
	const view = mount(ClientList, props);
	try {
		expect(labels(view)).toEqual(['early', 'late']);
	} finally {
		view.unmount();
	}
	expect(ServerRuntime.renderToStaticMarkup(ServerList, props).html).toBe(
		'<ul><li>early</li><li>late</li></ul>',
	);
});

it('reads a local mapped tag that shadows an import before a key getter', () => {
	const source = `
		import { Row } from './rows';
		function Early() { return <li>early</li>; }
		function Late() { return <li>late</li>; }
		export function List({ ids }) {
			let Row = Early;
			const rows = ids.map((id) => ({
				get id() {
					Row = Late;
					return id;
				},
			}));
			return <ul>{rows.map((row) => <Row key={row.id} />)}</ul>;
		}
	`;
	const id = 'mapped-shadowed-import-tag.tsx';
	const runtimeModules = { './rows': { Row: null } };
	const props = { ids: ['a', 'b'] };
	const { List: ClientList } = loadCompiledFixtureSource(source, {
		id,
		mode: 'client',
		runtimeModules,
	});
	const { List: ServerList } = loadCompiledFixtureSource(source, {
		id,
		mode: 'server',
		runtimeModules,
	});
	const view = mount(ClientList, props);
	try {
		expect(labels(view)).toEqual(['early', 'late']);
	} finally {
		view.unmount();
	}
	expect(ServerRuntime.renderToStaticMarkup(ServerList, props).html).toBe(
		'<ul><li>early</li><li>late</li></ul>',
	);
});

it.each([
	['a named import', `import { Row } from './rows';`],
	['an aliased import', `import { Item as Row } from './rows';`],
	['a default import', `import Row from './rows';`],
])('keeps keyed rows of %s across reorders', (_, importRow) => {
	const rowsId = 'mapped-imported-rows.tsx';
	const rowsSource = `
		import { useState } from 'octane';
		export function Row({ label }) {
			const [count, setCount] = useState(0);
			return <li onClick={() => setCount(count + 1)}>{label + ':' + count}</li>;
		}
	`;
	const listSource = `
		${importRow}
		export function List({ rows }) {
			return <ul>{rows.map((row) => <Row key={row.id} label={row.label} />)}</ul>;
		}
	`;
	const load = (mode: 'client' | 'server') => {
		const { Row } = loadCompiledFixtureSource(rowsSource, { id: rowsId, mode });
		const { List } = loadCompiledFixtureSource(listSource, {
			id: 'mapped-imported-list.tsx',
			mode,
			runtimeModules: { './rows': { Row, Item: Row, default: Row } },
		});
		return List;
	};
	const rows = [
		{ id: 'a', label: 'A' },
		{ id: 'b', label: 'B' },
	];
	const ClientList = load('client');
	const view = mount(ClientList, { rows });
	try {
		const [a, b] = view.findAll('li');
		view.click('li');
		expect(labels(view)).toEqual(['A:1', 'B:0']);
		view.update(ClientList, { rows: rows.toReversed() });
		expect(view.findAll('li')).toEqual([b, a]);
		expect(labels(view)).toEqual(['B:0', 'A:1']);
	} finally {
		view.unmount();
	}
	expect(ServerRuntime.renderToStaticMarkup(load('server'), { rows }).html).toBe(
		'<ul><li>A:0</li><li>B:0</li></ul>',
	);
});

it('uses the index after an earlier mapped prop assigns to it', () => {
	const source = `export function List({ rows }) @{
		<ul>{rows.map((row, index) => <li data-id={(index += row.shift, row.id)} key={index} />)}</ul>
	}`;
	const { List } = loadCompiledFixtureSource(source, {
		id: 'mapped-assigned-index.tsrx',
		mode: 'client',
	});
	const props = (shift: number) => ({
		rows: [
			{ id: 'a', shift },
			{ id: 'b', shift },
		],
	});
	const view = mount(List, props(0));
	try {
		const before = view.findAll('li');
		view.update(List, props(1));
		const after = view.findAll('li');
		expect(after.map((row) => row.getAttribute('data-id'))).toEqual(['a', 'b']);
		expect(after[0]).toBe(before[1]);
	} finally {
		view.unmount();
	}
});

it('leaves a mapped component tag unread when the callback is never invoked', () => {
	let calls = 0;
	const source = `
		import { memo } from 'octane';
		import { observe } from './observe';
		function Row() { return <li />; }
		export function List({ rows }) {
			return <ul>{rows.map((row) => <Ahead key={row.id} />)}</ul>;
		}
		observe(List);
		const Ahead = memo(Row);
	`;
	loadCompiledFixtureSource(source, {
		id: 'mapped-unread-tag.tsx',
		mode: 'client',
		compileOptions: { autoMemo: true },
		runtimeModules: {
			'./observe': {
				observe(List: ComponentBody<{ rows: unknown }>) {
					const custom = { map: () => (calls++, []) };
					for (const rows of [[], custom]) {
						const view = mount(List, { rows });
						try {
							expect(view.find('ul').children).toHaveLength(0);
						} finally {
							view.unmount();
						}
					}
				},
			},
		},
	});
	expect(calls).toBe(1);
});

describe.each([
	['@for', HostBindingList],
	['native map', HostMappedBindingList],
] as const)('host-row bindings — %s', (_kind, Body) => {
	function loggedRow(label: string, log: string[], beforeTitleCoercion = () => {}) {
		const className = ['row', label];
		const title = {
			toString() {
				log.push('coerce-title');
				beforeTitleCoercion();
				return label;
			},
		};
		const data = {
			toString() {
				log.push('coerce-data');
				return label;
			},
		};
		return {
			id: 1,
			get className() {
				log.push('class');
				return className;
			},
			get title() {
				log.push('title');
				return title as unknown as string;
			},
			get data() {
				log.push('data');
				return data as unknown as string;
			},
			get aria() {
				log.push('aria');
				return label;
			},
			get hidden() {
				log.push('hidden');
				return label === 'second';
			},
			get only() {
				log.push('only');
				return label;
			},
			get mixed() {
				log.push('mixed');
				return label;
			},
		};
	}
	// A mount writes its fresh row as it reads each binding. As in React, an
	// update's render evaluates every binding and its commit coerces the written
	// values afterwards, in binding order.
	const readAndCoerceMount = [
		'class',
		'title',
		'coerce-title',
		'data',
		'coerce-data',
		'aria',
		'hidden',
		'only',
		'mixed',
	];
	const readAndCoerce = [
		'class',
		'title',
		'data',
		'aria',
		'hidden',
		'only',
		'mixed',
		'coerce-title',
		'coerce-data',
	];

	it('evaluates bindings once in order and skips coercing unchanged scalar values', () => {
		const log: string[] = [];
		const r = mount(Body, { items: [loggedRow('first', log)], version: 0, context: 'inside' });
		try {
			const host = r.find('li');
			expect(log.splice(0)).toEqual(readAndCoerceMount);
			const second = loggedRow('second', log);
			r.update(Body, { items: [second], version: 1, context: 'inside' });
			expect(log.splice(0)).toEqual(readAndCoerce);
			expect(r.find('li')).toBe(host);
			expect(host.className).toBe('row second');
			expect(host.getAttribute('title')).toBe('second');
			expect(host.getAttribute('data-value')).toBe('second');
			expect(host.getAttribute('aria-label')).toBe('second');
			expect(host.hasAttribute('hidden')).toBe(true);
			expect(r.find('[data-kind="only"]').textContent).toBe('second');
			expect(r.find('[data-kind="mixed"]').textContent).toBe('beforesecondafter');
			r.update(Body, { items: [second], version: 2, context: 'inside' });
			expect(log).toEqual(['class', 'title', 'data', 'aria', 'hidden', 'only', 'mixed']);
		} finally {
			r.unmount();
		}
	});

	it('reports a commit-time coercion error like React and stops that bag’s writes', () => {
		const container = document.createElement('div');
		document.body.appendChild(container);
		const errors: string[] = [];
		const root = createRoot(container, {
			onUncaughtError: (error) => errors.push((error as Error).message),
		});
		const log: string[] = [];
		try {
			flushSync(() =>
				root.render(Body, { items: [loggedRow('first', log)], version: 0, context: 'inside' }),
			);
			log.length = 0;
			const second = loggedRow('second', log, () => {
				throw new Error('title coercion failed');
			});
			flushSync(() => root.render(Body, { items: [second], version: 1, context: 'inside' }));
			// Render read every binding; the commit stopped at the failed write, and
			// with no boundary the root unmounts and reports it (React's commit phase).
			expect(log).toEqual([
				'class',
				'title',
				'data',
				'aria',
				'hidden',
				'only',
				'mixed',
				'coerce-title',
			]);
			expect(errors).toEqual(['title coercion failed']);
			expect(container.querySelector('li')).toBe(null);
		} finally {
			root.unmount();
			container.remove();
		}
	});

	it('preserves only-child and mixed-child ownership across primitive and complex updates', () => {
		const row = { id: 1, className: 'row', title: '', data: '', aria: '', hidden: false };
		const r = mount(Body, {
			items: [{ ...row, only: 'first', mixed: 'first' }],
			version: 0,
			context: 'initial',
		});
		try {
			const host = r.find('li');
			const only = r.find('[data-kind="only"]');
			const mixed = r.find('[data-kind="mixed"]');
			const onlyText = only.firstChild;
			const mixedText = Array.from(mixed.childNodes).find(
				(node) => node.nodeType === Node.TEXT_NODE && node.textContent === 'first',
			);
			let version = 0;
			const update = (content: OctaneNode, text: string, context = 'inside') => {
				r.update(Body, {
					items: [{ ...row, only: content, mixed: content }],
					version: ++version,
					context,
				});
				expect(r.find('li')).toBe(host);
				expect(r.find('[data-kind="only"]')).toBe(only);
				expect(r.find('[data-kind="mixed"]')).toBe(mixed);
				expect(only.textContent).toBe(text);
				expect(mixed.textContent).toBe(`before${text}after`);
			};
			update('second', 'second');
			expect(only.firstChild).toBe(onlyText);
			expect(Array.from(mixed.childNodes)).toContain(mixedText);
			for (const value of [0, -0, false, true, null, undefined, '', NaN]) {
				update(value, typeof value === 'number' ? String(value) : '');
			}
			const clicks: string[] = [];
			let label = 'function first';
			const render = () => createElement('button', { onClick: () => clicks.push(label) }, label);
			update(render, label);
			const buttons = r.findAll('button');
			label = 'function second';
			update(render, label);
			expect(r.findAll('button')).toEqual(buttons);
			r.click('[data-kind="only"] button');
			expect(clicks).toEqual(['function second']);
			function CurrentContext() {
				return createElement('b', null, use(FastRowContext));
			}
			const descriptor = createElement(CurrentContext, {});
			update(descriptor, 'context first', 'context first');
			expect(buttons.every((button) => !button.isConnected)).toBe(true);
			const consumers = r.findAll('b');
			update(descriptor, 'context second', 'context second');
			expect(r.findAll('b')).toEqual(consumers);
			update([createElement('u', null, 'array'), ' tail'], 'array tail');
			expect(consumers.every((consumer) => !consumer.isConnected)).toBe(true);
			update('final', 'final');
			expect(r.findAll('button, b, u')).toHaveLength(0);
		} finally {
			r.unmount();
		}
	});
});

describe('keyed component rows that an update inserts', () => {
	it.each([7, 8])('opens a conditional sibling after replacing a row with %i bindings', (count) => {
		const fields = Array.from({ length: count }, () => '<span title={id}></span>').join('');
		const { App } = loadCompiledFixtureSource(
			`
import { use, useState } from 'octane';
function Row({ id }) @{
	const [expanded, setExpanded] = useState(false);
	<>
		<div><button onClick={() => setExpanded(true)}>Expand</button>${fields}</div>
		@if (expanded) { <p>expanded</p>; }
	</>;
}
function Gate({ gate }) @{
	use(gate);
	<i>ready</i>;
}
export function App({ items, gate }) @{
	<section>
		@for (const id of items; key id) { <Row id={id} />; }
		@if (gate) { <Gate gate={gate} />; }
	</section>;
}`,
			{
				id: '/keyed-conditional-row.tsrx',
				mode: 'client',
				compileOptions: {
					dev: process.env['OCTANE_TEST_COMPILE_MODE'] !== 'prod',
					hmr: false,
					strong: true,
				},
			},
		);
		const view = mount(App, { items: ['first'] });
		try {
			view.update(App, { items: ['second'] });
			view.click('button');
			const expanded = view.find('p');
			expect(expanded.textContent).toBe('expanded');
			expect(view.findAll('span').map((span) => span.getAttribute('title'))).toEqual(
				Array(count).fill('second'),
			);
			view.update(App, { items: ['abandoned'], gate: new Promise(() => {}) });
			expect(view.find('p')).toBe(expanded);
			view.update(App, { items: ['left', 'second', 'right'] });
			view.click('section > div:first-of-type button');
			view.click('section > div:last-of-type button');
			const paragraphs = view.findAll('p');
			expect(paragraphs.map((paragraph) => paragraph.textContent)).toEqual([
				'expanded',
				'expanded',
				'expanded',
			]);
			expect(paragraphs[1]).toBe(expanded);
		} finally {
			view.unmount();
		}
	});

	it.each([
		['a hookless', InsertedRowList, ''],
		['a hookful', InsertedHookRowList, ':0'],
	] as const)(
		'lands %s component row anywhere, then updates, moves and removes it',
		(_shape, List, suffix) => {
			const r = mount(List, { rows: ['b', 'd'] });
			try {
				const text = () => r.findAll('li').map((li) => li.textContent);
				const [b, d] = r.findAll('li');
				r.update(List, { rows: ['a', 'b', 'c', 'd', 'e'] });
				expect(text()).toEqual(['a', 'b', 'c', 'd', 'e'].map((row) => row + suffix));
				const rows = r.findAll('li');
				expect(rows[1]).toBe(b);
				expect(rows[3]).toBe(d);
				r.update(List, { rows: ['e', 'c', 'x', 'a'] });
				expect(text()).toEqual(['e', 'c', 'x', 'a'].map((row) => row + suffix));
				const moved = r.findAll('li');
				expect([moved[0], moved[1], moved[3]]).toEqual([rows[4], rows[2], rows[0]]);
				r.update(List, { rows: [] });
				expect(r.findAll('li')).toHaveLength(0);
			} finally {
				r.unmount();
			}
		},
	);
});
