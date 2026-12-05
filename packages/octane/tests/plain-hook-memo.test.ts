import { describe, expect, it } from 'vitest';
import { flushSync } from 'octane';
import { slotHooks } from '../src/compiler/slot-hooks.js';
import { act, flushEffects, mount } from './_helpers';
import { loadCompiledFixtureSource, loadPlainHookFixtureSource } from './_server-fixture';

describe('memo hooks in plain modules', () => {
	for (const inlineHookMemo of [false, true]) {
		const load = (source: string, manualSlots = false) =>
			loadPlainHookFixtureSource(source, {
				id: 'plain-hook-memo.ts',
				inlineHookMemo,
				manualSlots,
			});

		it(`keeps repeated custom-hook calls independent and their getters live (inline=${inlineHookMemo})`, () => {
			const { App } = load(`
				import { createElement, useCallback, useMemo, useState } from 'octane';
				import { withSlot } from 'octane/internal/client';
				const leftSlot = Symbol('left');
				const rightSlot = Symbol('right');
				interface Counter { value: number; }
				function useCounter(start: number, report: (value: number) => void) {
					const [value, setValue, getValue] = useState(start);
					const result = useMemo(() => ({ value } as Counter), [value]);
					const callback = useCallback(() => report(value), [report, value]);
					const label = useMemo(() => value.toFixed(1));
					return { result, callback, label, increment: () => setValue(getValue() + 1) };
				}
				export function App(props) {
					const left = withSlot(leftSlot, useCounter, 1, props.report);
					const right = withSlot(rightSlot, useCounter, 10, props.report);
					props.observe(left, right);
					return createElement('div', null,
						createElement('button', { id: 'left', onClick: left.increment }, left.label),
						createElement('button', { id: 'right', onClick: right.increment }, right.label));
				}
			`);
			const observations: any[][] = [];
			const reported: number[] = [];
			const props = {
				observe: (...values: any[]) => observations.push(values),
				report: (value: number) => reported.push(value),
			};
			const root = mount(App, props);
			const [firstLeft, firstRight] = observations.at(-1)!;
			expect(root.find('#left').textContent).toBe('1.0');
			expect(root.find('#right').textContent).toBe('10.0');
			root.update(App, props);
			expect(observations.at(-1)![0].result).toBe(firstLeft.result);
			expect(observations.at(-1)![1].callback).toBe(firstRight.callback);
			root.click('#left');
			expect(root.find('#left').textContent).toBe('2.0');
			expect(root.find('#right').textContent).toBe('10.0');
			firstLeft.callback();
			observations.at(-1)![0].callback();
			expect(reported).toEqual([1, 2]);
			root.click('#right');
			expect(root.find('#right').textContent).toBe('11.0');
			root.unmount();
		});

		it(`keeps memo values and stable getters through queued updates and an awaiting Action (inline=${inlineHookMemo})`, async () => {
			const { App } = load(`
				import { createElement, useMemo, useReducer, useState, useTransition } from 'octane';
				export function App(props) {
					const [value, setValue, getValue] = useState(undefined);
					const [total, dispatch, getTotal] = useReducer(
						(previous, action) => action === 'clear' ? undefined : (previous ?? 0) + action,
						undefined,
					);
					const memo = useMemo(() => ({ value, total }), [value, total]);
					const [pending, start] = useTransition();
					props.observe({ memo, setValue, getValue, dispatch, getTotal, start });
					return createElement('p', null, [String(value), String(total), String(pending)].join('|'));
				}
			`);
			let controls!: {
				memo: { value: number | undefined; total: number | undefined };
				setValue: (value: undefined | ((previous: number | undefined) => number)) => void;
				getValue: () => number | undefined;
				dispatch: (action: number | 'clear') => void;
				getTotal: () => number | undefined;
				start: (action: () => Promise<void>) => void;
			};
			let finish!: () => void;
			const waiting = new Promise<void>((resolve) => {
				finish = resolve;
			});
			const props = {
				observe: (next: typeof controls) => {
					controls = next;
				},
			};
			const root = mount(App, props);
			try {
				const first = controls;
				expect(root.find('p').textContent).toBe('undefined|undefined|false');
				flushSync(() => {
					controls.setValue((previous) => (previous ?? 0) + 1);
					controls.setValue((previous) => (previous ?? 0) + 2);
					controls.dispatch(4);
					controls.dispatch(5);
					expect(first.getValue()).toBe(3);
					expect(first.getTotal()).toBe(9);
				});
				expect(root.find('p').textContent).toBe('3|9|false');
				expect(controls.getValue).toBe(first.getValue);
				expect(controls.getTotal).toBe(first.getTotal);
				expect(controls.memo).toEqual({ value: 3, total: 9 });
				expect(controls.memo).not.toBe(first.memo);
				const committed = controls.memo;
				root.update(App, props);
				expect(controls.memo).toBe(committed);
				await act(() =>
					controls.start(async () => {
						controls.setValue(undefined);
						controls.dispatch('clear');
						await waiting;
					}),
				);
				expect(root.find('p').textContent).toBe('3|9|true');
				expect(first.getValue()).toBeUndefined();
				expect(first.getTotal()).toBeUndefined();
				expect(controls.memo).toBe(committed);
				await act(async () => {
					finish();
					await waiting;
				});
				expect(root.find('p').textContent).toBe('undefined|undefined|false');
				expect(controls.getValue).toBe(first.getValue);
				expect(controls.getTotal).toBe(first.getTotal);
				expect(controls.memo).toEqual({ value: undefined, total: undefined });
				flushSync(() => {
					controls.setValue((previous) => (previous ?? 0) + 1);
					controls.dispatch(2);
				});
				expect(root.find('p').textContent).toBe('1|2|false');
				expect(first.getValue()).toBe(1);
				expect(first.getTotal()).toBe(2);
			} finally {
				finish();
				await act(() => {});
				root.unmount();
			}
		});

		it(`preserves short-circuit and nested argument evaluation order (inline=${inlineHookMemo})`, () => {
			const { App } = load(`
				import { createElement, useMemo } from 'octane';
				export function App(props) {
					const mark = (name: string) => { props.log(name); return name; };
					const value = props.enabled && [
						mark('before'),
						useMemo(() => mark('outer'), [
							useMemo(() => mark('inner'), []),
							mark('dependency'),
						]),
						mark('after'),
					].join(':');
					return createElement('p', null, String(value));
				}
			`);
			const log: string[] = [];
			const props = { enabled: false, log: (value: string) => log.push(value) };
			const root = mount(App, props);
			expect(log).toEqual([]);
			expect(root.html()).toBe('<p>false</p>');
			root.update(App, { ...props, enabled: true });
			expect(log.splice(0)).toEqual(['before', 'inner', 'dependency', 'outer', 'after']);
			expect(root.html()).toBe('<p>before:outer:after</p>');
			root.update(App, { ...props, enabled: true });
			expect(log).toEqual(['before', 'dependency', 'after']);
			root.unmount();
		});

		it(`keeps block returns, finally, and multi-declarator order (inline=${inlineHookMemo})`, () => {
			const { App } = load(`
				import { createElement, useMemo } from 'octane';
				export function App(props) {
					const first = props.log('first'), value = useMemo(() => {
						try {
							props.log('compute');
							if (props.value < 0) return 'negative';
							return 'value:' + props.value;
						} finally { props.log('finally'); }
					}, [props.value, props.log('dependency')]), last = props.log('last');
					return createElement('p', null, value);
				}
			`);
			const log: string[] = [];
			const record = (value: string) => {
				log.push(value);
				return value;
			};
			const root = mount(App, { value: 1, log: record });
			expect(log.splice(0)).toEqual(['first', 'dependency', 'compute', 'finally', 'last']);
			expect(root.html()).toBe('<p>value:1</p>');
			root.update(App, { value: 1, log: record });
			expect(log.splice(0)).toEqual(['first', 'dependency', 'last']);
			root.update(App, { value: -1, log: record });
			expect(log).toEqual(['first', 'dependency', 'compute', 'finally', 'last']);
			expect(root.html()).toBe('<p>negative</p>');
			root.unmount();
		});

		it(`keeps the authored declaration in its temporal dead zone (inline=${inlineHookMemo})`, () => {
			const { App } = load(`
				import { createElement, useMemo } from 'octane';
				export function App() {
					const value = useMemo(() => { const read = true; if (read) return value; }, []);
					return createElement('p', null, String(value));
				}
			`);
			expect(() => mount(App)).toThrow(ReferenceError);
		});

		it(`discards returns canceled by finally control flow (inline=${inlineHookMemo})`, () => {
			const { App } = load(`
				import { createElement, useMemo } from 'octane';
				export function App() {
					const broken = useMemo(() => {
						done: { try { return 'canceled'; } finally { break done; } }
					}, []);
					const continued = useMemo(() => {
						for (let index = 0; index < 1; index++) {
							try { return 'canceled'; } finally { continue; }
						}
					}, []);
					const replaced = useMemo(() => {
						try { return 'canceled'; } finally { return 'replacement'; }
					}, []);
					return createElement('p', null, [String(broken), String(continued), replaced].join(':'));
				}
			`);
			const root = mount(App);
			expect(root.html()).toBe('<p>undefined:undefined:replacement</p>');
			root.update(App);
			expect(root.html()).toBe('<p>undefined:undefined:replacement</p>');
			root.unmount();
		});

		it(`preserves ordinary factory scope and anonymous result names (inline=${inlineHookMemo})`, () => {
			const { App } = load(`
				import { createElement, useCallback, useMemo } from 'octane';
				export function App({ value }) {
					const scope = useMemo(function named() {
						return [this === null, arguments[0] === value, typeof named].join(':');
					}, [value]);
					const callback = useCallback(() => 1, null);
					const expression = useMemo(() => () => 2, []);
					const block = useMemo(() => { const captured = 3; return () => captured; }, []);
					const klass = useMemo(() => { const captured = 4; return class { get() { return captured; } }; }, []);
					return createElement('p', null, [scope, callback.name, expression.name, block.name, klass.name].join('|'));
				}
			`);
			const root = mount(App, { value: 42 });
			expect(root.html()).toBe('<p>true:true:function||||</p>');
			root.update(App, { value: 43 });
			expect(root.html()).toBe('<p>true:true:function||||</p>');
			root.unmount();
		});

		it(`does not invent names for anonymous dependency values (inline=${inlineHookMemo})`, () => {
			const { App } = load(`
				import { createElement, useMemo } from 'octane';
				export function App() {
					let expressionName = 'unset', blockName = 'unset';
					const expression = useMemo(() => 1, [class { static observed = (expressionName = this.name); }]);
					const block = useMemo(() => { const value = 2; return value; }, [class { static observed = (blockName = this.name); }]);
					return createElement('p', null, [expressionName, blockName, expression + block].join('|'));
				}
			`);
			const root = mount(App);
			expect(root.html()).toBe('<p>||3</p>');
			root.unmount();
		});

		it(`keeps generated bindings invisible to descendant direct eval (inline=${inlineHookMemo})`, () => {
			const { App } = load(`
				import { createElement, useMemo } from 'octane';
				export function App({ value }) {
					const read = () => eval('typeof __hks');
					const memo = useMemo(() => value, [value]);
					return createElement('p', null, read() + ':' + memo);
				}
			`);
			const root = mount(App, { value: 1 });
			expect(root.html()).toBe('<p>undefined:1</p>');
			root.update(App, { value: 2 });
			expect(root.html()).toBe('<p>undefined:2</p>');
			root.unmount();
		});

		it(`keeps new runtime imports invisible to sibling direct eval (inline=${inlineHookMemo})`, () => {
			const { App } = load(`
				import { createElement, useMemo } from 'octane';
				function read() { return eval('typeof _$memoSlot'); }
				export function App({ value }) {
					const memo = useMemo(() => value, [value]);
					return createElement('p', null, read() + ':' + memo);
				}
			`);
			const root = mount(App, { value: 1 });
			expect(root.html()).toBe('<p>undefined:1</p>');
			root.update(App, { value: 2 });
			expect(root.html()).toBe('<p>undefined:2</p>');
			root.unmount();
		});

		it(`respects namespace import shadowing (inline=${inlineHookMemo})`, () => {
			const { App } = load(`
				import * as Octane from 'octane';
				function local(Octane, value) {
					return Octane.useMemo(() => value, [value]);
				}
				export function App(props) {
					const localValue = local({ useMemo(compute) { return 'local:' + compute(); } }, props.value);
					const realValue = Octane.useMemo(() => props.value * 2, [props.value]);
					return Octane.createElement('p', null, localValue + ':' + realValue);
				}
			`);
			const root = mount(App, { value: 2 });
			expect(root.html()).toBe('<p>local:2:4</p>');
			root.update(App, { value: 3 });
			expect(root.html()).toBe('<p>local:3:6</p>');
			root.unmount();
		});

		it(`retains manual slots and the omitted-dependency runtime behavior (inline=${inlineHookMemo})`, () => {
			const { App } = load(
				`
				import { createElement, useCallback, useMemo } from 'octane';
				import { withSlot } from 'octane/internal/client';
				const leftSlot = Symbol('left');
				const rightSlot = Symbol('right');
				const valueSlot = Symbol('value');
				const callbackSlot = Symbol('callback');
				function makeFactory(value) { return () => ({ value }); }
				function useValue(value) {
					const stable = useMemo(() => ({ value }), [value], valueSlot);
					const always = useMemo(makeFactory(value));
					return { stable, always, callback: useCallback(() => value, [value], callbackSlot) };
				}
				export function App(props) {
					const left = withSlot(leftSlot, useValue, props.left);
					const right = withSlot(rightSlot, useValue, props.right);
					props.observe(left, right);
					return createElement('p', null, left.callback() + ':' + right.callback());
				}
			`,
				true,
			);
			const observations: any[][] = [];
			const props = {
				left: 1,
				right: 10,
				observe: (...values: any[]) => observations.push(values),
			};
			const root = mount(App, props);
			const [left, right] = observations.at(-1)!;
			expect(root.html()).toBe('<p>1:10</p>');
			root.update(App, props);
			expect(observations.at(-1)![0].stable).toBe(left.stable);
			expect(observations.at(-1)![1].callback).toBe(right.callback);
			expect(observations.at(-1)![0].always).not.toBe(left.always);
			root.update(App, { ...props, left: 2 });
			expect(root.html()).toBe('<p>2:10</p>');
			expect(left.callback()).toBe(1);
			expect(observations.at(-1)![1].stable).toBe(right.stable);
			root.unmount();
		});

		it(`compares a dependency the factory reassigns by the value it had first (inline=${inlineHookMemo})`, () => {
			const { App } = load(`
				import { createElement, useMemo } from 'octane';
				export function App(props) {
					let count = props.count;
					const bump = () => { count += 1; };
					const value = useMemo(() => { props.record(count); bump(); return count; }, [count]);
					return createElement('p', null, String(value));
				}
			`);
			const computed: number[] = [];
			const props = { count: 1, record: (value: number) => computed.push(value) };
			const root = mount(App, props);
			root.update(App, props);
			expect(root.html()).toBe('<p>2</p>');
			expect(computed).toEqual([1]);
			root.update(App, { ...props, count: 2 });
			expect(root.html()).toBe('<p>3</p>');
			expect(computed).toEqual([1, 2]);
			root.unmount();
		});

		it(`names the memo hook a manual module calls without a slot (inline=${inlineHookMemo})`, () => {
			const { App } = load(
				`
				import { createElement, useCallback, useMemo } from 'octane';
				export function App(props) {
					const value = props.callback
						? useCallback(() => props.value, [props.value])()
						: useMemo(() => props.value, [props.value]);
					return createElement('p', null, String(value));
				}
			`,
				true,
			);
			expect(() => mount(App, { value: 1, callback: false })).toThrow(
				/useMemo was called without a hook slot/,
			);
			expect(() => mount(App, { value: 1, callback: true })).toThrow(
				/useCallback was called without a hook slot/,
			);
		});

		it(`retains a previous manual memo when a replacement throws (inline=${inlineHookMemo})`, () => {
			const { App } = load(
				`
				import { createElement, useMemo } from 'octane';
				import { withSlot } from 'octane/internal/client';
				const caller = Symbol('caller');
				const valueSlot = Symbol('value');
				function useValue(value) {
					try {
						return useMemo(() => { if (value === 2) throw new Error('retry'); return value; }, [value], valueSlot);
					} catch {
						return useMemo(() => 'lost previous value', [1], valueSlot);
					}
				}
				export function App(props) {
					return createElement('p', null, withSlot(caller, useValue, props.value));
				}
			`,
				true,
			);
			const root = mount(App, { value: 1 });
			root.update(App, { value: 2 });
			expect(root.html()).toBe('<p>1</p>');
			root.update(App, { value: 3 });
			expect(root.html()).toBe('<p>3</p>');
			root.unmount();
		});

		it(`caches every return value with Object.is dependency semantics (inline=${inlineHookMemo})`, () => {
			const { App, missValue } = load(
				`
				import { createElement, useMemo } from 'octane';
				import { puMiss, withSlot } from 'octane/internal/client';
				const caller = Symbol('caller');
				const valueSlot = Symbol('value');
				function useValue(dep, value, record) {
					return useMemo(() => { record(value); return value; }, [dep], valueSlot);
				}
				export function missValue() { return puMiss; }
				export function App(props) {
					const value = withSlot(caller, useValue, props.dep, props.value, props.record);
					props.observe(value);
					return createElement('p', null, value === puMiss ? 'miss' : String(value));
				}
			`,
				true,
			);
			const computed: unknown[] = [];
			const observed: unknown[] = [];
			const props = {
				record: (value: unknown) => computed.push(value),
				observe: (value: unknown) => observed.push(value),
			};
			const miss = missValue();
			const root = mount(App, { ...props, dep: NaN, value: undefined });
			root.update(App, { ...props, dep: NaN, value: null });
			expect(root.html()).toBe('<p>undefined</p>');
			root.update(App, { ...props, dep: 0, value: null });
			expect(root.html()).toBe('<p>null</p>');
			root.update(App, { ...props, dep: -0, value: miss });
			root.update(App, { ...props, dep: -0, value: 'changed' });
			expect(root.html()).toBe('<p>miss</p>');
			expect(observed.at(-1)).toBe(miss);
			expect(computed).toEqual([undefined, null, miss]);
			root.unmount();
		});

		it(`lowers memos in a module whose template literals, switch, and catch print through a parent (inline=${inlineHookMemo})`, () => {
			const source = `
				import * as Octane from 'octane';
				import { createElement, useMemo, useState } from 'octane';
				function format(kind: string, count: number): string {
					switch (kind) {
						case 'raw':
							return String.raw\`\\n\${count}\`;
						default:
							try {
								return \`\${kind}:\\t\${\`[\${count}]\`}\`;
							} catch {
								return 'unreachable';
							}
					}
				}
				export function App(props) {
					const [count, setCount] = useState(1);
					const label = useMemo(() => ({ text: format(props.kind, count) }), [props.kind, count]);
					const increment = Octane.useCallback(() => setCount((value) => value + 1), []);
					props.observe(label, increment);
					return createElement('button', { onClick: increment }, label.text);
				}
			`;
			// Only the inline tier reprints the Program, so only it returns a source map.
			expect(slotHooks(source, 'plain-hook-memo.ts', { inlineHookMemo })?.map != null).toBe(
				inlineHookMemo,
			);
			const { App } = load(source);
			const observed: Array<[{ text: string }, () => void]> = [];
			const props = { kind: 'plain', observe: (...values: any[]) => observed.push(values as any) };
			const root = mount(App, props);
			const [first, increment] = observed.at(-1)!;
			expect(root.find('button').textContent).toBe('plain:\t[1]');
			root.update(App, props);
			expect(observed.at(-1)![0]).toBe(first);
			root.click('button');
			expect(root.find('button').textContent).toBe('plain:\t[2]');
			expect(observed.at(-1)![0]).not.toBe(first);
			expect(observed.at(-1)![1]).toBe(increment);
			root.update(App, { ...props, kind: 'raw' });
			expect(root.find('button').textContent).toBe('\\n2');
			root.unmount();
		});

		it(`keeps Strong memos and declaration caches stable until their inputs change (inline=${inlineHookMemo})`, () => {
			// Strong rejects createElement, so a component module renders the hook.
			const hook = load(`
				'use strong';
				import { useCallback, useEffect, useMemo } from 'octane';
				export function usePair(a: number, b: number, log: (entry: unknown) => void) {
					const pair = useMemo(() => ({ a, b }), [a, b]);
					const sum = useCallback(() => pair.a + pair.b);
					const report = () => log({ pair, sum });
					useEffect(() => report());
					return sum();
				}
			`);
			const { App } = loadCompiledFixtureSource(
				`import { usePair } from './hook';
				export function App(props) @{ const total = usePair(props.a, props.b, props.log); <p>{total + ':' + props.noise as string}</p> }`,
				{ id: '/src/StrongPair.tsrx', mode: 'client', runtimeModules: { './hook': hook } },
			);
			// The effect reruns only when the cached \`report\` does, which follows
			// the memoized pair and callback rather than every render.
			const reports: Array<{ pair: { a: number; b: number }; sum: () => number }> = [];
			const log = (entry: (typeof reports)[number]) => reports.push(entry);
			const root = mount(App, { a: 1, b: 2, log, noise: 'one' });
			try {
				flushEffects();
				expect(root.html()).toBe('<p>3:one</p>');
				expect(reports).toHaveLength(1);
				const [first] = reports;
				root.update(App, { a: 1, b: 2, log, noise: 'two' });
				flushEffects();
				expect(root.html()).toBe('<p>3:two</p>');
				expect(reports).toEqual([first]);
				root.update(App, { a: 2, b: 2, log, noise: 'two' });
				flushEffects();
				expect(root.html()).toBe('<p>4:two</p>');
				expect(reports).toHaveLength(2);
				expect(reports[1].pair).toEqual({ a: 2, b: 2 });
				expect(reports[1].pair).not.toBe(first.pair);
				expect(reports[1].sum).not.toBe(first.sum);
				expect(first.sum()).toBe(3);
				expect(reports[1].sum()).toBe(4);
				root.update(App, { a: 2, b: 2, log, noise: 'three' });
				flushEffects();
				expect(reports).toHaveLength(2);
			} finally {
				root.unmount();
			}
		});

		it(`keeps hooks in a cached declaration's pattern and caches that remain hook calls (inline=${inlineHookMemo})`, () => {
			// The \`seed\` and \`tag\` caches each own a hook in a pattern default, and
			// each hook needs its own slot. \`options\` has more dependencies than the
			// inline tier takes, so it stays a useMemo call whose factory returns an
			// object-leading initializer.
			const hook = load(`
				'use strong';
				import { useEffect, useMemo, useState } from 'octane';
				type Options = { a: number; b: number; c: number; d: number; e: number };
				export function useOptions(a: number, b: number, c: number, d: number, e: number, log: (entry: unknown) => void) {
					const doubled = useMemo(() => a * 2);
					const [seed = useState(() => ({ first: a }))[0]] = [];
					const [tag = useState(() => ({ label: 'tag' }))[0]] = [];
					const options = { a, b, c, d, e } as Options;
					useEffect(() => log({ doubled, seed, tag, options }));
					return doubled;
				}
			`);
			const { App } = loadCompiledFixtureSource(
				`import { useOptions } from './hook';
				export function App(props) @{ const doubled = useOptions(props.a, 2, 3, 4, props.e, props.log); <p>{doubled + ':' + props.noise as string}</p> }`,
				{ id: '/src/StrongOptions.tsrx', mode: 'client', runtimeModules: { './hook': hook } },
			);
			const reports: Array<{
				doubled: number;
				seed: { first: number };
				tag: { label: string };
				options: object;
			}> = [];
			const log = (entry: (typeof reports)[number]) => reports.push(entry);
			const root = mount(App, { a: 1, e: 5, log, noise: 'one' });
			try {
				flushEffects();
				expect(root.html()).toBe('<p>2:one</p>');
				expect(reports).toEqual([
					{
						doubled: 2,
						seed: { first: 1 },
						tag: { label: 'tag' },
						options: { a: 1, b: 2, c: 3, d: 4, e: 5 },
					},
				]);
				const [first] = reports;
				root.update(App, { a: 1, e: 5, log, noise: 'two' });
				flushEffects();
				expect(root.html()).toBe('<p>2:two</p>');
				expect(reports).toEqual([first]);
				root.update(App, { a: 1, e: 6, log, noise: 'two' });
				flushEffects();
				expect(reports).toHaveLength(2);
				expect(reports[1].options).toEqual({ a: 1, b: 2, c: 3, d: 4, e: 6 });
				expect(reports[1].options).not.toBe(first.options);
				expect(reports[1].seed).toBe(first.seed);
				expect(reports[1].tag).toBe(first.tag);
			} finally {
				root.unmount();
			}
		});

		it(`short-circuits an optional chain that continues through a non-null assertion (inline=${inlineHookMemo})`, () => {
			const { App } = load(`
				import { createElement, useMemo } from 'octane';
				export function App(props) {
					const label = useMemo(() => props.box?.item!.label ?? 'none', [props.box]);
					return createElement('p', null, label);
				}
			`);
			const root = mount(App, { box: undefined });
			expect(root.html()).toBe('<p>none</p>');
			root.update(App, { box: { item: { label: 'boxed' } } });
			expect(root.html()).toBe('<p>boxed</p>');
			root.unmount();
		});
	}
});
