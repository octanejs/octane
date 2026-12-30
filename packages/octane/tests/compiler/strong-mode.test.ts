import { describe, expect, it } from 'vitest';
import { collectDiagnostics, compile } from '../../src/compiler/compile.js';
import { slotHooks } from '../../src/compiler/slot-hooks.js';
import { compileToVolarMappings } from '../../src/compiler/volar.js';

const RENDER_STATE_UPDATE = 'OCTANE_STRONG_RENDER_STATE_UPDATE';
const RENDER_STATE_GETTER_CALL = 'OCTANE_STRONG_RENDER_STATE_GETTER_CALL';
const RENDER_MODULE_STATE_READ = 'OCTANE_STRONG_RENDER_MODULE_STATE_READ';
const RENDER_AMBIENT_READ = 'OCTANE_STRONG_RENDER_AMBIENT_READ';
const EFFECT_STATE_UPDATE = 'OCTANE_STRONG_EFFECT_STATE_UPDATE';
const RENDER_REF_WRITE = 'OCTANE_STRONG_RENDER_REF_WRITE';
const RENDER_REF_READ = 'OCTANE_STRONG_RENDER_REF_READ';
const RENDER_SNAPSHOT_MUTATION = 'OCTANE_STRONG_RENDER_SNAPSHOT_MUTATION';
const RETAINED_ROW_MUTATION = 'OCTANE_STRONG_RETAINED_ROW_MUTATION';
const RENDER_IMPURE_CALL = 'OCTANE_STRONG_RENDER_IMPURE_CALL';
const RENDER_EFFECT_EVENT_CALL = 'OCTANE_STRONG_RENDER_EFFECT_EVENT_CALL';
const EFFECT_EVENT_DEPENDENCY = 'OCTANE_STRONG_EFFECT_EVENT_DEPENDENCY';
const DIRECTIVE_PLACEMENT = 'OCTANE_STRONG_DIRECTIVE_PLACEMENT';
const HOOK_LOCALITY = 'OCTANE_STRONG_HOOK_LOCALITY';
const EVENT_HANDLER_LOCALITY = 'OCTANE_STRONG_EVENT_HANDLER_LOCALITY';
const EFFECT_DATA_FETCH = 'OCTANE_STRONG_EFFECT_DATA_FETCH';
const RENDER_SIDE_EFFECT = 'OCTANE_STRONG_RENDER_SIDE_EFFECT';

/**
 * Strong reports nothing in `source` except scheduling work during render. A
 * timer registered in render still has a deferred body, so these fixtures keep
 * covering what that body may do.
 */
function expectOnlyRenderScheduling(source: string, filename: string) {
	expect(() => compile(source, filename)).toThrow(RENDER_SIDE_EFFECT);
	const codes = compileToVolarMappings(source, filename)
		.diagnostics.filter((diagnostic: { severity: string }) => diagnostic.severity === 'error')
		.map((diagnostic: { code: string }) => diagnostic.code);
	expect(new Set(codes)).toEqual(new Set([RENDER_SIDE_EFFECT]));
}

describe('Strong mode immutable render inputs', () => {
	const component = (
		setup: string,
	) => `import { useState, useReducer, useLinkedState } from 'octane';
export function App(props) @{
  ${setup}
  <div />
}`;

	it.each([
		['property assignments', 'const [state] = useState({ count: 0 }); state.count = 1;'],
		['compound assignments', 'const [state] = useState({ count: 0 }); state.count += 1;'],
		['updates', 'const [state] = useState({ count: 0 }); state.count++;'],
		['deletions', 'const [state] = useState({ count: 0 }); delete state.count;'],
		[
			'destructuring assignment targets',
			'const [state] = useState({ count: 0 }); [state.count] = [1];',
		],
		[
			'nested property aliases',
			'const [state] = useState({ nested: { count: 0 } }); const nested = state.nested; const alias = nested; alias.count++;',
		],
		[
			'destructured property aliases',
			'const [state] = useState({ nested: { count: 0 } }); const { nested } = state; nested.count++;',
		],
		[
			'destructured snapshot properties',
			'const [{ nested }] = useState({ nested: { count: 0 } }); nested.count++;',
		],
		[
			'aliased tuple index access',
			'const tuple = useState({ count: 0 }); const pair = tuple; const index = 0 as const; pair[index].count++;',
		],
		[
			'object-pattern tuple access',
			'const tuple = useState({ count: 0 }); const { 0: state } = tuple; state.count++;',
		],
		[
			'reducer snapshots',
			'const [state] = useReducer((value) => value, { count: 0 }); state.count++;',
		],
		[
			'linked-state snapshots',
			'const [state] = useLinkedState(props.value, (value) => ({ count: value })); state.count++;',
		],
		[
			'synchronous helper parameters',
			'const [state] = useState({ count: 0 }); function mutate(value) { value.count++; } mutate({ count: 0 }); mutate(state);',
		],
		[
			'synchronous tuple parameters',
			'const tuple = useState({ count: 0 }); function mutate(pair) { pair[0].count++; } mutate(tuple);',
		],
		[
			'immediate callback parameters',
			'const [state] = useState({ count: 0 }); ((value) => { delete value.count; })(state);',
		],
	])('rejects render snapshot mutation through %s', (_label, setup) => {
		const source = component(setup);
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(
			RENDER_SNAPSHOT_MUTATION,
		);
	});

	it.each([
		'copyWithin(0, 1)',
		'fill(3)',
		'pop()',
		'push(3)',
		'reverse()',
		'shift()',
		'sort()',
		'splice(0, 1)',
		'unshift(3)',
	])('rejects %s on an array state snapshot during render', (call) => {
		const source = component(`const [items] = useState([2, 1]); items.${call};`);
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(
			RENDER_SNAPSHOT_MUTATION,
		);
	});

	it('preserves array snapshot evidence through aliases and synchronous parameters', () => {
		const source = component(`const tuple = useState([2, 1]);
  const items = tuple[0];
  const alias = items;
  function reorder(values) { values['reverse'](); }
  reorder(alias);`);
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(
			RENDER_SNAPSHOT_MUTATION,
		);
	});

	it('allows local copies, shadowed hooks, and snapshot methods without an array proof', () => {
		const source =
			component(`const [state, _setState] = useState({ count: 0, sort() { return 1; }, set() { return 2; } });
  const [items, _setItems] = useState([2, 1]);
  const copy = { ...state };
  copy.count++;
  delete copy.count;
  const sorted = [...items];
  sorted.sort();
  state.sort();
  state.set();
  function mutate(value) { value.count++; }
  mutate({ count: 0 });
  function replace(value) { value = { count: 0 }; value.count++; }
  replace(state);
  {
    const useState = () => [{ count: 0 }];
    const [local] = useState();
    local.count++;
  }`);
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).not.toThrow();
	});

	it.each([
		['scalar updates', 'let index = 0;', 'index++;'],
		['member updates', 'const cursor = { position: 0 };', 'cursor.position++;'],
		['destructuring writes', 'let index = 0;', '[index] = [1];'],
		['known array mutations', 'const labels = [];', 'labels.push(item.label);'],
		['captured helper writes', 'let index = 0; function next() { index++; }', 'next();'],
	])(
		'rejects %s from a keyed row to a binding owned by its outer render scope',
		(_label, declaration, mutation) => {
			const source = `
export function App(props) @{
  ${declaration}
  <ul>
    @for (const item of props.items; key item.id) {
      ${mutation}
      <li>{item.label as string}</li>
    }
  </ul>
}`;
			expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
			const strong = `"use strong";${source}`;
			expect(() => compile(strong, '/src/App.tsrx')).toThrow(RETAINED_ROW_MUTATION);
			for (const options of [
				{ mode: 'client', dev: true },
				{ mode: 'client', dev: false },
				{ mode: 'server', dev: true },
				{ mode: 'server', dev: false },
			] as const) {
				expect(() => compile(source, '/src/App.tsrx', { ...options, strong: true })).toThrow(
					RETAINED_ROW_MUTATION,
				);
			}
			expect(compileToVolarMappings(strong, '/src/App.tsrx').diagnostics).toContainEqual(
				expect.objectContaining({ code: RETAINED_ROW_MUTATION, severity: 'error' }),
			);
		},
	);

	it('allows fresh mutable data in setup and inside one keyed row', () => {
		const source = `"use strong";
export function App(props) @{
  const labels = [];
  for (const item of props.items) labels.push(item.label);
  <ul data-labels={labels.join(',')}>
    @for (const item of props.items; key item.id) {
      let rowIndex = 0;
      rowIndex++;
      const local = { count: 0 };
      local.count++;
      <li>{(item.label + local.count + rowIndex) as string}</li>
    }
  </ul>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('keeps immutable event updates and local effect work legal', () => {
		const source = `"use strong";
import { useState, useEffect } from 'octane';
export function App() @{
  const [state, setState] = useState({ count: 0 });
  useEffect(() => { const local = { count: state.count }; local.count++; });
  <button onClick={() => setState({ count: state.count + 1 })}>{state.count as string}</button>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it.each([
		{ mode: 'client', dev: true },
		{ mode: 'client', dev: false },
		{ mode: 'server', dev: true },
		{ mode: 'server', dev: false },
	])('enforces snapshot mutation in $mode compilation with dev=$dev', (options) => {
		const source = component('const [state] = useState({ count: 0 }); state.count++;');
		expect(() => compile(source, '/src/App.tsrx', { ...options, strong: true } as any)).toThrow(
			RENDER_SNAPSHOT_MUTATION,
		);
	});

	it('locates snapshot writes in plain modules and editor diagnostics', () => {
		const setup = 'const [state] = useState({ count: 0 }); delete state.count;';
		const source = `"use strong";\n${component(setup)}`;
		const plain = `"use strong"; import { useState } from 'octane'; export function useCounter() { ${setup} return state; }`;
		const start = source.indexOf('state.count;');
		expect(() => slotHooks(plain, '/src/useCounter.ts')).toThrow(RENDER_SNAPSHOT_MUTATION);
		expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toContainEqual(
			expect.objectContaining({
				code: RENDER_SNAPSHOT_MUTATION,
				severity: 'error',
				start: expect.objectContaining({ offset: start }),
				end: expect.objectContaining({ offset: start + 'state.count'.length }),
			}),
		);
	});
});

describe('Strong mode nondeterministic render calls', () => {
	it.each([
		[
			'memo-wrapped arrows',
			'import { memo } from "octane"; export const App = memo(() => <div>{Date.now()}</div>);',
		],
		[
			'aliased memo imports',
			'import { memo as cached } from "octane"; export const App = cached(() => <div>{Date.now()}</div>);',
		],
		[
			'memo-wrapped null output',
			'import { memo } from "octane"; export const App = memo(() => { Date.now(); return null; });',
		],
		[
			'memo-wrapped named callbacks',
			'import { memo } from "octane"; const render = () => <div>{Date.now()}</div>; export const App = memo(render);',
		],
		[
			'namespace lazy wrappers',
			'import * as Octane from "octane"; export const App = Octane.lazy(() => <div>{Date.now()}</div>);',
		],
		[
			'wrapped default exports',
			'import { memo } from "octane"; export default memo(() => <div>{Date.now()}</div>);',
		],
		['anonymous default arrows', 'export default () => <div>{Date.now()}</div>;'],
		[
			'anonymous default functions',
			'export default function() { return <div>{Date.now()}</div>; }',
		],
	])('enforces nondeterministic render calls in %s', (_label, source) => {
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(RENDER_IMPURE_CALL);
	});

	it('does not treat shadowed memo utilities or lazy module loaders as component bodies', () => {
		const source = `"use strong";
import { lazy } from 'octane';
const memo = (callback) => callback;
const App = memo(() => <div>{Date.now()}</div>);
const Deferred = lazy(() => { Date.now(); return import('./Deferred'); });
export function Controls() { return <button onClick={App}>Create preview</button>; }`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('keeps uppercase initialization and event helpers outside render', () => {
		const source = `"use strong";
import { useState } from 'octane';
function InitialTime() { return Date.now(); }
function Clock() { this.started = Date.now(); }
export function App() {
  const [time, _setTime] = useState(InitialTime);
  return <button onClick={() => new Clock()}>{time}</button>;
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it.each(['Date.now()', 'Math.random()', 'performance.now()', 'new Date()', 'Date()'])(
		'rejects %s in render without changing compatibility mode',
		(expression) => {
			const source = `export function App() @{ const value = ${expression}; <div>{value as string}</div> }`;
			expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
			expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(
				RENDER_IMPURE_CALL,
			);
		},
	);

	it('follows synchronous module helpers but leaves event-only helpers legal', () => {
		const helper = 'function readClock() { return Date["now"](); }';
		const render = `"use strong"; ${helper} export function App() @{ const value = readClock(); <div>{value as string}</div> }`;
		const event = `"use strong"; ${helper} export function App() @{ <button onClick={readClock}>Read clock</button> }`;
		expect(() => compile(render, '/src/App.tsrx')).toThrow(RENDER_IMPURE_CALL);
		expect(() => compile(event, '/src/App.tsrx')).not.toThrow();
	});

	it('allows diagnostic logging, deterministic dates, and lexically shadowed globals', () => {
		const source = `"use strong";
export function App({ Math, Date, performance }) @{
  const value = Math.random() + Date.now() + performance.now();
  console.log(value);
  <div />
}
export function Fixed() @{ const date = new Date(0); <div>{date.getTime() as string}</div> }`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('allows standard calls in events, effects, and deferred callbacks', () => {
		const source = `"use strong";
import { useEffect } from 'octane';
export function App() @{
  useEffect(() => { Date.now(); Math.random(); performance.now(); });
  <button onClick={() => setTimeout(() => new Date(), 0)}>Read clock</button>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		// Registering the timer during render is the side effect. Its deferred
		// callback still reads the clock outside render.
		expectOnlyRenderScheduling(
			source.replace('  <button', '  setTimeout(() => new Date(), 0);\n  <button'),
			'/src/App.tsrx',
		);
	});

	it('allows time and randomness in lazy state initializers but not memo calculations', () => {
		// React permits non-idempotent state initialization; ordinary render
		// calculations still have to be repeatable for the same inputs.
		// https://react.dev/reference/rules/components-and-hooks-must-be-pure
		const source = `"use strong";
import { useState, useReducer, useMemo } from 'octane';
function initialTime() { return Date.now(); }
export function App() @{
  const [date, _setDate] = useState(() => new Date());
  const [time, _setTime] = useState(initialTime);
  const [seed, _setSeed] = useState(() => Math.random());
  const [stamp] = useReducer((value) => value, null, () => performance.now());
  <div />
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		const memo = source.replace(
			'const [time, _setTime] = useState(initialTime);',
			'useMemo(initialTime, []);',
		);
		expect(() => compile(memo, '/src/App.tsrx')).toThrow(RENDER_IMPURE_CALL);
	});

	it('enforces named custom hooks in plain modules and JSX components', () => {
		const plain = '"use strong"; export function useClock() { return Date.now(); }';
		const jsx = '"use strong"; export const App = () => <div>{Math.random()}</div>;';
		expect(() => slotHooks(plain, '/src/useClock.ts')).toThrow(RENDER_IMPURE_CALL);
		expect(() => compile(jsx, '/src/App.tsrx')).toThrow(RENDER_IMPURE_CALL);
		expect(compileToVolarMappings(jsx, '/src/App.tsrx').diagnostics).toContainEqual(
			expect.objectContaining({ code: RENDER_IMPURE_CALL, severity: 'error' }),
		);
	});
});

function stateComponent(setup: string, imports = 'useState'): string {
	return `import { ${imports} } from 'octane';
export function Counter() @{
  const [count, setCount] = useState(0);
  ${setup}
  <button onClick={() => setCount(count + 1)}>{count as string}</button>
}`;
}

// Inside an effect, awaiting a settled promise resumes before the next paint,
// so it is still setup. Effect variants of the yield matrices await a pending
// load instead; an update after that yield is an asynchronous continuation.
function pending(body: string): string {
	return body.replaceAll('Promise.resolve(', 'load(');
}

function pendingEffectComponent(effect: string): string {
	return `import { load } from './load';\n${stateComponent(effect, 'useState, useEffect')}`;
}

function expectYieldedUpdates(body: string) {
	const render = `"use strong";\n${stateComponent(`(async () => { ${body} })();`)}`;
	const effect = `"use strong";\n${pendingEffectComponent(
		`useEffect(() => { (async () => { ${pending(body)} })(); });`,
	)}`;
	const asyncEffect = `"use strong";\n${pendingEffectComponent(
		`useEffect(async () => { ${pending(body)} });`,
	)}`;

	expect(() => compile(render, '/src/Counter.tsrx')).not.toThrow();
	// Deferred, so not a setup update; uncancelled, so it needs cleanup.
	expect(() => compile(effect, '/src/Counter.tsrx')).toThrow(EFFECT_DATA_FETCH);
	expect(() => compile(asyncEffect, '/src/Counter.tsrx')).toThrow(EFFECT_DATA_FETCH);
}

describe('Strong mode template locality', () => {
	const armState = `import { useState } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  <div>
    @if (props.show) {
      <button onClick={() => setCount(count + 1)}>{count as string}</button>
    }
  </div>
}`;

	it('keeps a state hook at its parent across @if visibility changes', () => {
		const source = `"use strong";\n${armState}`;
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(armState, '/src/App.tsrx', { mode })).not.toThrow();
			expect(() => compile(source, '/src/App.tsrx', { mode })).not.toThrow();
		}
		expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toEqual([]);
	});

	it('keeps a parent effect with state used by one @if arm', () => {
		const source = `"use strong";
import { useEffect, useState } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  useEffect(() => props.observe(count));
  <div>
    @if (props.show) {
      <button onClick={() => setCount(count + 1)}>{count as string}</button>
    }
  </div>
}`;
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(source, '/src/App.tsrx', { mode })).not.toThrow();
		}
		expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toEqual([]);
	});

	it('keeps parent state observed by an effect inside one @if arm', () => {
		const source = `"use strong";
import { useEffect, useState } from 'octane';
export function App(props) @{
  const [count, _setCount] = useState(0);
  <div>@if (props.show) {
    useEffect(() => props.observe(count));
    <span>shown</span>
  }</div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toEqual([]);
	});

	it('keeps state at the parent when an effect also observes parent-owned state', () => {
		const source = `"use strong";
import { useEffect, useState } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  const [shared, _setShared] = useState(0);
  useEffect(() => props.observe(count, shared));
  <div>
    <output>{shared as string}</output>
    @if (props.show) { <button onClick={() => setCount(count + 1)}>{count as string}</button> }
  </div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('keeps state at the parent when a second effect cannot move with it', () => {
		const source = `"use strong";
import { useEffect, useState } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  const [shared, _setShared] = useState(0);
  useEffect(() => props.observe(count));
  useEffect(() => props.observe(count, shared));
  <div>
    <output>{shared as string}</output>
    @if (props.show) { <button onClick={() => setCount(count + 1)}>{count as string}</button> }
  </div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('keeps chained effect dependencies together when one effect must stay at the parent', () => {
		const source = `"use strong";
import { useEffect, useState } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  const [observed, _setObserved] = useState(0);
  const [shared, _setShared] = useState(0);
  useEffect(() => props.observe(count, observed));
  useEffect(() => props.observe(observed, shared));
  <div>
    <output>{shared as string}</output>
    @if (props.show) { <button onClick={() => setCount(count + 1)}>{count as string}</button> }
  </div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('keeps an effect and all its state values at their original lifetime', () => {
		const source = `"use strong";
import { useEffect, useState } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  const [observed, _setObserved] = useState(0);
  useEffect(() => props.observe(count, observed));
  <div>@if (props.show) { <button onClick={() => setCount(count + 1)}>{count as string}</button> }</div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toEqual([]);
	});

	it('keeps state observed by effects belonging to sibling arms in their common scope', () => {
		const source = `"use strong";
import { useEffect, useState } from 'octane';
export function App(props) @{
  const [left, _setLeft] = useState(0);
  const [right, _setRight] = useState(0);
  const [shared, _setShared] = useState(0);
  useEffect(() => props.observe(left, shared));
  useEffect(() => props.observe(right, shared));
  <div>
    @if (props.left) { <output>{left as string}</output> }
    @if (props.right) { <output>{right as string}</output> }
  </div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('keeps effect-only values stable across nested arm lifetimes', () => {
		const source = `"use strong";
import { useEffect, useState } from 'octane';
export function App(props) @{
  const [outer, _setOuter] = useState(0);
  const [inner, _setInner] = useState(0);
  const [shared, _setShared] = useState(0);
  useEffect(() => props.observe(outer, shared));
  useEffect(() => props.observe(inner, shared));
  <div>@if (props.show) {
    <>
      <output>{outer as string}</output>
      @if (props.nested) { <output>{inner as string}</output> }
    </>
  }</div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toEqual([]);
	});

	it('accepts hooks beside the template arm that owns them in client and server output', () => {
		const source = `import { useEffect, useState } from 'octane';
export function App(props) @{
  <div>
    @if (props.show) {
      const [count, setCount] = useState(0);
      useEffect(() => props.observe(count));
      <button onClick={() => setCount(count + 1)}>{count as string}</button>
    }
  </div>
}`;
		for (const mode of ['client', 'server'] as const) {
			const ordinary = compile(source, '/src/App.tsrx', { mode });
			const strong = compile(`"use strong";\n${source}`, '/src/App.tsrx', { mode });
			expect(strong.code).toContain('App');
			expect(strong.diagnostics).toEqual(ordinary.diagnostics);
		}
	});

	it.each([
		['@for', '@for (const item of props.items; key item.id) { <li>{count + item.id}</li> }'],
		['@case', '@switch (props.kind) { @case "one": { <li>{count as string}</li> } }'],
		['@try', '@try { <li>{count as string}</li> } @catch (error) { <li>error</li> }'],
		[
			'@if',
			'@if (props.kind === "one") { <li>one</li> } @else if (props.kind === "two") { <li>{count as string}</li> }',
		],
	])('keeps state stable across a single %s template arm', (_arm, template) => {
		const source = `"use strong";
import { useState } from 'octane';
export function App(props) @{
  const [count, _setCount] = useState(0);
  <ul>${template}</ul>
}`;
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(source, '/src/App.tsrx', { mode })).not.toThrow();
		}
		expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toEqual([]);
	});

	it('keeps state at the common owner when root output or both branches use it', () => {
		const sources = [
			`"use strong";
import { useState } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  <div>
    <output>{count as string}</output>
    @if (props.show) { <button onClick={() => setCount(count + 1)}>increment</button> }
  </div>
}`,
			`"use strong";
import { useState } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  <div>
    @if (props.show) { <button onClick={() => setCount(count + 1)}>increment</button> }
    @else { <output>{count as string}</output> }
  </div>
}`,
		];
		for (const source of sources) {
			expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		}
	});

	it('keeps list selection state above keyed rows and query state across @if remounts', () => {
		const sources = [
			`"use strong";
import { useState } from 'octane';
export function Choices(props) @{
  const [selected, setSelected] = useState(() => props.initial);
  <ul>@for (const choice of props.choices; key choice.id) {
    <li><button aria-pressed={selected === choice.id} onClick={() => setSelected(choice.id)}>{choice.label as string}</button></li>
  }</ul>
}`,
			`"use strong";
import { useState } from 'octane';
export function Search(props) @{
  const [query, setQuery] = useState('');
  <section>@if (props.visible) {
    <input value={query} onInput={(event) => setQuery(event.target.value)} />
  }</section>
}`,
		];
		for (const source of sources) {
			for (const mode of ['client', 'server'] as const) {
				expect(() => compile(source, '/src/App.tsrx', { mode })).not.toThrow();
			}
			expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toEqual([]);
		}
	});

	it('does not move root state through a nested template block inside an @if arm', () => {
		const source = `"use strong";
import { useState } from 'octane';
export function App(props) @{
  const [count, _setCount] = useState(0);
  <div>@if (props.show) { @{ <span>{count as string}</span> } }</div>
}`;
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(source, '/src/App.tsrx', { mode })).not.toThrow();
		}
		expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toEqual([]);
	});

	it('diagnoses state and derived hooks together when only a nested block uses them', () => {
		const source = `"use strong";
import { useCallback, useMemo, useState } from 'octane';
export function App() @{
  const [count, setCount] = useState(0);
  const doubled = useMemo(() => count * 2);
  const increment = useCallback(() => setCount(count + 1));
  <div>@{ <button onClick={increment}>{doubled as string}</button> }</div>
}`;
		const diagnostics = compileToVolarMappings(source, '/src/App.tsrx').diagnostics;
		for (const hook of ['useState(0)', 'useMemo(', 'useCallback(']) {
			expect(diagnostics).toContainEqual(
				expect.objectContaining({
					code: HOOK_LOCALITY,
					start: expect.objectContaining({ offset: source.indexOf(hook) }),
				}),
			);
		}
		expect(() => compile(source, '/src/App.tsrx')).toThrow(HOOK_LOCALITY);
	});

	it('does not mistake a callback captured by a memo for a native event handler', () => {
		const source = `"use strong";
import { useMemo } from 'octane';
export function App(props) @{
  const handle = () => props.compute();
  const value = useMemo(() => handle, []);
  <div>@{ <span>{value.name as string}</span> }</div>
}`;
		const diagnostics = compileToVolarMappings(source, '/src/App.tsrx').diagnostics;
		expect(
			diagnostics
				.filter(({ code }) => code === HOOK_LOCALITY || code === EVENT_HANDLER_LOCALITY)
				.map(({ code }) => code),
		).toEqual([HOOK_LOCALITY]);
		expect(() => compile(source, '/src/App.tsrx')).toThrow(HOOK_LOCALITY);
	});

	it('moves each named event handler while shared state remains in its parent', () => {
		const source = `"use strong";
import { useState } from 'octane';
export function App() @{
  const [count, setCount] = useState(0);
  const left = () => setCount(count + 1);
  const right = () => setCount(count - 1);
  <div><output>{count as string}</output>
    @{ <button onClick={left}>+</button> }
    @{ <button onClick={right}>-</button> }
  </div>
}`;
		const diagnostics = compileToVolarMappings(source, '/src/App.tsrx').diagnostics;
		expect(diagnostics.map(({ code }) => code)).toEqual([
			EVENT_HANDLER_LOCALITY,
			EVENT_HANDLER_LOCALITY,
		]);
		expect(diagnostics.map(({ start }) => start.offset)).toEqual([
			source.indexOf('left ='),
			source.indexOf('right ='),
		]);
		const fixed = `"use strong";
import { useState } from 'octane';
export function App() @{
  const [count, setCount] = useState(0);
  <div><output>{count as string}</output>
    @{ const left = () => setCount(count + 1); <button {left}>+</button> }
    @{ const right = () => setCount(count - 1); <button {right}>-</button> }
  </div>
}`;
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(fixed, '/src/App.tsrx', { mode })).not.toThrow();
		}
		expect(compileToVolarMappings(fixed, '/src/App.tsrx').diagnostics).toEqual([]);
	});

	it('keeps a hook, its helper, and its effect together when a nested block uses its value', () => {
		const source = `"use strong";
import { useEffect, useState } from 'octane';
export function App(props) @{
  const [count, _setCount] = useState(0);
  function observe() { props.record(count); }
  useEffect(observe);
  <div>@{ <output>{count as string}</output> }</div>
}`;
		const diagnostics = compileToVolarMappings(source, '/src/App.tsrx').diagnostics;
		for (const hook of ['useState(0)', 'useEffect(']) {
			expect(diagnostics).toContainEqual(
				expect.objectContaining({
					code: HOOK_LOCALITY,
					start: expect.objectContaining({ offset: source.indexOf(hook) }),
				}),
			);
		}
	});

	it('locates an event helper called indirectly from a nested block event', () => {
		const source = `"use strong";
export function App(props) @{
  const handle = () => props.onAction();
  <div>@{ <button onClick={() => handle()}>run</button> }</div>
}`;
		const start = source.indexOf('handle =');
		expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toContainEqual(
			expect.objectContaining({
				code: EVENT_HANDLER_LOCALITY,
				start: expect.objectContaining({ offset: start }),
			}),
		);
		expect(() => compile(source, '/src/App.tsrx')).toThrow(EVENT_HANDLER_LOCALITY);
	});

	it('treats JSX-returning callbacks as helpers and parenthesized components as boundaries', () => {
		const helper = `"use strong";
import { useState } from 'octane';
export function App() @{
  const [count, _setCount] = useState(0);
  const renderLabel = () => (<span>{count as string}</span>);
  <div>@{ <section>{renderLabel()}</section> }</div>
}`;
		expect(compileToVolarMappings(helper, '/src/App.tsrx').diagnostics).toContainEqual(
			expect.objectContaining({
				code: HOOK_LOCALITY,
				start: expect.objectContaining({ offset: helper.indexOf('useState(0)') }),
			}),
		);
		const component = `"use strong";
import { useState } from 'octane';
export function App() @{
  const [count, _setCount] = useState(0);
  const Child = () => (<span>{count as string}</span>);
  <div>@{ <Child /> }</div>
}`;
		const diagnostics = compileToVolarMappings(component, '/src/App.tsrx').diagnostics;
		expect(diagnostics.map((item: any) => item.code)).toEqual(['OCTANE_STRONG_NESTED_COMPONENT']);
		expect(diagnostics).not.toContainEqual(expect.objectContaining({ code: HOOK_LOCALITY }));
	});

	it('keeps a hook used by a parent custom effect hook above a nested block', () => {
		const source = `"use strong";
import { useEffect, useState } from 'octane';
function useObserve(value, observe) { useEffect(() => observe(value)); }
export function App(props) @{
  const [count, _setCount] = useState(0);
  useObserve(count, props.observe);
  <div>@{ <output>{count as string}</output> }</div>
}`;
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(source, '/src/App.tsrx', { mode })).not.toThrow();
		}
		expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toEqual([]);
	});

	it('recognizes the useFormState alias in nested block locality diagnostics', () => {
		const source = `"use strong";
import { useFormState } from 'octane';
export function App() @{
  const [count, increment] = useFormState((value) => value + 1, 0);
  <div>@{ <button onClick={() => increment()}>{count as string}</button> }</div>
}`;
		expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toContainEqual(
			expect.objectContaining({
				code: HOOK_LOCALITY,
				start: expect.objectContaining({ offset: source.indexOf('useFormState(') }),
			}),
		);
	});

	it.each([
		['import.meta', 'meta', 'const url = import.meta.url;'],
		['new.target', 'target', 'const constructor = new.target;'],
		['an accessor key', 'value', 'class Item { accessor value = 1; }'],
	])('does not treat %s syntax as a root read of similarly named state', (_label, name, setup) => {
		const source = `"use strong";
import { useState } from 'octane';
export function App() @{
  const [${name}] = useState(0);
  ${setup}
  <div>@{ <span>{${name} as string}</span> }</div>
}`;
		expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toContainEqual(
			expect.objectContaining({
				code: HOOK_LOCALITY,
				start: expect.objectContaining({ offset: source.indexOf('useState(0)') }),
			}),
		);
	});

	it('rejects a nested template var that redeclares hook state', () => {
		// The redeclaration fails first; the editor also reports the nested `var`.
		const source = `"use strong";
import { useState } from 'octane';
export function App(props) @{
  const [count, _setCount] = useState(0);
  <div>@{
    if (props.ready) { var count = 1; }
    <span>{count as string}</span>
  }</div>
}`;
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(source, '/src/App.tsrx', { mode })).toThrow(
				expect.objectContaining({
					name: 'Error',
					code: 'TS2300',
					message: "Identifier 'count' has already been declared",
				}),
			);
		}
		const result = compileToVolarMappings(source, '/src/App.tsrx');
		expect(result.errors).toEqual([
			expect.objectContaining({ message: expect.stringContaining("'count'") }),
			expect.objectContaining({ code: 'TSRX2030' }),
		]);
		expect(result.diagnostics).toEqual([]);
	});

	it('rejects a var in a nested template block (TSRX2030)', () => {
		const source = `"use strong";
import { useState } from 'octane';
export function App(props) @{
  const [count, _setCount] = useState(0);
  <div>
    {count as string}
    @{
      if (props.ready) { var shown = 'ready'; }
      <span>{shown as string}</span>
    }
  </div>
}`;
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(source, '/src/App.tsrx', { mode })).toThrow(
				expect.objectContaining({ code: 'TSRX2030' }),
			);
		}
		const result = compileToVolarMappings(source, '/src/App.tsrx');
		expect(result.errors).toEqual([expect.objectContaining({ code: 'TSRX2030' })]);
		expect(result.diagnostics).toEqual([]);
	});

	it.each([
		['an enum initializer', 'enum Choice { One = count }'],
		['a namespace initializer', 'namespace Choice { export const one = count; }'],
	])('counts a parent state read by %s', (_label, setup) => {
		const source = `"use strong";
import { useState } from 'octane';
export function App() @{
  const [count, _setCount] = useState(0);
  ${setup}
  <div>@{ <span>{count as string}</span> }</div>
}`;
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(source, '/src/App.tsrx', { mode })).not.toThrow();
		}
		expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toEqual([]);
	});

	it.each([
		['a declaration default', 'const { selected = count } = props.value;'],
		['a computed declaration key', 'const { [count]: selected } = props.value;'],
		[
			'a nested parameter default',
			'function read({ selected = count } = props.value) { return selected; }',
		],
		[
			'a parameter default shadowed by a body local',
			'function read({ selected = count } = props.value) { const count = 1; return selected; }',
		],
		['a computed parameter key', 'function read({ [count]: selected }) { return selected; }'],
		[
			'a catch binding key',
			'try { props.run(); } catch ({ [count]: selected }) { props.observe(selected); }',
		],
	])('keeps state at its parent when read by %s', (_label, setup) => {
		const source = `"use strong";
import { useState } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  ${setup}
  <div>@if (props.show) { <button onClick={() => setCount(count + 1)}>{count as string}</button> }</div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('locates a handler declared outside the template block that owns its event', () => {
		const source = `"use strong";
export function App(props) @{
  const handle = () => props.onAction();
  <div>@{ <button onClick={handle}>run</button> }</div>
}`;
		const start = source.indexOf('handle =');
		let failure: unknown;
		try {
			compile(source, '/src/App.tsrx');
		} catch (error) {
			failure = error;
		}
		expect(failure).toMatchObject({
			code: EVENT_HANDLER_LOCALITY,
			filename: '/src/App.tsrx',
			pos: start,
		});
		expect((failure as Error).message).toMatch(
			/Move the handle handler into the @\{\} block at line 4, before the JSX event attribute that uses it\. Alternatively, define the callback inline at that event attribute/,
		);
		expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toContainEqual(
			expect.objectContaining({
				code: EVENT_HANDLER_LOCALITY,
				start: expect.objectContaining({ offset: start }),
				message: expect.stringMatching(/Move the handle handler.*Alternatively.*inline/),
			}),
		);
		expect(() => compile(source.replace('"use strong";\n', ''), '/src/App.tsrx')).not.toThrow();
	});

	it.each([
		['a shorthand event attribute', '{onClick}'],
		['an explicit event attribute', 'onClick={onClick}'],
	])('accepts a named handler beside %s in a template block', (_label, attribute) => {
		const source = `"use strong";
export function App(props) @{
  <div>@{
    const onClick = () => props.onAction();
    <button ${attribute}>run</button>
  }</div>
}`;
		for (const mode of ['client', 'server'] as const) {
			for (const dev of [true, false]) {
				expect(() => compile(source, '/src/App.tsrx', { mode, dev })).not.toThrow();
			}
		}
		expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toEqual([]);
	});

	it('accepts a named handler beside JSX in the root template and an @if arm', () => {
		const sources = [
			`"use strong";
export function App(props) @{
  const onClick = () => props.onAction();
  <div><button {onClick}>run</button>@{ <span>other block</span> }</div>
}`,
			`"use strong";
export function App(props) @{
  <div>@if (props.ready) {
    const onClick = () => props.onAction();
    <button {onClick}>run</button>
  }</div>
}`,
		];
		for (const source of sources) {
			expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		}
	});

	it('locates a hook used only by derived markup in a nested template block', () => {
		const source = `"use strong";
import { useState } from 'octane';
export function App() @{
  const [label, _setLabel] = useState('ready');
  <div>@{
    const displayedLabel = label.toUpperCase();
    <span>{displayedLabel}</span>
  }</div>
}`;
		const start = source.indexOf("useState('ready')");
		expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toContainEqual(
			expect.objectContaining({
				code: HOOK_LOCALITY,
				start: expect.objectContaining({ offset: start }),
				message: expect.stringMatching(/useState.*@\{.*line/),
			}),
		);
		expect(() => compile(source, '/src/App.tsrx')).toThrow(HOOK_LOCALITY);
	});

	it.each([
		['an unused arrow helper', 'const read = () => count;', false],
		['an unused function helper', 'function read() { return count; }', false],
		['an unused helper beside an effect', 'const read = () => count;', true],
	])('locates state despite %s in its parent scope', (_label, helper, withEffect) => {
		const source = `"use strong";
import { useEffect, useState } from 'octane';
export function App(props) @{
  const [count, _setCount] = useState(0);
  ${helper}
  ${withEffect ? 'useEffect(() => props.observe(count));' : ''}
  <div>@{ <span>{count as string}</span> }</div>
}`;
		const diagnostics = compileToVolarMappings(source, '/src/App.tsrx').diagnostics;
		expect(diagnostics.map(({ code }) => code)).toEqual(
			withEffect ? [HOOK_LOCALITY, HOOK_LOCALITY] : [HOOK_LOCALITY],
		);
		expect(diagnostics.map(({ start }) => start.offset)).toEqual(
			withEffect
				? [source.indexOf('useState(0)'), source.indexOf('useEffect(')]
				: [source.indexOf('useState(0)')],
		);
		expect(diagnostics[0].message).toMatch(
			/Move useState into the @\{\} block.*Remove unused helper read/,
		);
		expect(() => compile(source, '/src/App.tsrx')).toThrow(HOOK_LOCALITY);

		const fixed = source.replace(
			`  const [count, _setCount] = useState(0);\n  ${helper}\n  ${withEffect ? 'useEffect(() => props.observe(count));' : ''}\n  <div>@{ <span>{count as string}</span> }</div>`,
			`  <div>@{\n    const [count, _setCount] = useState(0);\n    ${withEffect ? 'useEffect(() => props.observe(count));' : ''}\n    <span>{count as string}</span>\n  }</div>`,
		);
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(fixed, '/src/App.tsrx', { mode })).not.toThrow();
		}
		expect(compileToVolarMappings(fixed, '/src/App.tsrx').diagnostics).toEqual([]);
	});

	it('keeps a helper and captured state at the parent when the helper is used there', () => {
		for (const consumer of ['<button onClick={read}>read</button>', '<Dialog onRead={read} />']) {
			const source = `"use strong";
import { useState } from 'octane';
export function App() @{
  const [count, _setCount] = useState(0);
  const read = () => count;
  <div>${consumer}@{ <span>{count as string}</span> }</div>
}`;
			for (const mode of ['client', 'server'] as const) {
				expect(() => compile(source, '/src/App.tsrx', { mode })).not.toThrow();
			}
			expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toEqual([]);
		}
	});

	it('keeps state shared by sibling blocks at its parent despite an unused helper', () => {
		const source = `"use strong";
import { useState } from 'octane';
export function App() @{
  const [count, _setCount] = useState(0);
  const read = () => count;
  <div>@{ <span>{count as string}</span> }@{ <output>{count as string}</output> }</div>
}`;
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(source, '/src/App.tsrx', { mode })).not.toThrow();
		}
		expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toEqual([]);
	});

	it('locates independent hooks in sibling blocks despite a shared unused helper', () => {
		const source = `"use strong";
import { useState } from 'octane';
export function App() @{
  const [left, _setLeft] = useState('left');
  const [right, _setRight] = useState('right');
  const read = () => left + right;
  <div>@{ <span>{left as string}</span> }@{ <output>{right as string}</output> }</div>
}`;
		const diagnostics = compileToVolarMappings(source, '/src/App.tsrx').diagnostics;
		expect(diagnostics.map(({ code }) => code)).toEqual([HOOK_LOCALITY, HOOK_LOCALITY]);
		expect(diagnostics.map(({ start }) => start.offset)).toEqual([
			source.indexOf("useState('left')"),
			source.indexOf("useState('right')"),
		]);
		for (const diagnostic of diagnostics) {
			expect(diagnostic.message).toMatch(
				/Move useState into the @\{\} block.*Remove unused helper read/,
			);
			expect(diagnostic.message).toContain('line 7');
		}
		expect(() => compile(source, '/src/App.tsrx')).toThrow(HOOK_LOCALITY);

		const fixed = `"use strong";
import { useState } from 'octane';
export function App() @{
  <div>
    @{ const [left, _setLeft] = useState('left'); <span>{left as string}</span> }
    @{ const [right, _setRight] = useState('right'); <output>{right as string}</output> }
  </div>
}`;
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(fixed, '/src/App.tsrx', { mode })).not.toThrow();
		}
		expect(compileToVolarMappings(fixed, '/src/App.tsrx').diagnostics).toEqual([]);
	});

	it('keeps a helper captured by a parent effect with parent-owned state', () => {
		const source = `"use strong";
import { useEffect, useState } from 'octane';
export function App(props) @{
  const [root, _setRoot] = useState(0);
  const [count, _setCount] = useState(0);
  const read = () => count;
  useEffect(() => props.observe(root, read()));
  <div><output>{root as string}</output>@{ <span>{count as string}</span> }</div>
}`;
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(source, '/src/App.tsrx', { mode })).not.toThrow();
		}
		expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toEqual([]);
	});

	it('keeps a hook in root setup when ordinary JSX consumes it directly', () => {
		const source = `"use strong";
import { useState } from 'octane';
export function Label() @{
  const [label, _setLabel] = useState('ready');
  <div><span>{label as string}</span></div>
}`;
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(source, '/src/Label.tsrx', { mode })).not.toThrow();
		}
		expect(compileToVolarMappings(source, '/src/Label.tsrx').diagnostics).toEqual([]);
	});

	it('explains how to move state and its effect beside JSX in a nested template block', () => {
		const source = `"use strong";
import { useEffect, useState } from 'octane';
export function Counter({ title, observe }) @{
  const [count, setCount] = useState(0);
  useEffect(() => observe(count));
  <div>
    <h2>{title as string}</h2>
    @{
      const onClick = () => setCount(count + 1);
      <button {onClick}>{count as string}</button>
    }
  </div>
}`;
		const diagnostics = compileToVolarMappings(source, '/src/Counter.tsrx').diagnostics;
		expect(diagnostics.filter(({ code }) => code === HOOK_LOCALITY)).toHaveLength(2);
		expect(diagnostics).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: HOOK_LOCALITY,
					start: expect.objectContaining({ offset: source.indexOf('useState(0)') }),
					message: expect.stringMatching(
						/Move useState into the @\{\} block at line 8, before the JSX or local effect that uses its value/,
					),
				}),
				expect.objectContaining({
					code: HOOK_LOCALITY,
					start: expect.objectContaining({ offset: source.indexOf('useEffect(') }),
					message: expect.stringMatching(
						/Move useEffect into the @\{\} block at line 8, beside the local hook values it reads and before that scope's JSX output/,
					),
				}),
			]),
		);
	});

	it('accepts hooks and effects beside their JSX in a nested template block', () => {
		const source = `"use strong";
import { useState, useEffect } from 'octane';
export function Counter({ title, observe }) @{
  <div>
    <h2>{title as string}</h2>
    @{
      const [count, setCount] = useState(0);
      useEffect(() => observe(count));
      const onClick = () => setCount(count + 1);
      <button {onClick}>{count as string}</button>
    }
  </div>
}`;
		for (const mode of ['client', 'server'] as const) {
			for (const dev of [true, false]) {
				expect(() => compile(source, '/src/App.tsrx', { mode, dev })).not.toThrow();
			}
		}
	});

	it('keeps a hook shared by separate template blocks at their parent', () => {
		const source = `"use strong";
import { useState } from 'octane';
export function App() @{
  const [count, _setCount] = useState(0);
  <div>@{ <span>{count as string}</span> }@{ <output>{count as string}</output> }</div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('keeps a handler shared by events in one arm at its parent', () => {
		const source = `"use strong";
export function App(props) @{
  const handle = () => props.onAction();
  <div>@if (props.show) { <button onClick={handle} onMouseDown={handle}>run</button> }</div>
}`;
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(source, '/src/App.tsrx', { mode })).not.toThrow();
		}
		expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toEqual([]);
	});

	it('keeps a one-site parent event handler through @if visibility changes', () => {
		const source = `"use strong";
export function App(props) @{
  const handle = () => props.onAction();
  <div>@if (props.show) { <button onClick={handle}>run</button> }</div>
}`;
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(source, '/src/App.tsrx', { mode })).not.toThrow();
		}
		expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toEqual([]);
	});

	it('keeps state through a local event handler or helper across an arm lifetime', () => {
		for (const [setup, use] of [
			['const handle = () => setCount(count + 1);', 'onClick={handle}'],
			['const handle = () => setCount(count + 1);', 'onClick={() => handle()}'],
			[
				'const label = () => count; const handle = () => setCount(label() + 1);',
				'onClick={handle}',
			],
		]) {
			const source = `"use strong";
import { useState } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  ${setup}
  <div>@if (props.show) { <button ${use}>{count as string}</button> }</div>
}`;
			expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		}
	});

	it('handles repeated helper fanout without expanding every call path', () => {
		const helpers = ['const h0 = () => count;'];
		for (let index = 1; index <= 18; index++) {
			helpers.push(`const h${index} = () => { h${index - 1}(); h${index - 1}(); };`);
		}
		const source = `"use strong";
import { useState } from 'octane';
export function App(props) @{
  const [count, _setCount] = useState(0);
  ${helpers.join('\n  ')}
  <div>@if (props.show) { <button onClick={h18}>run</button> }</div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('locates events through a long flat helper chain without exhausting the stack', () => {
		const length = 4_000;
		const helpers = ['const h0 = () => {};'];
		for (let index = 1; index <= length; index++) {
			helpers.push(`const h${index} = () => h${index - 1}();`);
		}
		const source = `"use strong";
export function App() @{
  ${helpers.join('\n  ')}
  <div>@{ <button onClick={h0}>first</button><button onClick={h${length}}>last</button> }</div>
}`;
		const diagnostics = compileToVolarMappings(source, '/src/App.tsrx').diagnostics;
		expect(diagnostics.filter(({ code }) => code === EVENT_HANDLER_LOCALITY)).toHaveLength(2);
		expect(diagnostics).toContainEqual(
			expect.objectContaining({
				code: EVENT_HANDLER_LOCALITY,
				start: expect.objectContaining({ offset: source.indexOf('h0 =') }),
			}),
		);
	});

	it('locates every event in a long chain of named handlers', () => {
		const length = 1_600;
		const helpers = ['const h0 = () => {};'];
		const buttons = ['<button onClick={h0}>0</button>'];
		for (let index = 1; index <= length; index++) {
			helpers.push(`const h${index} = () => h${index - 1}();`);
			buttons.push(`<button onClick={h${index}}>${index}</button>`);
		}
		const source = `"use strong";
export function App() @{
  ${helpers.join('\n  ')}
  <div>@{ <>${buttons.join('')}</> }</div>
}`;
		const diagnostics = compileToVolarMappings(source, '/src/App.tsrx').diagnostics;
		const eventDiagnostics = diagnostics.filter(({ code }) => code === EVENT_HANDLER_LOCALITY);
		expect(eventDiagnostics).toHaveLength(length + 1);
		for (const index of [0, Math.floor(length / 2), length]) {
			expect(eventDiagnostics).toContainEqual(
				expect.objectContaining({
					start: expect.objectContaining({ offset: source.indexOf(`h${index} =`) }),
				}),
			);
		}
	});

	it('keeps shared handler uses and recursive handler cycles in their common scope', () => {
		const shared = `"use strong";
export function App(props) @{
  const shared = () => props.action();
  const left = () => shared();
  const right = () => shared();
  <div>@{ <button onClick={left}>left</button> }@{ <button onClick={right}>right</button> }</div>
}`;
		const sharedDiagnostics = compileToVolarMappings(shared, '/src/App.tsrx').diagnostics;
		expect(sharedDiagnostics.map(({ code }) => code)).toEqual([
			EVENT_HANDLER_LOCALITY,
			EVENT_HANDLER_LOCALITY,
		]);
		expect(sharedDiagnostics.map(({ start }) => start.offset)).toEqual([
			shared.indexOf('left ='),
			shared.indexOf('right ='),
		]);

		const recursive = `"use strong";
export function App() @{
  const first = () => second();
  const second = () => first();
  <div>@{ <><button onClick={first}>first</button><button onClick={second}>second</button></> }</div>
}`;
		const recursiveDiagnostics = compileToVolarMappings(recursive, '/src/App.tsrx').diagnostics;
		expect(recursiveDiagnostics.map(({ code }) => code)).toEqual([
			EVENT_HANDLER_LOCALITY,
			EVENT_HANDLER_LOCALITY,
		]);
		expect(recursiveDiagnostics.map(({ start }) => start.offset)).toEqual([
			recursive.indexOf('first ='),
			recursive.indexOf('second ='),
		]);
	});

	it('keeps shared, forwarded, and imported callbacks available for events', () => {
		const sources = [
			`"use strong";
export function App(props) @{
  const handle = () => props.onAction();
  <div><button onClick={handle}>one</button>@{ <button onClick={handle}>two</button> }</div>
}`,
			`"use strong";
export function App(props) @{ <div><button onClick={props.onAction}>run</button>@{ <span>other block</span> }</div> }`,
			`"use strong";
import { onAction } from './actions';
export function App() @{ <div><button onClick={onAction}>run</button>@{ <span>other block</span> }</div> }`,
			`"use strong";
export function App(props) @{
  const handle = () => props.onAction();
  <div><button onClick={props.ready ? handle : props.onFallback}>run</button>@{ <span>other block</span> }</div>
}`,
			`"use strong";
function Dialog(props) @{ <button onClick={props.onClose}>close</button> }
export function App(props) @{
  const handle = () => props.onAction();
  <div><Dialog onClose={handle} />@{ <span>other block</span> }</div>
}`,
		];
		for (const source of sources) {
			expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		}
	});

	it.each([
		[
			'an aliased import',
			"import { useState as useCounterState } from 'octane';",
			'useCounterState',
		],
		['a namespace import', "import * as Octane from 'octane';", 'Octane.useState'],
	])('keeps %s state at the parent of an arm', (_label, declaration, callee) => {
		const source = `"use strong";
${declaration}
export function App(props) @{
  const [count, setCount] = ${callee}(0);
  <div>
    @if (props.show) { <button onClick={() => setCount(count + 1)}>{count as string}</button> }
  </div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('does not mistake a shadowed function for an Octane hook', () => {
		const source = `"use strong";
import { useState } from 'octane';
export function App(props) @{
  const useState = (initial) => [initial, () => {}];
  const [count, setCount] = useState(0);
  <div>@{ <button onClick={() => setCount(count + 1)}>{count as string}</button> }</div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('does not mistake a hoisted local var for an imported hook', () => {
		const source = `"use strong";
import { useState } from 'octane';
export function App(props) @{
  if (true) { var useState = (value) => [value, () => {}]; }
  const [count, setCount] = useState(0);
  <div>@{ <button onClick={() => setCount(count + 1)}>{count as string}</button> }</div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('rejects a nested template var before it can shadow a hook (TSRX2030)', () => {
		const source = `"use strong";
import { useState } from 'octane';
export function App(props) @{
  const [count, _setCount] = useState(0);
  <div>@{ var useState = () => 1; <span>{count as string}</span> }</div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).toThrow(
			expect.objectContaining({ code: 'TSRX2030' }),
		);
	});

	it.each([
		'try { throw 1; } catch (count) { props.observe(count); }',
		'for (const count of props.items) { props.observe(count); }',
		'for (let count = 0; count < props.items.length; count++) { props.observe(count); }',
		'switch (props.kind) { case "one": const count = 1; props.observe(count); break; default: break; }',
		'const C = class { count = 1; countMethod() { return 1; } };',
		'const C = class count { value() { return count; } };',
		'const C = class { static { let count = 1; props.observe(count); } };',
		'count: { break count; }',
	])('respects shadowing in JavaScript control flow: %s', (setup) => {
		const source = `"use strong";
import { useState } from 'octane';
export function App(props) @{
  const [count, _setCount] = useState(0);
  <div>@{ ${setup} <span /> }</div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('keeps a state-derived component tag at its parent owner', () => {
		for (const tag of ['Component', 'pkg.Component']) {
			const source = `"use strong";
import { useState } from 'octane';
export function App(props) @{
  const [${tag.split('.')[0]}, _setComponent] = useState(() => props.Component);
  <div>@if (props.show) { <${tag} /> }</div>
}`;
			expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		}
	});

	it('keeps a parent state hook independent of an @for index with the same name', () => {
		const source = `"use strong";
import { useState } from 'octane';
export function App(props) @{
  const [index, _setIndex] = useState(0);
  <ul>@for (const item of props.items; index index; key item.id) { <li>{index as string}</li> }</ul>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it.each([
		'function Child() @{ <span>{count as string}</span> }',
		'function Child() { return <span>{count as string}</span>; }',
		'function Child() { if (props.ready) return <span>{count as string}</span>; return <i />; }',
		'const Child = () => props.ready ? <span>{count as string}</span> : <i />;',
		'const Child = () => { const view = <span>{count as string}</span>; return view; };',
	])('keeps parent state captured by a nested component at its original owner', (child) => {
		const source = `"use strong";
import { useState } from 'octane';
export function App(props) @{
  const [count, _setCount] = useState(0);
  ${child}
  <div>@if (props.show) { <Child /> }</div>
}`;
		const diagnostics = compileToVolarMappings(source, '/src/App.tsrx').diagnostics;
		expect(diagnostics).not.toContainEqual(expect.objectContaining({ code: HOOK_LOCALITY }));
		expect(diagnostics).toContainEqual(
			expect.objectContaining({ code: 'OCTANE_STRONG_NESTED_COMPONENT' }),
		);
	});

	it('recognizes capture events but leaves lowercase native attributes alone', () => {
		const source = `"use strong";
export function App(props) @{
  const handle = () => props.onAction();
  <div>@{ <button onClickCapture={handle}>run</button> }</div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).toThrow(EVENT_HANDLER_LOCALITY);
		expect(() =>
			compile(source.replace('onClickCapture', 'onclick'), '/src/App.tsrx'),
		).not.toThrow();
	});

	it.each([
		{ mode: 'client', dev: true },
		{ mode: 'client', dev: false },
		{ mode: 'server', dev: true },
		{ mode: 'server', dev: false },
	])('enforces nested template locality in $mode compilation with dev=$dev', (options) => {
		const state = `"use strong";
import { useState } from 'octane';
export function App() @{
  const [count, _setCount] = useState(0);
  <div>@{ <span>{count as string}</span> }</div>
}`;
		expect(() => compile(state, '/src/App.tsrx', options)).toThrow(HOOK_LOCALITY);
		const event = `"use strong";
export function App(props) @{
  const handle = () => props.onAction();
  <div>@{ <button onClick={handle}>run</button> }</div>
}`;
		expect(() => compile(event, '/src/App.tsrx', options)).toThrow(EVENT_HANDLER_LOCALITY);
	});
});

describe('Strong mode compiler enforcement', () => {
	it('preserves existing behavior until the compiler or module opts in', () => {
		const source = stateComponent('setCount(count + 1);');

		expect(() => compile(source, '/src/Counter.tsrx')).not.toThrow();
		expect(() => compile(source, '/src/Counter.tsrx', { strong: false } as any)).not.toThrow();
		expect(() => compile(source, '/src/Counter.tsrx', { strong: true } as any)).toThrow(
			RENDER_STATE_UPDATE,
		);
		expect(() => compile(`"use strong";\n${source}`, '/src/Counter.tsrx')).toThrow(
			RENDER_STATE_UPDATE,
		);
		expect(() =>
			compile(`"use strong";\n${source}`, '/src/Counter.tsrx', { strong: false } as any),
		).toThrow(RENDER_STATE_UPDATE);
	});

	it('preserves emitted code for globally opted-in modules without cache-eligible declarations', () => {
		const source = stateComponent('');

		for (const mode of ['client', 'server'] as const) {
			const standard = compile(source, '/src/Counter.tsrx', { mode });
			const strong = compile(source, '/src/Counter.tsrx', { mode, strong: true } as any);

			expect(strong.code).toBe(standard.code);
			expect(strong.diagnostics).toEqual(standard.diagnostics);
		}
	});

	it.each(['client', 'server'] as const)(
		'caches eligible effect inputs under global Strong in %s',
		(mode) => {
			const source = `import { useEffect } from 'octane';
export function App(props) @{
  const input = { label: props.label };
  useEffect(() => props.observe(input));
  <div />
}`;
			const standard = compile(source, '/src/EffectInput.tsrx', { mode });
			const strong = compile(source, '/src/EffectInput.tsrx', { mode, strong: true });
			expect(strong.diagnostics).toEqual([]);
			expect(strong.code).not.toBe(standard.code);
		},
	);

	it('only recognizes the exact module directive prologue', () => {
		const source = stateComponent('setCount(count + 1);');

		expect(() =>
			compile(`/* license */\n"use strict";\n"use strong";\n${source}`, '/src/Counter.tsrx'),
		).toThrow(RENDER_STATE_UPDATE);
		expect(() => compile(`\uFEFF'use strong';\n${source}`, '/src/Counter.tsrx')).toThrow(
			RENDER_STATE_UPDATE,
		);
		expect(() => compile(`"use\\x20strong";\n${source}`, '/src/Counter.tsrx')).not.toThrow();
		expect(() => compile(`"use stronger";\n${source}`, '/src/Counter.tsrx')).not.toThrow();
		expect(() =>
			compile(stateComponent('"use strong"; setCount(count + 1);'), '/src/Counter.tsrx'),
		).toThrow(DIRECTIVE_PLACEMENT);
	});

	it('rejects misplaced top-level Strong directives instead of silently ignoring them', () => {
		const source = `${stateComponent('setCount(count + 1);')}\n"use strong";`;

		expect(() => compile(source, '/src/Counter.tsrx')).toThrow(DIRECTIVE_PLACEMENT);
		expect(() => slotHooks(source, '/src/Counter.ts')).toThrow(DIRECTIVE_PLACEMENT);
		expect(compileToVolarMappings(source, '/src/Counter.tsrx').diagnostics).toContainEqual(
			expect.objectContaining({ code: DIRECTIVE_PLACEMENT, severity: 'error' }),
		);
	});

	it.each([
		[
			'a component body',
			`import { useState } from 'octane';
export function Counter() @{
  "use strong";
  const [count, setCount] = useState(0);
  <button onClick={() => setCount(count + 1)}>{count as string}</button>
}`,
		],
		[
			'a nested function body',
			`export function useLabel() {
  const read = () => {
    'use strong';
    return 'label';
  };
  return read();
}`,
		],
	])('rejects a Strong directive in %s instead of compiling it as compat', (_, source) => {
		expect(() => compile(source, '/src/Counter.tsrx')).toThrow(DIRECTIVE_PLACEMENT);
		expect(() => slotHooks(source, '/src/Counter.ts')).toThrow(DIRECTIVE_PLACEMENT);
		expect(compileToVolarMappings(source, '/src/Counter.tsrx').diagnostics).toContainEqual(
			expect.objectContaining({
				code: DIRECTIVE_PLACEMENT,
				severity: 'error',
				message: expect.stringContaining('whole module'),
			}),
		);
	});

	it.each([
		{ mode: 'client', dev: true },
		{ mode: 'client', dev: false },
		{ mode: 'server', dev: true },
		{ mode: 'server', dev: false },
	])('enforces render purity during $mode compilation with dev=$dev', (options) => {
		const source = `"use strong";\n${stateComponent('setCount(count + 1);')}`;

		expect(() => compile(source, '/src/Counter.tsrx?octane-hydrate=Counter', options)).toThrow(
			RENDER_STATE_UPDATE,
		);
	});

	it.each([
		[
			'aliased state imports',
			`import { useState as state } from 'octane';
       export function App() @{ const [value, update] = state(0); update(value); <div /> }`,
		],
		[
			'namespace state imports',
			`import * as Octane from 'octane';
       export function App() @{ const [value, update] = Octane.useState(0); update(value); <div /> }`,
		],
		[
			'reducer dispatch',
			`import { useReducer } from 'octane';
       export function App() @{ const [value, dispatch] = useReducer((value) => value, 0); dispatch(value); <div /> }`,
		],
		[
			'linked state setters',
			`import { useLinkedState } from 'octane';
       export function App(props) @{ const [value, update] = useLinkedState(props.value, (value) => value); update(value); <div /> }`,
		],
	])('rejects render-phase updates through %s', (_label, source) => {
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(RENDER_STATE_UPDATE);
	});

	it('keeps event handlers, deferred callbacks, and shadowed setters legal', () => {
		const source = `"use strong";
import { useState } from 'octane';
export function App() @{
  const [count, setCount] = useState(0);
  const later = () => setCount(count + 1);
  setTimeout(() => setCount((current) => current + 1), 0);
  Promise.resolve().then(() => setCount((current) => current + 1));
  {
    const setCount = () => {};
    setCount();
  }
  <button onClick={() => setCount(count + 1)}>{count as string}</button>
}`;

		expectOnlyRenderScheduling(source, '/src/App.tsrx');
	});

	it('rejects render updates inside immediately executed functions and useMemo callbacks', () => {
		const immediate = `"use strong";\n${stateComponent('(() => setCount(count + 1))();')}`;
		const memo = `"use strong";\n${stateComponent(
			'useMemo(() => setCount(count + 1), [count]);',
			'useState, useMemo',
		)}`;
		const named = `"use strong";\n${stateComponent(
			'function apply() { setCount(count + 1); } apply();',
		)}`;
		const callback = `"use strong";\n${stateComponent(
			'const apply = () => setCount(count + 1); apply();',
		)}`;

		expect(() => compile(immediate, '/src/App.tsrx')).toThrow(RENDER_STATE_UPDATE);
		expect(() => compile(memo, '/src/App.tsrx')).toThrow(RENDER_STATE_UPDATE);
		expect(() => compile(named, '/src/App.tsrx')).toThrow(RENDER_STATE_UPDATE);
		expect(() => compile(callback, '/src/App.tsrx')).toThrow(RENDER_STATE_UPDATE);
	});

	it.each([
		['sequence-selected setters', '(props.trace, setCount)(count + 1);'],
		['conditional setters', '(props.enabled ? setCount : (value) => value)(count + 1);'],
		['logically selected setters', '(props.update ?? setCount)(count + 1);'],
		[
			'named sequence-selected setters',
			'const selected = (props.trace, setCount); selected(count + 1);',
		],
		[
			'aliased sequence-selected callback bodies',
			'const selected = (props.trace, () => setCount(count + 1)); const alias = selected; alias();',
		],
		[
			'named logical callback choices',
			'const selected = props.update || setCount; selected(count + 1);',
		],
		[
			'sequence-selected state tuple updaters',
			'const tuple = useState(0); (props.trace, tuple[1])(1);',
		],
	])('rejects immediately invoked %s', (_label, setup) => {
		const source = `"use strong";
import { useState } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  ${setup}
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_STATE_UPDATE);
	});

	it('rejects ref writes from immediately invoked selected callback bodies', () => {
		const source = `"use strong";
import { useRef } from 'octane';
export function App(props) @{
  const ref = useRef(0);
  const selected = (props.trace, () => { ref.current = 1; });
  selected();
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_REF_WRITE);
	});

	it.each([
		[
			'named function declarations',
			'function apply() { setCount(count + 1); } useMemo(apply, [count]);',
		],
		[
			'named function expressions',
			'const apply = () => setCount(count + 1); useMemo(apply, [count]);',
		],
		[
			'aliased named callbacks',
			'const apply = () => setCount(count + 1); const calculate = apply; useMemo(calculate, [count]);',
		],
		['state updaters', 'useMemo(setCount, [count]);'],
		['aliased state updaters', 'const update = setCount; useMemo(update, [count]);'],
		[
			'TypeScript-wrapped named callbacks',
			'const apply = () => setCount(count + 1); useMemo((apply as () => void), [count]);',
		],
	])('rejects render updates through useMemo %s', (_label, setup) => {
		const source = `"use strong";\n${stateComponent(setup, 'useState, useMemo')}`;

		expect(() => compile(source, '/src/Counter.tsrx')).toThrow(RENDER_STATE_UPDATE);
	});

	it.each([
		['inline state initializers', 'useState(() => { setCount(count + 1); return count; });'],
		[
			'named state initializers',
			'function initialize() { setCount(count + 1); return count; } useState(initialize);',
		],
		[
			'aliased state initializers',
			'const initialize = () => setCount(count + 1); const initial = initialize; useState(initial);',
		],
		['state updaters passed as initializers', 'useState(setCount);'],
		[
			'state tuple updaters passed as initializers',
			'const tuple = useState(0); useState(tuple[1]);',
		],
		[
			'inline linked-state reconcilers',
			'useLinkedState(count, (value) => { setCount(value + 1); return value; });',
		],
		[
			'named linked-state reconcilers',
			'function reconcile(value) { setCount(value + 1); return value; } useLinkedState(count, reconcile);',
		],
		[
			'aliased linked-state reconcilers',
			'const reconcile = (value) => setCount(value); const calculate = reconcile; useLinkedState(count, calculate);',
		],
		['state updaters passed as linked-state reconcilers', 'useLinkedState(count, setCount);'],
		[
			'inline source comparators',
			'useLinkedState(count, (value) => value, { sourceEqual: (previous, next) => { setCount(next); return previous === next; } });',
		],
		[
			'inline value comparators',
			'useLinkedState(count, (value) => value, { valueEqual: (previous, next) => { setCount(next); return previous === next; } });',
		],
		[
			'named source comparators',
			'function compare(previous, next) { setCount(next); return previous === next; } useLinkedState(count, (value) => value, { sourceEqual: compare });',
		],
		[
			'aliased value comparators',
			'const compare = (previous, next) => setCount(next); const equal = compare; useLinkedState(count, (value) => value, { valueEqual: equal });',
		],
		[
			'state updaters passed as source comparators',
			'useLinkedState(count, (value) => value, { sourceEqual: setCount });',
		],
		[
			'source comparator methods',
			'useLinkedState(count, (value) => value, { sourceEqual(previous, next) { setCount(next); return previous === next; } });',
		],
		[
			'wrapped computed comparator names',
			"useLinkedState(count, (value) => value, { ['valueEqual' as const]: (previous, next) => { setCount(next); return previous === next; } });",
		],
		[
			'named comparator options',
			'const options = { sourceEqual: (previous, next) => { setCount(next); return previous === next; } }; useLinkedState(count, (value) => value, options);',
		],
		[
			'aliased comparator options',
			'const options = { valueEqual: (previous, next) => { setCount(next); return previous === next; } }; const comparisons = options; useLinkedState(count, (value) => value, comparisons);',
		],
	])('rejects render updates from %s', (_label, setup) => {
		const source = `"use strong";\n${stateComponent(setup, 'useState, useLinkedState')}`;

		expect(() => compile(source, '/src/Counter.tsrx')).toThrow(RENDER_STATE_UPDATE);
	});

	it.each([
		[
			'inline options spreads',
			'useLinkedState(count, (value) => value, { ...{ sourceEqual: (previous, next) => { setCount(next); return previous === next; } } });',
		],
		[
			'named options spreads',
			'const options = { valueEqual: (previous, next) => { setCount(next); return previous === next; } }; useLinkedState(count, (value) => value, { ...options });',
		],
		[
			'aliased and nested options spreads',
			'const compare = (previous, next) => { setCount(next); return previous === next; }; const options = { sourceEqual: compare }; const alias = options; const spread = { ...alias }; useLinkedState(count, (value) => value, { ...spread });',
		],
		[
			'options spreads overriding an earlier comparator',
			'const options = { sourceEqual: setCount }; useLinkedState(count, (value) => value, { sourceEqual: Object.is, ...options });',
		],
		[
			'inline conditional linked-state reconcilers',
			'useLinkedState(count, count > 0 ? (value) => value : (value) => { setCount(value); return value; });',
		],
		[
			'named conditional linked-state reconcilers',
			'const reconcile = count > 0 ? (value) => { setCount(value); return value; } : (value) => value; useLinkedState(count, reconcile);',
		],
		[
			'aliased conditional linked-state reconcilers',
			'const reconcile = (value) => { setCount(value); return value; }; const selected = count > 0 ? Object.is : reconcile; const alias = selected; useLinkedState(count, alias);',
		],
		[
			'conditional state initializers',
			'useState(count > 0 ? () => count : () => setCount(count + 1));',
		],
		[
			'inline conditional linked-state comparators',
			'useLinkedState(count, (value) => value, { sourceEqual: count > 0 ? Object.is : (previous, next) => { setCount(next); return previous === next; } });',
		],
		[
			'named conditional linked-state comparators',
			'const compare = count > 0 ? Object.is : (previous, next) => { setCount(next); return previous === next; }; useLinkedState(count, (value) => value, { valueEqual: compare });',
		],
		[
			'conditional linked-state options',
			'useLinkedState(count, (value) => value, count > 0 ? { sourceEqual: Object.is } : { sourceEqual: setCount });',
		],
		[
			'named conditional linked-state options',
			'const options = count > 0 ? { valueEqual: Object.is } : { valueEqual: setCount }; useLinkedState(count, (value) => value, options);',
		],
		[
			'conditional linked-state option spreads',
			'const options = count > 0 ? { sourceEqual: Object.is } : { sourceEqual: setCount }; useLinkedState(count, (value) => value, { ...options });',
		],
		[
			'named computed source comparators',
			"const key = 'sourceEqual'; useLinkedState(count, (value) => value, { [key]: setCount });",
		],
		[
			'aliased computed value comparators',
			"const key = 'valueEqual' as const; const alias = key; useLinkedState(count, (value) => value, { [alias]: setCount });",
		],
		[
			'computed template-literal comparators',
			'useLinkedState(count, (value) => value, { [`sourceEqual`]: setCount });',
		],
	])('rejects render updates hidden by %s', (_label, setup) => {
		const source = `"use strong";\n${stateComponent(setup, 'useState, useLinkedState')}`;

		expect(() => compile(source, '/src/Counter.tsrx')).toThrow(RENDER_STATE_UPDATE);
	});

	it.each([
		[
			'lazy state initializers',
			'const tuple = useState(0); const update = tuple[1]; useState(update);',
		],
		[
			'chained setter aliases',
			'const tuple = useState(0); const update = tuple[1]; const alias = update; useState(alias);',
		],
		[
			'TypeScript-wrapped tuple indexes',
			'const tuple = useState(0); const update = tuple[1 as const]; useState(update);',
		],
		[
			'immutable numeric tuple indexes',
			'const tuple = useState(0); const index = 1; const update = tuple[index]; useState(update);',
		],
		[
			'immutable string tuple indexes',
			'const tuple = useState(0); const index = "1"; const update = tuple[index]; useState(update);',
		],
		[
			'immutable template tuple indexes',
			'const tuple = useState(0); const index = `1`; const update = tuple[index]; useState(update);',
		],
		[
			'immutable concatenated tuple indexes',
			'const tuple = useState(0); const index = "" + "1"; const update = tuple[index]; useState(update);',
		],
		[
			'aliased concatenated tuple index fragments',
			'const tuple = useState(0); const fragment = "" + ""; const index = fragment + "1"; const update = tuple[index]; useState(update);',
		],
		[
			'immutable numeric addition tuple indexes',
			'const tuple = useState(0); const index = 0 + 1; const update = tuple[index]; useState(update);',
		],
		[
			'immutable unary numeric tuple indexes',
			'const tuple = useState(0); const index = +1; const update = tuple[index]; useState(update);',
		],
		[
			'immutable boolean-coerced tuple indexes',
			'const tuple = useState(0); const enabled = !false; const index = +enabled; const update = tuple[index]; useState(update);',
		],
		[
			'immutable mixed string and numeric tuple indexes',
			'const tuple = useState(0); const index = "" + 1; const update = tuple[index]; useState(update);',
		],
		[
			'sequence-selected concatenated tuple indexes',
			'const tuple = useState(0); const index = (props.trace, "" + "1"); const update = tuple[index]; useState(update);',
		],
		[
			'conditionally selected concatenated tuple indexes',
			'const tuple = useState(0); const index = true ? "" + "1" : "0"; const update = tuple[index]; useState(update);',
		],
		[
			'logically selected concatenated tuple indexes',
			'const tuple = useState(0); const index = "" || ("" + "1"); const update = tuple[index]; useState(update);',
		],
		[
			'inline template tuple indexes',
			'const tuple = useState(0); const update = tuple[`1`]; useState(update);',
		],
		[
			'object-pattern tuple setter aliases',
			'const tuple = useState(0); const { 1: update } = tuple; useState(update);',
		],
		[
			'computed object-pattern tuple setter aliases',
			'const tuple = useState(0); const index = 1; const { [index]: update } = tuple; useState(update);',
		],
		[
			'computed concatenated object-pattern tuple setter aliases',
			'const tuple = useState(0); const index = "" + "1"; const { [index]: update } = tuple; useState(update);',
		],
		[
			'TypeScript-wrapped setter aliases',
			'const tuple = useState(0); const update = tuple[1] as (value: number) => void; useState(update);',
		],
		[
			'direct setter invocation',
			'const tuple = useState(0); const update = tuple[1]; update(count + 1);',
		],
		[
			'lazy reducer initializers',
			'const tuple = useState(0); const update = tuple[1]; useReducer((value) => value, count, update);',
		],
		[
			'linked-state reconcilers',
			'const tuple = useState(0); const update = tuple[1]; useLinkedState(count, update);',
		],
		[
			'linked-state comparators',
			'const tuple = useState(0); const update = tuple[1]; useLinkedState(count, (value) => value, { sourceEqual: update });',
		],
		[
			'reducer dispatch aliases',
			'const tuple = useReducer((value) => value, 0); const update = tuple[1]; useState(update);',
		],
		[
			'linked-state setter aliases',
			'const tuple = useLinkedState(count, (value) => value); const update = tuple[1]; useState(update);',
		],
	])('rejects render updates through aliased tuple setters in %s', (_label, setup) => {
		const source = `"use strong";
import { useLinkedState, useReducer, useState } from 'octane';
export function App(props) @{
  const [count] = useState(0);
  ${setup}
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_STATE_UPDATE);
	});

	it.each([
		[
			'named template source comparator keys',
			'const key = `sourceEqual`; useLinkedState(count, (value) => value, { [key]: setCount });',
		],
		[
			'named template value comparator keys',
			'const key = `valueEqual`; useLinkedState(count, (value) => value, { [key]: setCount });',
		],
		[
			'aliased template comparator keys',
			'const key = `sourceEqual`; const alias = key; useLinkedState(count, (value) => value, { [alias]: setCount });',
		],
		[
			'TypeScript-wrapped template comparator keys',
			'const key = `valueEqual` as const; useLinkedState(count, (value) => value, { [key]: setCount });',
		],
		[
			'statically concatenated comparator keys',
			'const key = "source" + "Equal"; useLinkedState(count, (value) => value, { [key]: setCount });',
		],
		[
			'aliased concatenated source comparator fragments',
			'const prefix = "sou" + "rce"; const key = prefix + "Equal"; useLinkedState(count, (value) => value, { [key]: setCount });',
		],
		[
			'aliased concatenated value comparator fragments',
			'const suffix = "Equ" + "al"; const key = "value" + suffix; useLinkedState(count, (value) => value, { [key]: setCount });',
		],
		[
			'chained concatenated comparator fragments',
			'const first = "so" + "u"; const second = first + "rce"; const key = `${second}Equal`; useLinkedState(count, (value) => value, { [key]: setCount });',
		],
		[
			'sequence-selected concatenated comparator fragments',
			'const prefix = (props.trace, "sou" + "rce"); const key = `${prefix}Equal`; useLinkedState(count, (value) => value, { [key]: setCount });',
		],
		[
			'conditionally selected concatenated comparator fragments',
			'const prefix = true ? "sou" + "rce" : "other"; const key = prefix + "Equal"; useLinkedState(count, (value) => value, { [key]: setCount });',
		],
		[
			'logically selected concatenated comparator fragments',
			'const prefix = null ?? ("sou" + "rce"); const key = prefix + "Equal"; useLinkedState(count, (value) => value, { [key]: setCount });',
		],
		[
			'falsy concatenated comparator selection flags',
			'const disabled = "" + ""; const key = disabled ? "other" : "valueEqual"; useLinkedState(count, (value) => value, { [key]: setCount });',
		],
		[
			'inline statically concatenated comparator keys',
			'useLinkedState(count, (value) => value, { ["value" + "Equal"]: setCount });',
		],
		[
			'statically interpolated comparator keys',
			'const key = `source${"Equal"}`; useLinkedState(count, (value) => value, { [key]: setCount });',
		],
		[
			'sequence-selected comparator keys',
			'const key = (props.trace, "sourceEqual"); useLinkedState(count, (value) => value, { [key]: setCount });',
		],
		[
			'known conditional comparator keys',
			'const key = true ? "valueEqual" : "other"; useLinkedState(count, (value) => value, { [key]: setCount });',
		],
		[
			'known logical comparator keys',
			'const key = null ?? "sourceEqual"; useLinkedState(count, (value) => value, { [key]: setCount });',
		],
		[
			'template-keyed spread comparators',
			'const key = `sourceEqual`; const options = { [key]: setCount }; useLinkedState(count, (value) => value, { ...options });',
		],
		[
			'fragment-keyed spread comparators',
			'const prefix = "sou" + "rce"; const key = `${prefix}Equal`; const options = { [key]: setCount }; useLinkedState(count, (value) => value, { ...options });',
		],
		[
			'template-keyed aliased tuple comparators',
			'const tuple = useState(0); const update = tuple[1]; const key = `valueEqual`; useLinkedState(count, (value) => value, { [key]: update });',
		],
	])('rejects render updates hidden by %s', (_label, setup) => {
		const source = `"use strong";
import { useLinkedState, useState } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  ${setup}
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_STATE_UPDATE);
	});

	it.each([
		['nullish state initializers', 'useState(props.initialize ?? (() => setCount(count + 1)));'],
		['logical OR state initializers', 'useState(props.initialize || (() => setCount(count + 1)));'],
		['logical AND state initializers', 'useState(props.enabled && (() => setCount(count + 1)));'],
		[
			'named and aliased nullish state initializers',
			'const fallback = () => setCount(count + 1); const initialize = props.initialize ?? fallback; const alias = initialize; useState(alias);',
		],
		[
			'logical reducer initializers',
			'useReducer((value) => value, count, props.initialize ?? setCount);',
		],
		['logical memo callbacks', 'useMemo(props.calculate || (() => setCount(count + 1)), [count]);'],
		['nullish linked-state reconcilers', 'useLinkedState(count, props.reconcile ?? setCount);'],
		[
			'named and aliased logical OR reconcilers',
			'const reconcile = props.reconcile || setCount; const alias = reconcile; useLinkedState(count, alias);',
		],
		['logical AND linked-state reconcilers', 'useLinkedState(count, props.enabled && setCount);'],
		[
			'nested logical and conditional reconcilers',
			'const reconcile = props.reconcile ?? (props.enabled ? Object.is : setCount); useLinkedState(count, reconcile);',
		],
		[
			'nullish source comparators',
			'useLinkedState(count, (value) => value, { sourceEqual: props.compare ?? setCount });',
		],
		[
			'named and aliased logical OR value comparators',
			'const compare = props.compare || setCount; const alias = compare; useLinkedState(count, (value) => value, { valueEqual: alias });',
		],
		[
			'logical AND source comparators',
			'useLinkedState(count, (value) => value, { sourceEqual: props.enabled && setCount });',
		],
		[
			'nullish linked-state options',
			'useLinkedState(count, (value) => value, props.options ?? { sourceEqual: setCount });',
		],
		[
			'named and aliased logical OR linked-state options',
			'const options = props.options || { valueEqual: setCount }; const alias = options; useLinkedState(count, (value) => value, alias);',
		],
		[
			'nullable logical linked-state option aliases',
			'const maybe = props.enabled && { sourceEqual: Object.is }; const options = maybe || { sourceEqual: setCount }; useLinkedState(count, (value) => value, options);',
		],
		[
			'nullable conditional linked-state option aliases',
			'const maybe = props.enabled ? { sourceEqual: Object.is } : null; const options = maybe ?? { sourceEqual: setCount }; useLinkedState(count, (value) => value, options);',
		],
		[
			'nullable linked-state option alias spreads',
			'const maybe = props.enabled ? { sourceEqual: Object.is } : null; useLinkedState(count, (value) => value, { ...(maybe || { sourceEqual: setCount }) });',
		],
		[
			'logical AND linked-state options',
			'useLinkedState(count, (value) => value, props.enabled && { sourceEqual: setCount });',
		],
		[
			'nullish linked-state option spreads',
			'useLinkedState(count, (value) => value, { ...(props.options ?? { sourceEqual: setCount }) });',
		],
		[
			'logical AND linked-state option spreads',
			'useLinkedState(count, (value) => value, { ...(props.enabled && { valueEqual: setCount }) });',
		],
		[
			'nested logical linked-state options',
			'const options = props.options ?? (props.enabled && { sourceEqual: setCount }); useLinkedState(count, (value) => value, { ...options });',
		],
		[
			'conditionally overridden earlier comparators',
			'useLinkedState(count, (value) => value, { sourceEqual: setCount, ...(props.enabled && { sourceEqual: Object.is }) });',
		],
		[
			'logical state-tuple updater fallbacks',
			'const tuple = useState(0); useState(props.initialize ?? tuple[1]);',
		],
	])('rejects render updates hidden by logical %s', (_label, setup) => {
		const source = `"use strong";
import { useLinkedState, useMemo, useReducer, useState } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  ${setup}
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_STATE_UPDATE);
	});

	it.each([
		['state initializer values', 'useState((props.trace, setCount));'],
		['inline state initializer callbacks', 'useState((props.trace, () => setCount(count + 1)));'],
		[
			'named and aliased state initializers',
			'const initialize = (props.trace, setCount); const alias = initialize; useState(alias);',
		],
		['nested state initializer sequences', 'useState((props.first, (props.second, setCount)));'],
		['reducer initializers', 'useReducer((value) => value, count, (props.trace, setCount));'],
		['memo callbacks', 'useMemo((props.trace, setCount), [count]);'],
		['linked-state reconcilers', 'useLinkedState(count, (props.trace, setCount));'],
		[
			'source comparators',
			'useLinkedState(count, (value) => value, { sourceEqual: (props.trace, setCount) });',
		],
		[
			'named value comparators',
			'const compare = (props.trace, setCount); useLinkedState(count, (value) => value, { valueEqual: compare });',
		],
		[
			'linked-state options',
			'useLinkedState(count, (value) => value, (props.trace, { sourceEqual: setCount }));',
		],
		[
			'named and aliased linked-state options',
			'const options = (props.trace, { valueEqual: setCount }); const alias = options; useLinkedState(count, (value) => value, alias);',
		],
		[
			'linked-state option spreads',
			'useLinkedState(count, (value) => value, { ...(props.trace, { sourceEqual: setCount }) });',
		],
		[
			'nested logical linked-state options',
			'useLinkedState(count, (value) => value, props.options ?? (props.trace, { valueEqual: setCount }));',
		],
		[
			'state-tuple updater results',
			'const tuple = useState(0); useState((props.trace, tuple[1]));',
		],
		['immediately executed earlier operands', 'useState((setCount(count + 1), () => count));'],
	])('rejects render updates from sequence-selected %s', (_label, setup) => {
		const source = `"use strong";
import { useLinkedState, useMemo, useReducer, useState } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  ${setup}
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_STATE_UPDATE);
	});

	it.each([
		[
			'inline reducer initializers',
			'useReducer((value) => value, count, () => { setCount(count + 1); return count; });',
		],
		[
			'named reducer initializers',
			'const initialize = () => setCount(count + 1); useReducer((value) => value, count, initialize);',
		],
		[
			'conditional reducer initializers',
			'useReducer((value) => value, count, count > 0 ? () => count : setCount);',
		],
	])('rejects render updates from lazy %s', (_label, setup) => {
		const source = `"use strong";\n${stateComponent(setup, 'useState, useReducer')}`;

		expect(() => compile(source, '/src/Counter.tsrx')).toThrow(RENDER_STATE_UPDATE);
	});

	it.each([
		['state initializers', 'useState(() => { ref.current = 1; return 0; });'],
		[
			'linked-state reconcilers',
			'useLinkedState(0, (value) => { ref.current = value; return value; });',
		],
		[
			'source comparators',
			'useLinkedState(0, (value) => value, { sourceEqual: (previous, next) => { ref.current = next; return previous === next; } });',
		],
		[
			'value comparator methods',
			'useLinkedState(0, (value) => value, { valueEqual(previous, next) { ref.current = next; return previous === next; } });',
		],
		[
			'aliased named comparators',
			'const compare = (previous, next) => { ref.current = next; return previous === next; }; const equal = compare; useLinkedState(0, (value) => value, { sourceEqual: equal });',
		],
		[
			'named comparator options',
			'const options = { valueEqual: (previous, next) => { ref.current = next; return previous === next; } }; useLinkedState(0, (value) => value, options);',
		],
		[
			'spread comparator options',
			'const options = { sourceEqual: (previous, next) => { ref.current = next; return previous === next; } }; useLinkedState(0, (value) => value, { ...options });',
		],
		[
			'conditional reconcilers',
			'useLinkedState(0, props.enabled ? (value) => value : (value) => { ref.current = value; return value; });',
		],
		[
			'named computed comparators',
			"const key = 'valueEqual'; useLinkedState(0, (value) => value, { [key]: (previous, next) => { ref.current = next; return previous === next; } });",
		],
		[
			'lazy reducer initializers',
			'useReducer((value) => value, 0, () => { ref.current = 1; return 0; });',
		],
	])('rejects render-time ref writes from %s', (_label, setup) => {
		const source = `"use strong";
import { useLinkedState, useReducer, useRef, useState } from 'octane';
export function App(props) @{
  const ref = useRef(0);
  ${setup}
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_REF_WRITE);
	});

	it.each([
		[
			'nullish state initializers',
			'useState(props.initialize ?? (() => { ref.current = 1; return 0; }));',
		],
		[
			'logical OR linked-state reconcilers',
			'useLinkedState(0, props.reconcile || ((value) => { ref.current = value; return value; }));',
		],
		[
			'logical AND linked-state comparators',
			'useLinkedState(0, (value) => value, { valueEqual: props.enabled && ((previous, next) => { ref.current = next; return previous === next; }) });',
		],
		[
			'named logical linked-state option spreads',
			'const options = props.options ?? { sourceEqual: (previous, next) => { ref.current = next; return previous === next; } }; useLinkedState(0, (value) => value, { ...options });',
		],
		[
			'logical reducer initializers',
			'useReducer((value) => value, 0, props.initialize || (() => { ref.current = 1; return 0; }));',
		],
	])('rejects render-time ref writes hidden by logical %s', (_label, setup) => {
		const source = `"use strong";
import { useLinkedState, useReducer, useRef, useState } from 'octane';
export function App(props) @{
  const ref = useRef(0);
  ${setup}
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_REF_WRITE);
	});

	it.each([
		[
			'state initializer callbacks',
			'useState((props.trace, () => { ref.current = 1; return 0; }));',
		],
		[
			'linked-state reconciler callbacks',
			'useLinkedState(0, (props.trace, (value) => { ref.current = value; return value; }));',
		],
		[
			'named linked-state option spreads',
			'const options = (props.trace, { sourceEqual: (previous, next) => { ref.current = next; return previous === next; } }); useLinkedState(0, (value) => value, { ...options });',
		],
		['immediately executed earlier operands', 'useState((ref.current = 1, () => 0));'],
	])('rejects ref writes from sequence-selected %s', (_label, setup) => {
		const source = `"use strong";
import { useLinkedState, useRef, useState } from 'octane';
export function App(props) @{
  const ref = useRef(0);
  ${setup}
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_REF_WRITE);
	});

	it('rejects ref writes from aliased template comparator keys', () => {
		const source = `"use strong";
import { useLinkedState, useRef } from 'octane';
export function App(props) @{
  const ref = useRef(0);
  const key = \`sourceEqual\`;
  const alias = key;
  useLinkedState(props.value, (value) => value, {
    [alias]: (previous, next) => { ref.current = next; return previous === next; },
  });
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_REF_WRITE);
	});

	it('rejects ref writes from aliased concatenated comparator fragments', () => {
		const source = `"use strong";
import { useLinkedState, useRef } from 'octane';
export function App(props) @{
  const ref = useRef(0);
  const prefix = "sou" + "rce";
  const key = \`\${prefix}Equal\`;
  useLinkedState(props.value, (value) => value, {
    [key]: (previous, next) => { ref.current = next; return previous === next; },
  });
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_REF_WRITE);
	});

	it.each([
		[
			'aliased state imports',
			`import { useState as state } from 'octane';
export function App() @{ const [, update] = state(0); state(() => update(1)); <div /> }`,
		],
		[
			'aliased linked-state imports',
			`import { useLinkedState as linked, useState } from 'octane';
export function App() @{ const [, update] = useState(0); linked(0, () => update(1)); <div /> }`,
		],
		[
			'namespace state imports',
			`import * as Octane from 'octane';
export function App() @{ const [, update] = Octane.useState(0); Octane.useState(() => update(1)); <div /> }`,
		],
		[
			'namespace linked-state imports',
			`import * as Octane from 'octane';
export function App() @{ const [, update] = Octane.useState(0); Octane.useLinkedState(0, (value) => value, { valueEqual: update }); <div /> }`,
		],
		[
			'wrapped namespace linked-state properties',
			`import * as Octane from 'octane';
export function App() @{ const [, update] = Octane.useState(0); Octane['useLinkedState' as const](0, update); <div /> }`,
		],
	])('tracks synchronous state callbacks through %s', (_label, source) => {
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(RENDER_STATE_UPDATE);
	});

	it.each([
		{ mode: 'client', dev: true },
		{ mode: 'client', dev: false },
		{ mode: 'server', dev: true },
		{ mode: 'server', dev: false },
	])('rejects linked comparator writes during $mode compilation with dev=$dev', (options) => {
		const source = `"use strong";\n${stateComponent(
			'useLinkedState(count, (value) => value, { sourceEqual: () => setCount(count + 1) });',
			'useState, useLinkedState',
		)}`;

		expect(() => compile(source, '/src/Counter.tsrx?octane-hydrate=Counter', options)).toThrow(
			RENDER_STATE_UPDATE,
		);
	});

	it('keeps synchronous state callbacks compatible when Strong mode is disabled', () => {
		const source = stateComponent(
			'useState(count > 0 ? () => count : setCount); useReducer((value) => value, count, setCount); useLinkedState(count, count > 0 ? (value) => value : setCount, { ...{ sourceEqual: setCount } });',
			'useState, useReducer, useLinkedState',
		);

		expect(() => compile(source, '/src/Counter.tsrx')).not.toThrow();
		expect(() => compile(source, '/src/Counter.tsrx', { strong: false } as any)).not.toThrow();
	});

	it('keeps deferred and unknown callbacks inside state initializers and linked options legal', () => {
		const source = `"use strong";
import { useLinkedState, useRef, useState } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  const ref = useRef(0);
  useState(() => () => setCount(count + 1));
  const reconcile = (value) => {
    setTimeout(() => setCount(value + 1), 0);
    return value;
  };
  const compare = (previous, next) => {
    queueMicrotask(() => { ref.current = next; });
    return previous === next;
  };
  useLinkedState(count, reconcile, {
    sourceEqual: compare,
    valueEqual: props.compare,
    onSettled: () => setCount(count + 1),
  });
  <div />
}`;

		expectOnlyRenderScheduling(source, '/src/App.tsrx');
	});

	it('keeps overridden, deferred, dynamic, and unrelated linked-state comparators legal', () => {
		const source = `"use strong";
import { useLinkedState, useReducer, useState } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  const later = (value) => { setTimeout(() => setCount(value), 0); return value; };
  const unsafe = (value) => setCount(value);
  const overridden = { sourceEqual: unsafe };
  const dynamicKey = props.comparatorName;
  useReducer((value) => value, count, count > 0 ? later : props.initialize);
  useLinkedState(count, count > 0 ? later : props.reconcile, {
    ...overridden,
    sourceEqual: Object.is,
    [dynamicKey]: unsafe,
    valueEqual: count > 0 ? Object.is : props.compare,
    onSettled: unsafe,
  });
  <div />
}`;

		expectOnlyRenderScheduling(source, '/src/App.tsrx');
	});

	it('keeps unreachable, overridden, deferred, and dynamic logical callbacks legal', () => {
		const source = `"use strong";
import { useLinkedState, useMemo, useState } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  const unsafe = (value) => setCount(value);
  const safe = (value) => value;
  const knownOptions = { sourceEqual: Object.is };
  useState(false && unsafe);
  useState(safe || unsafe);
  useState((() => count) ?? unsafe);
  (safe || unsafe)(count);
  useLinkedState(count, props.reconcile ?? safe, {
    ...(props.options ?? { sourceEqual: unsafe }),
    sourceEqual: Object.is,
    valueEqual: props.compare && safe,
    [props.comparatorName]: unsafe,
    onSettled: props.onSettled || unsafe,
  });
  useLinkedState(count, safe, knownOptions || { sourceEqual: unsafe });
  useLinkedState(count, safe, false && { sourceEqual: unsafe });
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it.each([
		['immutable false aliases', 'const disabled = false; useState(disabled && setCount);'],
		[
			'chained immutable false aliases',
			'const disabled = false; const alias = disabled; useState(alias && setCount);',
		],
		['immutable true aliases', 'const enabled = true; useState(enabled || setCount);'],
		['immutable null aliases', 'const missing = null; useState(missing && setCount);'],
		['immutable undefined aliases', 'const missing = undefined; useState(missing && setCount);'],
		['immutable empty-string aliases', "const empty = ''; useState(empty && setCount);"],
		['immutable numeric aliases', 'const zero = 0; useState(zero && setCount);'],
		[
			'immutable object aliases',
			'const value = {}; useState(value ?? setCount); useState(value || setCount);',
		],
		['immutable array aliases', 'const value = []; useState(value || setCount);'],
		[
			'nested non-null callback choices',
			'const safe = (value) => value; useState((safe ?? setCount) || setCount);',
		],
		[
			'conditional callbacks on logical AND left operands',
			'const selected = props.enabled ? setCount : false; useState(selected && (() => count));',
		],
		[
			'inline callbacks on logical AND left operands',
			'useState((props.enabled ? setCount : false) && (() => count));',
		],
		[
			'nested callbacks on logical AND left operands',
			'useState((props.enabled && setCount) && (() => count));',
		],
		[
			'comparator choices on logical AND left operands',
			'useLinkedState(count, (value) => value, { sourceEqual: (props.enabled ? setCount : false) && Object.is });',
		],
		[
			'option choices on logical AND left operands',
			'const selected = props.enabled ? { sourceEqual: setCount } : false; useLinkedState(count, (value) => value, selected && { sourceEqual: Object.is });',
		],
		[
			'spread option choices on logical AND left operands',
			'const selected = props.enabled ? { sourceEqual: setCount } : false; useLinkedState(count, (value) => value, { ...(selected && { sourceEqual: Object.is }) });',
		],
		[
			'ref-writing callbacks behind immutable false aliases',
			'const disabled = false; useState(disabled && (() => { ref.current = 1; return 0; }));',
		],
	])('accepts logically unreachable synchronous callbacks from %s', (_label, setup) => {
		const source = `"use strong";
import { useLinkedState, useRef, useState } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  const ref = useRef(0);
  ${setup}
  <div>{count as string}</div>
}`;

		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it.each([
		['known true state initializers', 'useState(true ? () => count : setCount);'],
		['known false state initializers', 'useState(false ? setCount : () => count);'],
		[
			'aliased immutable conditional flags',
			'const enabled = true; const active = enabled; useState(active ? () => count : setCount);',
		],
		[
			'nested immutable conditional flags',
			'const disabled = false; useState(disabled ? setCount : (true ? () => count : setCount));',
		],
		[
			'known conditional linked-state reconcilers',
			'const enabled = true; useLinkedState(count, enabled ? (value) => value : setCount);',
		],
		[
			'known conditional linked-state comparators',
			'useLinkedState(count, (value) => value, { valueEqual: false ? setCount : Object.is });',
		],
		[
			'known conditional linked-state options',
			'const enabled = true; useLinkedState(count, (value) => value, enabled ? { sourceEqual: Object.is } : { sourceEqual: setCount });',
		],
		[
			'named known conditional linked-state options',
			'const disabled = false; const options = disabled ? { sourceEqual: setCount } : { sourceEqual: Object.is }; useLinkedState(count, (value) => value, options);',
		],
		[
			'known conditional spread overrides',
			'const enabled = true; useLinkedState(count, (value) => value, { sourceEqual: setCount, ...(enabled ? { sourceEqual: Object.is } : { sourceEqual: setCount }) });',
		],
		['discarded earlier callback identities', 'useState((setCount, () => count));'],
		[
			'discarded earlier comparator options',
			'useLinkedState(count, (value) => value, ({ sourceEqual: setCount }, { sourceEqual: Object.is }));',
		],
		[
			'false sequence-result aliases',
			'const disabled = (props.trace, false); useState(disabled && setCount);',
		],
	])('accepts unreachable sequence and conditional callbacks from %s', (_label, setup) => {
		const source = `"use strong";
import { useLinkedState, useState } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  ${setup}
  <div>{count as string}</div>
}`;

		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('keeps mutable tuple aliases and dynamic or overridden template comparator keys legal', () => {
		const source = `"use strong";
import { useLinkedState, useState } from 'octane';
export function App(props) @{
  const tuple = useState(0);
  let mutable = tuple[1];
  mutable = (value) => value;
  useState(mutable);
  let mutableIndex = 1;
  mutableIndex = props.index;
  const dynamicUpdate = tuple[mutableIndex];
  useState(dynamicUpdate);
  const unrelated = \`onSettled\`;
  const dynamic = \`\${props.prefix}Equal\`;
  const known = \`sourceEqual\`;
  useLinkedState(tuple[0], (value) => value, {
    [unrelated]: tuple[1],
    [dynamic]: tuple[1],
    [known]: tuple[1],
    sourceEqual: Object.is,
  });
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('keeps computed primitive truthiness, overrides, and dynamic fragments precise', () => {
		const source = `"use strong";
import { useLinkedState, useState } from 'octane';
export function App(props) @{
  const tuple = useState(0);
  const empty = "" + "";
  const truthy = "x" + "";
  const negativeZero = -0;
  useState(empty && tuple[1]);
  useState(negativeZero && tuple[1]);
  useState(truthy || tuple[1]);
  useState(("x" + "") ? (() => 0) : tuple[1]);
  let mutable = "sou" + "rce";
  mutable = props.prefix;
  const dynamic = props.prefix + "Equal";
  const prefix = "sou" + "rce";
  const known = prefix + "Equal";
  useLinkedState(tuple[0], (value) => value, {
    [mutable + "Equal"]: tuple[1],
    [dynamic]: tuple[1],
    [known]: tuple[1],
    sourceEqual: Object.is,
  });
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it.each([
		['falsy immutable OR aliases', 'const disabled = false; useState(disabled || setCount);'],
		['nullish immutable fallback aliases', 'const missing = null; useState(missing ?? setCount);'],
		['truthy immutable AND aliases', 'const enabled = true; useState(enabled && setCount);'],
		[
			'mutable aliases',
			'let disabled = false; disabled = props.enabled; useState(disabled && setCount);',
		],
	])('continues rejecting reachable callbacks behind %s', (_label, setup) => {
		const source = `"use strong";
import { useState } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  ${setup}
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_STATE_UPDATE);
	});

	it('reports logical callback violations in TypeScript and editor diagnostics', () => {
		const source = `"use strong";
import { useMemo, useState } from 'octane';
export function useValue(value, calculate) {
  const [, update] = useState(0);
  return useMemo(calculate || update, [value]);
}`;
		const editorSource = `"use strong";
import { useLinkedState, useRef } from 'octane';
export function App(props) @{
  const ref = useRef(0);
  useLinkedState(props.value, (value) => value, props.options ?? {
    valueEqual: props.compare || ((previous, next) => {
      ref.current = next;
      return previous === next;
    }),
  });
  <div />
}`;
		const diagnostics = compileToVolarMappings(editorSource, '/src/App.tsrx');

		expect(() => slotHooks(source, '/src/useValue.ts')).toThrow(RENDER_STATE_UPDATE);
		expect(diagnostics.diagnostics).toContainEqual(
			expect.objectContaining({ code: RENDER_REF_WRITE, severity: 'error' }),
		);
		expect(diagnostics.errors).toContainEqual(
			expect.objectContaining({ code: RENDER_REF_WRITE, type: 'usage' }),
		);
	});

	it('reports spread and conditional callback violations in TypeScript and editor diagnostics', () => {
		const source = `"use strong";
import { useLinkedState, useState } from 'octane';
export function useValue(value) {
  const [, update] = useState(0);
  const options = { sourceEqual: update };
  return useLinkedState(value, (next) => next, { ...options });
}`;
		const editorSource = `"use strong";
import { useLinkedState, useRef } from 'octane';
export function App(props) @{
  const ref = useRef(0);
  const key = 'valueEqual';
  useLinkedState(props.value, (value) => value, {
    [key]: props.value ? Object.is : (previous, next) => { ref.current = next; return previous === next; },
  });
  <div />
}`;
		const diagnostics = compileToVolarMappings(editorSource, '/src/App.tsrx');

		expect(() => slotHooks(source, '/src/useValue.ts')).toThrow(RENDER_STATE_UPDATE);
		expect(diagnostics.diagnostics).toContainEqual(
			expect.objectContaining({ code: RENDER_REF_WRITE, severity: 'error' }),
		);
		expect(diagnostics.errors).toContainEqual(
			expect.objectContaining({ code: RENDER_REF_WRITE, type: 'usage' }),
		);
	});

	it('reports synchronous linked-state callback violations in plain TypeScript and editor diagnostics', () => {
		const source = `"use strong";
import { useLinkedState, useRef, useState } from 'octane';
export function useValue(value) {
  const [, update] = useState(0);
  return useLinkedState(value, () => update(value));
}`;
		const editorSource = `"use strong";
import { useLinkedState, useRef } from 'octane';
export function App(props) @{
  const ref = useRef(0);
  useLinkedState(props.value, (value) => value, {
    valueEqual: (previous, next) => { ref.current = next; return previous === next; },
  });
  <div />
}`;
		const diagnostics = compileToVolarMappings(editorSource, '/src/App.tsrx');

		expect(() => slotHooks(source, '/src/useValue.ts')).toThrow(RENDER_STATE_UPDATE);
		expect(diagnostics.diagnostics).toContainEqual(
			expect.objectContaining({ code: RENDER_REF_WRITE, severity: 'error' }),
		);
		expect(diagnostics.errors).toContainEqual(
			expect.objectContaining({ code: RENDER_REF_WRITE, type: 'usage' }),
		);
	});

	it.each([
		[
			'aliased imports',
			`import { useMemo as memo, useState } from 'octane';
export function App() @{ const [, update] = useState(0); memo(update, []); <div /> }`,
		],
		[
			'namespace imports',
			`import * as Octane from 'octane';
export function App() @{ const [, update] = Octane.useState(0); Octane.useMemo(update, []); <div /> }`,
		],
		[
			'wrapped namespace properties',
			`import * as Octane from 'octane';
export function App() @{ const [, update] = Octane.useState(0); Octane['useMemo' as const](update, []); <div /> }`,
		],
	])('tracks named memo callbacks through %s', (_label, source) => {
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(RENDER_STATE_UPDATE);
	});

	it('keeps deferred and unknown callback invocation and callback creation legal', () => {
		const source = `"use strong";
import { useMemo, useState } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  const apply = () => setTimeout(() => setCount((current) => current + 1), 0);
  const external = props.calculate;
  apply();
  external(count);
  const updateLater = () => setCount(count + 1);
  <div />
}`;

		expectOnlyRenderScheduling(source, '/src/App.tsrx');
	});

	it('publishes named memo state updates as editor errors', () => {
		const source = `"use strong";\n${stateComponent(
			'const apply = () => setCount(count + 1); useMemo(apply, [count]);',
			'useState, useMemo',
		)}`;
		const result = compileToVolarMappings(source, '/src/Counter.tsrx');

		expect(result.diagnostics).toContainEqual(
			expect.objectContaining({ code: RENDER_STATE_UPDATE, severity: 'error' }),
		);
		expect(result.errors).toContainEqual(
			expect.objectContaining({ code: RENDER_STATE_UPDATE, type: 'usage' }),
		);
	});

	it('recognizes state updater access through immutable state tuple aliases', () => {
		const source = `"use strong";
import { useState } from 'octane';
export function App() @{
  const tuple = useState(0);
  const pair = tuple;
  pair[1](1);
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_STATE_UPDATE);
	});

	it.each([
		['const assertions', '1 as const'],
		['satisfies expressions', '1 satisfies number'],
		['non-null assertions', '(1)!'],
		['nested transparent wrappers', '((1 as const)!) satisfies number'],
	])('rejects state tuple updates through computed keys with %s', (_label, key) => {
		const source = `"use strong";
import { useState } from 'octane';
export function App() @{
  const tuple = useState(0);
  tuple[${key}](1);
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_STATE_UPDATE);
	});

	it.each([
		['const assertions', "'current' as const", '= 1'],
		['satisfies expressions', "'current' satisfies string", '++'],
		['non-null assertions', "'current'!", '= 1'],
		['nested transparent wrappers', "(('current' as const)!) satisfies string", '++'],
	])('rejects render-phase ref writes through computed keys with %s', (_label, key, operation) => {
		const source = `"use strong";
import { useRef } from 'octane';
export function App() @{
  const ref = useRef(0);
  ref[${key}] ${operation};
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_REF_WRITE);
	});

	it.each([
		[
			'state hook names',
			`const tuple = Octane['useState' as const](0); tuple[1](1);`,
			RENDER_STATE_UPDATE,
		],
		[
			'effect hook names',
			`const [, update] = Octane.useState(0); Octane['useEffect'!](() => update(1));`,
			EFFECT_STATE_UPDATE,
		],
		[
			'memo hook names',
			`const [, update] = Octane.useState(0); Octane[('useMemo' satisfies string)](() => update(1));`,
			RENDER_STATE_UPDATE,
		],
		[
			'ref hook names',
			`const ref = Octane['useRef' as const](0); ref.current = 1;`,
			RENDER_REF_WRITE,
		],
	])('recognizes namespace hooks behind wrapped computed %s', (_label, setup, code) => {
		const source = `"use strong";
import * as Octane from 'octane';
export function App() @{
  ${setup}
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(code);
	});

	it('does not mistake genuinely dynamic computed keys for known hooks, setters, or refs', () => {
		const source = `"use strong";
import * as Octane from 'octane';
export function App() @{
  const tuple = Octane.useState(0);
  const index = 0;
  const ref = Octane.useRef({});
  const property = 'value';
  tuple[index];
  ref[property] = 1;
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('reports wrapped computed-key violations in plain TypeScript and editor diagnostics', () => {
		const source = `"use strong";
import * as Octane from 'octane';
export function useCounter() {
  const tuple = Octane['useState' as const](0);
  tuple[1 as const](1);
  return tuple[0];
}`;
		const editorSource = `"use strong";
import { useRef } from 'octane';
export function App() @{
  const ref = useRef(0);
  ref['current'!] = 1;
  <div />
}`;
		const diagnostics = compileToVolarMappings(editorSource, '/src/App.tsrx');

		expect(() => slotHooks(source, '/src/useCounter.ts')).toThrow(RENDER_STATE_UPDATE);
		expect(diagnostics.diagnostics).toContainEqual(
			expect.objectContaining({ code: RENDER_REF_WRITE, severity: 'error' }),
		);
		expect(diagnostics.errors).toContainEqual(
			expect.objectContaining({ code: RENDER_REF_WRITE, type: 'usage' }),
		);
	});

	it('follows immutable aliases of state setters and ref objects', () => {
		const setter = `"use strong";\n${stateComponent('const update = setCount; update(1);')}`;
		const ref = `"use strong";
import * as Octane from 'octane';
export function App() @{
  const initialRef = Octane.useRef(null);
  const ref = initialRef;
  ref.current = 1;
  <div />
}`;

		expect(() => compile(setter, '/src/App.tsrx')).toThrow(RENDER_STATE_UPDATE);
		expect(() => compile(ref, '/src/App.tsrx')).toThrow(RENDER_REF_WRITE);
	});

	it('does not mistake unrelated or lexically shadowed functions for Octane hooks', () => {
		const source = `"use strong";
import { useState as octaneState } from 'octane';
function useState(value) { return [value, () => {}]; }
export function App() @{
  const [value, update] = useState(0);
  update(value);
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it.each(['useEffect', 'useLayoutEffect', 'useInsertionEffect'])(
		'rejects synchronous state updates in %s setup',
		(effect) => {
			const source = `"use strong";\n${stateComponent(
				`${effect}(() => { setCount(count + 1); });`,
				`useState, ${effect}`,
			)}`;

			expect(() => compile(source, '/src/Counter.tsrx')).toThrow(EFFECT_STATE_UPDATE);
		},
	);

	it('recognizes aliased and namespace effect imports', () => {
		const aliased = `"use strong";
import { useState, useEffect as effect } from 'octane';
export function App() @{
  const [, update] = useState(0);
  effect(() => update(1));
  <div />
}`;
		const namespace = `"use strong";
import * as Octane from 'octane';
export function App() @{
  const [, update] = Octane.useState(0);
  Octane.useEffect(() => update(1));
  <div />
}`;

		expect(() => compile(aliased, '/src/App.tsrx')).toThrow(EFFECT_STATE_UPDATE);
		expect(() => compile(namespace, '/src/App.tsrx')).toThrow(EFFECT_STATE_UPDATE);
	});

	it('recognizes named effect callbacks without banning later cleanup callbacks', () => {
		const source = `"use strong";\n${stateComponent(
			'function syncCount() { setCount(count + 1); } useEffect(syncCount, [count]);',
			'useState, useEffect',
		)}`;

		expect(() => compile(source, '/src/Counter.tsrx')).toThrow(EFFECT_STATE_UPDATE);
	});

	it('rejects passing a state updater directly as an effect callback', () => {
		const source = `"use strong";\n${stateComponent(
			'useEffect(setCount, []);',
			'useState, useEffect',
		)}`;

		expect(() => compile(source, '/src/Counter.tsrx')).toThrow(EFFECT_STATE_UPDATE);
	});

	it.each([
		['memo callbacks', 'useMemo(state[1], []);', RENDER_STATE_UPDATE],
		['wrapped memo callback indices', 'useMemo(state[1 as const], []);', RENDER_STATE_UPDATE],
		['effect callbacks', 'useEffect(state[1], []);', EFFECT_STATE_UPDATE],
		['wrapped effect callback indices', 'useEffect(state[1 as const], []);', EFFECT_STATE_UPDATE],
	])('rejects state tuple updaters used as %s', (_label, callback, code) => {
		const source = `"use strong";
import { useEffect, useMemo, useState } from 'octane';
export function App() @{
  const state = useState(0);
  ${callback}
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(code);
	});

	it('allows state tuple callbacks after an earlier argument yields', () => {
		const source = `"use strong";
import { useMemo, useState } from 'octane';
export function App() @{
  const state = useState(0);
  (async () => { ((apply, value) => apply(value))(state[1], await Promise.resolve(1)); })();
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('catches synchronous local callback invocation inside effect setup', () => {
		const source = `"use strong";\n${stateComponent(
			'useEffect(() => { const apply = () => setCount(1); apply(); });',
			'useState, useEffect',
		)}`;

		expect(() => compile(source, '/src/Counter.tsrx')).toThrow(EFFECT_STATE_UPDATE);
	});

	it.each([
		['sequence-selected setters', '(props.trace, setCount)(1);'],
		[
			'aliased callback choices',
			'const selected = (props.trace, () => setCount(1)); const alias = selected; alias();',
		],
		['conditional setters', '(props.enabled ? setCount : (value) => value)(1);'],
	])('rejects immediately invoked %s during effect setup', (_label, invocation) => {
		const source = `"use strong";
import { useEffect, useState } from 'octane';
export function App(props) @{
  const [, setCount] = useState(0);
  useEffect(() => { ${invocation} });
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(EFFECT_STATE_UPDATE);
	});

	it.each([
		['effect callbacks', 'useEffect(update, []);'],
		['direct calls in effect setup', 'useEffect(() => { update(1); });'],
		[
			'concatenated tuple indexes in effect setup',
			'useEffect(() => { const index = "" + "1"; const selected = tuple[index]; selected(1); });',
		],
	])('rejects aliased tuple setters used as %s', (_label, effect) => {
		const source = `"use strong";
import { useEffect, useState } from 'octane';
export function App() @{
  const tuple = useState(0);
  const update = tuple[1];
  ${effect}
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(EFFECT_STATE_UPDATE);
	});

	it('keeps selected callbacks legal after async render and effect work has yielded', () => {
		const source = `"use strong";
import { useEffect, useState } from 'octane';
import { load } from './load';
export function App(props) @{
  const [count, setCount] = useState(0);
  (async () => {
    await Promise.resolve();
    const selected = (props.trace, setCount);
    selected(1);
    (props.enabled ? setCount : () => {})(1);
  })();
  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      await load(controller.signal);
      (props.trace, setCount)(1);
    })();
    return () => controller.abort();
  });
  <div>{count as string}</div>
}`;

		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('allows cleanup callbacks and interval state updates from effects', () => {
		const source = `"use strong";\n${stateComponent(
			`useEffect(() => {
      const id = setInterval(() => setCount((current) => current + 1), 100);
      return () => {
        clearInterval(id);
        setCount(count + 1);
      };
    });`,
			'useState, useEffect',
		)}`;

		expect(() => compile(source, '/src/Counter.tsrx')).not.toThrow();
	});

	it('treats deferred effect callbacks as setup', () => {
		const source = `"use strong";\n${stateComponent(
			`useEffect(() => {
      setTimeout(() => setCount((current) => current + 1), 0);
      Promise.resolve().then(() => setCount((current) => current + 1));
    });`,
			'useState, useEffect',
		)}`;

		expect(() => compile(source, '/src/Counter.tsrx')).toThrow(EFFECT_STATE_UPDATE);
	});

	it('allows state updates after an async function has yielded', () => {
		const effect = `"use strong";\n${pendingEffectComponent(
			'useEffect(() => { const controller = new AbortController(); (async () => { await load(controller.signal); setCount(1); })(); return () => controller.abort(); });',
		)}`;
		const render = `"use strong";\n${stateComponent(
			'(async () => { await Promise.resolve(); setCount(1); })();',
		)}`;
		const synchronous = `"use strong";\n${stateComponent(
			'(async () => { setCount(1); await Promise.resolve(); })();',
		)}`;
		const awaitedArgument = `"use strong";\n${stateComponent(
			'(async () => { setCount(await Promise.resolve(1)); })();',
		)}`;
		const effectAwaitedArgument = `"use strong";\n${pendingEffectComponent(
			'useEffect(() => { let active = true; (async () => { const next = await load(1); if (active) setCount(next); })(); return () => { active = false; }; });',
		)}`;
		const conditional = `"use strong";\n${stateComponent(
			'(async () => { if (false) await Promise.resolve(); setCount(1); })();',
		)}`;
		const awaitedObject = `"use strong";\n${stateComponent(
			'(async () => { setCount({ value: await Promise.resolve(1) }); })();',
		)}`;
		const awaitedArray = `"use strong";\n${stateComponent(
			'(async () => { setCount([await Promise.resolve(1)]); })();',
		)}`;
		const awaitedSpread = `"use strong";\n${stateComponent(
			'(async () => { setCount({ ...(await Promise.resolve({ value: 1 })) }); })();',
		)}`;
		const conditionalObject = `"use strong";\n${stateComponent(
			'(async () => { setCount({ value: false ? await Promise.resolve(1) : 1 }); })();',
		)}`;

		expect(() => compile(effect, '/src/Counter.tsrx')).not.toThrow();
		expect(() => compile(render, '/src/Counter.tsrx')).not.toThrow();
		expect(() => compile(awaitedArgument, '/src/Counter.tsrx')).not.toThrow();
		expect(() => compile(effectAwaitedArgument, '/src/Counter.tsrx')).not.toThrow();
		expect(() => compile(awaitedObject, '/src/Counter.tsrx')).not.toThrow();
		expect(() => compile(awaitedArray, '/src/Counter.tsrx')).not.toThrow();
		expect(() => compile(awaitedSpread, '/src/Counter.tsrx')).not.toThrow();
		expect(() => compile(synchronous, '/src/Counter.tsrx')).toThrow(RENDER_STATE_UPDATE);
		expect(() => compile(conditional, '/src/Counter.tsrx')).toThrow(RENDER_STATE_UPDATE);
		expect(() => compile(conditionalObject, '/src/Counter.tsrx')).toThrow(RENDER_STATE_UPDATE);
	});

	it.each([
		['standalone blocks', '{ await Promise.resolve(); setCount(1); }'],
		['statements after standalone blocks', '{ await Promise.resolve(); } setCount(1);'],
		[
			'deeply nested blocks',
			'{ { const delta = await Promise.resolve(1); setCount((current) => current + delta); } }',
		],
		['conditional branches', 'if (count > -1) { await Promise.resolve(); setCount(1); }'],
		[
			'branches that both yield',
			'if (count > 0) { await Promise.resolve(); } else { await Promise.resolve(); } setCount(1);',
		],
		['awaited conditional tests', 'if (await Promise.resolve(count > -1)) setCount(1);'],
		[
			'awaited optional-chain receivers',
			'const target = { update: () => {} }; (await Promise.resolve(target))?.update(); setCount(1);',
		],
		[
			'try blocks',
			'try { const delta = await Promise.resolve(1); setCount((current) => current + delta); } catch {}',
		],
		[
			'catch blocks',
			'try { throw new Error("retry"); } catch { const next = await Promise.resolve(1); setCount(next); }',
		],
		[
			'try and catch branches that both yield',
			'try { await Promise.resolve(); } catch { await Promise.resolve(); } setCount(1);',
		],
		['finally blocks', 'try {} finally { await Promise.resolve(); setCount(1); }'],
		[
			'statements after awaited finally blocks',
			'try {} finally { await Promise.resolve(); } setCount(1);',
		],
		[
			'catch branches entered only after yielding',
			'try { await Promise.resolve(); } catch {} setCount(1);',
		],
		[
			'finally blocks entered only after yielding',
			'try { await Promise.resolve(); } finally { setCount(1); }',
		],
	])('allows updates after guaranteed awaits in nested %s', (_label, body) => {
		expectYieldedUpdates(body);
	});

	it.each([
		[
			'awaited ternary conditions',
			'(await Promise.resolve(count > 0)) ? setCount(1) : setCount(2);',
		],
		[
			'conditionally selected branches that yield before updating',
			'count > 0 ? (await Promise.resolve(), setCount(1)) : count;',
		],
		[
			'ternary branches that both yield before a later operand',
			'(count > 0 ? await Promise.resolve(1) : await Promise.resolve(2), setCount(3));',
		],
		['awaited logical AND operands', '(await Promise.resolve(true)) && setCount(1);'],
		['awaited logical OR operands', '(await Promise.resolve(false)) || setCount(1);'],
		['awaited nullish-coalescing operands', '(await Promise.resolve(null)) ?? setCount(1);'],
		[
			'conditionally selected logical branches that yield before updating',
			'count > 0 && (await Promise.resolve(), setCount(1));',
		],
		['comma expressions', '(await Promise.resolve(), setCount(1));'],
		['later comma operands', '(count, await Promise.resolve(), setCount(1));'],
		[
			'transparently wrapped awaited operands',
			'((await Promise.resolve(true)) as boolean) ? setCount(1) : setCount(2);',
		],
		['binary operands', '(await Promise.resolve(1)) + setCount(1);'],
		['array elements', '[await Promise.resolve(count), setCount(1)];'],
		['object properties', 'void ({ first: await Promise.resolve(count), second: setCount(1) });'],
		['computed object properties', 'void ({ [await Promise.resolve("value")]: setCount(1) });'],
		[
			'object spread properties',
			'void ({ ...(await Promise.resolve({ count })), value: setCount(1) });',
		],
		['function arguments', 'Promise.resolve(await Promise.resolve(count), setCount(1));'],
		['callee expressions', '([() => {}][await Promise.resolve(0)])(setCount(1));'],
		[
			'immediately invoked function arguments',
			'(() => setCount(1))(await Promise.resolve(count));',
		],
		[
			'named synchronously invoked function arguments',
			'const apply = () => setCount(1); apply(await Promise.resolve(count));',
		],
		[
			'default parameters after yielded function arguments',
			'((value = setCount(1)) => value)(await Promise.resolve(undefined));',
		],
		[
			'constructor arguments',
			'new Error(await Promise.resolve("message"), { cause: setCount(1) });',
		],
		[
			'named constructors after yielded arguments',
			'function Update() { setCount(1); } new Update(await Promise.resolve(count));',
		],
		[
			'inline constructors after yielded arguments',
			'new (function Update() { setCount(1); })(await Promise.resolve(count));',
		],
		[
			'constructor arguments after yielded class heritage',
			'new (class extends (await Promise.resolve(Object)) { constructor(value) { super(); } })(setCount(1));',
		],
		[
			'optional-call arguments when their earlier arguments yield',
			'const target = { update() {} }; target?.update(await Promise.resolve(count), setCount(1));',
		],
		['computed member properties', '(await Promise.resolve({}))[setCount(1)];'],
		['optional computed member properties', '(await Promise.resolve({}))?.[setCount(1)];'],
		[
			'later properties in a continuous optional chain',
			'const target = count > 0 ? { value: {} } : null; target?.[await Promise.resolve("value")][setCount(1)];',
		],
		[
			'optional properties after a grouped optional chain',
			'const target = count > 0 ? { value: {} } : null; (target?.[await Promise.resolve("value")])?.[setCount(1)];',
		],
		[
			'optional calls after a grouped optional property',
			'const target = count > 0 ? { update() {} } : null; (target?.[await Promise.resolve("update")])?.(setCount(1));',
		],
		[
			'optional properties after a grouped optional call',
			'const target = count > 0 ? () => ({}) : null; (target?.(await Promise.resolve(count)))?.[setCount(1)];',
		],
		[
			'assignment expressions',
			'const target = {}; target[await Promise.resolve("value")] = setCount(1);',
		],
		[
			'conditionally evaluated logical-assignment branches',
			'let value = count; value &&= (await Promise.resolve(), setCount(1));',
		],
		['template expressions', '`first ${await Promise.resolve(count)} second ${setCount(1)}`;'],
		['tagged template expressions', '(await Promise.resolve(String.raw))`count ${setCount(1)}`;'],
		[
			'tagged callbacks after yielded substitutions',
			'const apply = () => setCount(1); apply`count ${await Promise.resolve(count)}`;',
		],
		[
			'later variable declarators',
			'const previous = await Promise.resolve(count), next = setCount(1);',
		],
		[
			'destructuring defaults after yielded initializers',
			'const { value = setCount(1) } = await Promise.resolve({});',
		],
		[
			'destructuring defaults after yielded computed keys',
			'const { [await Promise.resolve("value")]: value = setCount(1) } = {};',
		],
		[
			'destructuring assignments after yielded values',
			'let value; ({ value = setCount(1) } = await Promise.resolve({}));',
		],
		[
			'destructuring assignments after yielded computed keys',
			'let value; ({ [await Promise.resolve("value")]: value = setCount(1) } = {});',
		],
		[
			'array destructuring assignments after yielded values',
			'let value; [value = setCount(1)] = await Promise.resolve([]);',
		],
	])('allows expression updates after guaranteed yields in %s', (_label, body) => {
		expectYieldedUpdates(body);
	});

	it.each([
		[
			'ternary updates before their branch yields',
			'count > 0 ? (setCount(1), await Promise.resolve()) : count;',
		],
		[
			'ternary updates when only the other branch yields',
			'count > 0 ? setCount(1) : await Promise.resolve();',
		],
		[
			'updates after conditionally awaited ternary expressions',
			'(count > 0 ? await Promise.resolve() : count, setCount(1));',
		],
		[
			'updates after conditionally awaited logical expressions',
			'(count > 0 && await Promise.resolve(), setCount(1));',
		],
		[
			'logical updates before their selected branch yields',
			'count > 0 && (setCount(1), await Promise.resolve());',
		],
		['comma operands before their await', '(setCount(1), await Promise.resolve());'],
		['binary operands before their await', 'setCount(1) + (await Promise.resolve(count));'],
		['array elements before their await', '[setCount(1), await Promise.resolve(count)];'],
		[
			'object properties before their await',
			'void ({ first: setCount(1), second: await Promise.resolve(count) });',
		],
		[
			'function arguments before their await',
			'Promise.resolve(setCount(1), await Promise.resolve(count));',
		],
		[
			'optional calls whose arguments can be skipped',
			'const target = count > 0 ? { update() {} } : null; (target?.update(await Promise.resolve()), setCount(1));',
		],
		[
			'optional computed properties that can be skipped',
			'const target = count > 0 ? {} : null; (target?.[await Promise.resolve("value")], setCount(1));',
		],
		[
			'grouped optional chains whose computed properties can be skipped',
			'const target = count > 0 ? {} : null; (target?.[await Promise.resolve("value")])[setCount(1)];',
		],
		[
			'grouped optional calls whose arguments can be skipped',
			'const target = count > 0 ? () => ({}) : null; (target?.(await Promise.resolve(count)))[setCount(1)];',
		],
		[
			'assignment operands before their await',
			'const target = {}; target[setCount(1)] = await Promise.resolve(count);',
		],
		[
			'logical AND assignments whose awaited right side can be skipped',
			'let value = count; value &&= await Promise.resolve(1); setCount(1);',
		],
		[
			'logical OR assignments whose awaited right side can be skipped',
			'let value = count; value ||= await Promise.resolve(1); setCount(1);',
		],
		[
			'nullish assignments whose awaited right side can be skipped',
			'let value = count; value ??= await Promise.resolve(1); setCount(1);',
		],
		[
			'template expressions before their await',
			'`first ${setCount(1)} second ${await Promise.resolve(count)}`;',
		],
		[
			'variable declarators before their await',
			'const previous = setCount(1), next = await Promise.resolve(count);',
		],
		[
			'destructuring assignments whose defaults run synchronously',
			'let value; ({ value = setCount(1) } = {});',
		],
		[
			'destructuring assignment defaults before a later computed-key await',
			'let first, second; ({ first = setCount(1), [await Promise.resolve("second")]: second } = {});',
		],
		[
			'immediately invoked tagged callbacks before an await',
			'const apply = () => setCount(1); apply`count`;',
		],
		[
			'named constructors invoked before an await',
			'function Update() { setCount(1); } new Update();',
		],
		['inline constructors invoked before an await', 'new (function Update() { setCount(1); })();'],
	])('still rejects expression updates in %s', (_label, body) => {
		const render = `"use strong";\n${stateComponent(`(async () => { ${body} })();`)}`;
		const effect = `"use strong";\n${pendingEffectComponent(
			`useEffect(async () => { ${pending(body)} });`,
		)}`;

		expect(() => compile(render, '/src/Counter.tsrx')).toThrow(RENDER_STATE_UPDATE);
		expect(() => compile(effect, '/src/Counter.tsrx')).toThrow(EFFECT_STATE_UPDATE);
	});

	it.each([
		[
			'inline callbacks',
			'((apply, value) => apply(value))(() => setCount(1), await Promise.resolve(count));',
		],
		[
			'named callbacks',
			'const calculate = () => setCount(1); ((apply, value) => apply(value))(calculate, await Promise.resolve(count));',
		],
		[
			'state updaters as callbacks',
			'((apply, value) => apply(value))(setCount, await Promise.resolve(1));',
		],
	])('allows %s when earlier arguments have yielded', (_label, body) => {
		const source = `"use strong";\n${stateComponent(
			`(async () => { ${body} })();`,
			'useState, useMemo',
		)}`;

		expect(() => compile(source, '/src/Counter.tsrx')).not.toThrow();
	});

	it('still rejects memo callbacks when awaited arguments can be skipped', () => {
		const source = `"use strong";\n${stateComponent(
			'(async () => { useMemo(() => setCount(1), [count > 0 && await Promise.resolve(count)]); })();',
			'useState, useMemo',
		)}`;

		expect(() => compile(source, '/src/Counter.tsrx')).toThrow(RENDER_STATE_UPDATE);
	});

	it.each([
		['inline arrow functions', 'new (() => setCount(1))();'],
		['named arrow functions', 'const Update = () => setCount(1); new Update();'],
		['inline async functions', 'new (async function Update() { setCount(1); })();'],
		['named async functions', 'async function Update() { setCount(1); } new Update();'],
		['generator functions', 'new (function* Update() { setCount(1); })();'],
	])('does not invoke nonconstructable %s during render', (_label, body) => {
		const source = `"use strong";\n${stateComponent(`(async () => { ${body} })();`)}`;

		expect(() => compile(source, '/src/Counter.tsrx')).not.toThrow();
	});

	it.each([
		['updates before a nested await', '{ setCount(1); await Promise.resolve(); }'],
		[
			'conditionally executed nested awaits',
			'{ if (count > 0) await Promise.resolve(); setCount(1); }',
		],
		[
			'conditional branches without an alternative',
			'if (count > 0) { await Promise.resolve(); } setCount(1);',
		],
		[
			'branches where only one arm yields',
			'if (count > 0) { await Promise.resolve(); } else {} setCount(1);',
		],
		['short-circuited awaits', 'count > 0 && await Promise.resolve(); setCount(1);'],
		[
			'optional chains that can skip awaited arguments',
			'const target = count > 0 ? { update: () => {} } : null; target?.update(await Promise.resolve()); setCount(1);',
		],
		[
			'updates before awaits in try blocks',
			'try { setCount(1); await Promise.resolve(); } catch {}',
		],
		[
			'updates before awaits in catch blocks',
			'try { throw new Error("retry"); } catch { setCount(1); await Promise.resolve(); }',
		],
		[
			'catch branches that can continue without yielding',
			'try { JSON.parse("{}"); await Promise.resolve(); } catch {} setCount(1);',
		],
		[
			'finally blocks that can run synchronously',
			'try { if (count > 0) return; await Promise.resolve(); } finally { setCount(1); }',
		],
		[
			'catch branches after awaited calls with synchronous arguments',
			'try { await Promise.resolve(JSON.parse("1")); } catch { setCount(1); }',
		],
	])('still rejects %s', (_label, body) => {
		const render = `"use strong";\n${stateComponent(`(async () => { ${body} })();`)}`;
		const effect = `"use strong";\n${pendingEffectComponent(
			`useEffect(async () => { ${pending(body)} });`,
		)}`;

		expect(() => compile(render, '/src/Counter.tsrx')).toThrow(RENDER_STATE_UPDATE);
		expect(() => compile(effect, '/src/Counter.tsrx')).toThrow(EFFECT_STATE_UPDATE);
	});

	it.each([
		['async iterator bodies', 'for await (const value of [count]) { setCount(value); }'],
		[
			'statements after empty async iterations',
			'for await (const value of []) {} setCount((current) => current + 1);',
		],
		[
			'async iterator destructuring defaults',
			'for await (const { value = setCount((current) => current + 1) } of [{}]) {}',
		],
		[
			'ordinary iterator bodies after an awaited iterable',
			'for (const value of await Promise.resolve([count])) { setCount(value); }',
		],
		[
			'statements after empty awaited iterables',
			'for (const value of await Promise.resolve([])) {} setCount((current) => current + 1);',
		],
		[
			'ordinary iterator destructuring defaults after an awaited iterable',
			'for (const { value = setCount((current) => current + 1) } of await Promise.resolve([{}])) {}',
		],
		[
			'for-in bodies after an awaited object',
			'for (const key in await Promise.resolve({ count })) { setCount((current) => current + 1); }',
		],
		[
			'statements after empty awaited for-in objects',
			'for (const key in await Promise.resolve({})) {} setCount((current) => current + 1);',
		],
		[
			'for-loop bodies after an awaited initializer',
			'for (let index = await Promise.resolve(count); index < 1; index++) { setCount(index); }',
		],
		[
			'statements after skipped loops with an awaited initializer',
			'for (let index = await Promise.resolve(count); index < 0; index++) {} setCount((current) => current + 1);',
		],
		[
			'for-loop bodies after an awaited test',
			'for (let index = 0; await Promise.resolve(index < 1); index++) { setCount(index); }',
		],
		[
			'statements after an awaited false for-loop test',
			'for (let index = 0; await Promise.resolve(index < 0); index++) {} setCount((current) => current + 1);',
		],
		[
			'while-loop bodies after an awaited test',
			'while (await Promise.resolve(count > -1)) { setCount((current) => current); break; }',
		],
		[
			'statements after an awaited false while-loop test',
			'while (await Promise.resolve(false)) {} setCount((current) => current + 1);',
		],
		[
			'statements after an awaited false do-while test',
			'do {} while (await Promise.resolve(false)); setCount((current) => current + 1);',
		],
		[
			'labeled do-while loops with awaited tests',
			'outer: do {} while (await Promise.resolve(false)); setCount((current) => current + 1);',
		],
		[
			'labeled await expressions',
			'completed: await Promise.resolve(); setCount((current) => current + 1);',
		],
		[
			'labeled blocks with unavoidable awaits',
			'completed: { await Promise.resolve(); } setCount((current) => current + 1);',
		],
		[
			'nested labeled blocks with unavoidable awaits',
			'outer: { inner: { await Promise.resolve(); } } setCount((current) => current + 1);',
		],
		[
			'labeled while loops with awaited tests',
			'outer: while (await Promise.resolve(false)) {} setCount((current) => current + 1);',
		],
		[
			'switch cases after an awaited discriminant',
			'switch (await Promise.resolve(count)) { case 0: setCount((current) => current + 1); break; }',
		],
		[
			'statements after awaited switch discriminants',
			'switch (await Promise.resolve(count)) {} setCount((current) => current + 1);',
		],
		[
			'switch case updates after an awaited case label',
			'switch (count) { case await Promise.resolve(0): setCount((current) => current + 1); break; }',
		],
		[
			'statements after an unavoidable awaited first case label',
			'switch (count) { case await Promise.resolve(0): break; } setCount((current) => current + 1);',
		],
		[
			'switch case updates after their own awaits',
			'switch (count) { case 0: await Promise.resolve(); setCount((current) => current + 1); break; }',
		],
		[
			'statements after switches where every branch awaits',
			'switch (count) { case 0: await Promise.resolve(); break; default: await Promise.resolve(); } setCount((current) => current + 1);',
		],
		[
			'fall-through switch branches with a shared unavoidable await',
			'switch (count) { case 0: case 1: await Promise.resolve(); setCount((current) => current + 1); break; default: await Promise.resolve(); }',
		],
		[
			'labeled switches with an awaited discriminant',
			'outer: switch (await Promise.resolve(count)) { case 0: break outer; } setCount((current) => current + 1);',
		],
		[
			'do-while tests after an awaited loop body',
			'do { await Promise.resolve(); } while (false); setCount((current) => current + 1);',
		],
		[
			'continue paths that still reach the awaited do-while test',
			'do { if (count > 0) continue; } while (await Promise.resolve(false)); setCount((current) => current + 1);',
		],
		[
			'do-while test updates after yielding paths while other paths break',
			'do { if (count > 0) break; await Promise.resolve(); } while ((setCount((current) => current + 1), false));',
		],
		[
			'breaks belonging to a nested while loop',
			'do { while (true) { break; } } while (await Promise.resolve(false)); setCount((current) => current + 1);',
		],
		[
			'breaks belonging to a nested for loop',
			'do { for (;;) { break; } } while (await Promise.resolve(false)); setCount((current) => current + 1);',
		],
		[
			'breaks belonging to a nested switch',
			'do { switch (count) { case 0: break; default: break; } } while (await Promise.resolve(false)); setCount((current) => current + 1);',
		],
		[
			'breaks after an unavoidable await in the do-while body',
			'do { await Promise.resolve(); break; } while (false); setCount((current) => current + 1);',
		],
		[
			'nested yielding loop heads',
			'for (const values of [[count]]) { for (const value of await Promise.resolve(values)) { setCount(value); } }',
		],
		[
			'awaited setter arguments in loop updates',
			'for (let index = 0; index < 1; setCount(await Promise.resolve(++index))) {}',
		],
	])('allows updates after guaranteed yields in %s', (_label, body) => {
		expectYieldedUpdates(body);
	});

	it.each([
		[
			'async iterable expressions before the iterator yields',
			'for await (const value of (setCount(count + 1), [count])) {}',
		],
		[
			'ordinary iterable expressions before their awaited values',
			'for (const value of (setCount(count + 1), await Promise.resolve([count]))) {}',
		],
		[
			'ordinary iterator destructuring defaults before any await',
			'for (const { value = setCount(count + 1) } of [{}]) {}',
		],
		[
			'for-in sources before their awaited values',
			'for (const key in (setCount(count + 1), await Promise.resolve({ count }))) {}',
		],
		[
			'for-loop initializers before their awaited values',
			'for (let index = (setCount(count + 1), await Promise.resolve(count)); index < 0; index++) {}',
		],
		[
			'for-loop tests before their awaited values',
			'for (; (setCount(count + 1), await Promise.resolve(false));) {}',
		],
		[
			'first loop bodies before an awaited update',
			'for (let index = 0; index < 1; await Promise.resolve(index++)) { setCount(index); }',
		],
		[
			'statements after skipped loops with only an awaited update',
			'for (let index = 0; index < 0; await Promise.resolve(index++)) {} setCount(count + 1);',
		],
		[
			'statements after skipped loops whose only await is in the body',
			'for (const value of []) { await Promise.resolve(); } setCount(count + 1);',
		],
		[
			'conditionally awaited ordinary iterable expressions',
			'for (const value of count > 0 ? await Promise.resolve([count]) : []) {} setCount(count + 1);',
		],
		[
			'conditionally awaited for-in sources',
			'for (const key in count > 0 ? await Promise.resolve({ count }) : {}) {} setCount(count + 1);',
		],
		[
			'conditionally awaited for-loop initializers',
			'for (let index = count > 0 ? await Promise.resolve(count) : 0; index < 0; index++) {} setCount(count + 1);',
		],
		[
			'conditionally awaited for-loop tests',
			'for (let index = 0; count > 0 && await Promise.resolve(index < 0); index++) {} setCount(count + 1);',
		],
		[
			'conditionally awaited while-loop tests',
			'while (count > 0 && await Promise.resolve(false)) {} setCount(count + 1);',
		],
		[
			'do-while bodies before the first awaited test',
			'do { setCount(count + 1); } while (await Promise.resolve(false));',
		],
		[
			'breaks that bypass an awaited do-while test',
			'do { if (count > 0) break; } while (await Promise.resolve(false)); setCount(count + 1);',
		],
		[
			'direct breaks that bypass an awaited do-while test',
			'do { break; } while (await Promise.resolve(false)); setCount(count + 1);',
		],
		[
			'labeled breaks that bypass an awaited do-while test',
			'outer: do { break outer; } while (await Promise.resolve(false)); setCount(count + 1);',
		],
		[
			'labeled block exits before their awaited statements',
			'outer: { if (count > 0) break outer; await Promise.resolve(); } setCount(count + 1);',
		],
		[
			'switches without a default when no awaited case matches',
			'switch (count) { case 0: await Promise.resolve(); break; } setCount(count + 1);',
		],
		[
			'switch cases that can break before their await',
			'switch (count) { case 0: break; default: await Promise.resolve(); } setCount(count + 1);',
		],
		[
			'direct switch-case entries that skip an earlier awaited fall-through',
			'switch (count) { case 0: await Promise.resolve(); case 1: setCount(count + 1); break; }',
		],
		[
			'conditionally awaited switch discriminants',
			'switch (count > 0 ? await Promise.resolve(count) : count) {} setCount(count + 1);',
		],
		[
			'labeled switch breaks before their awaited statements',
			'outer: switch (count) { case 0: break outer; default: await Promise.resolve(); } setCount(count + 1);',
		],
		[
			'conditionally awaited do-while tests',
			'do {} while (count > 0 && await Promise.resolve(false)); setCount(count + 1);',
		],
		[
			'conditionally awaited do-while bodies with synchronous tests',
			'do { if (count > 0) await Promise.resolve(); } while (false); setCount(count + 1);',
		],
		[
			'unreachable awaits after escaping do-while breaks',
			'do { break; await Promise.resolve(); } while (false); setCount(count + 1);',
		],
		[
			'unreachable awaits after do-while continues',
			'do { continue; await Promise.resolve(); } while (false); setCount(count + 1);',
		],
		[
			'do-while test updates before their awaited condition',
			'do {} while ((setCount(count + 1), await Promise.resolve(false)));',
		],
	])('still rejects updates in %s', (_label, body) => {
		const render = `"use strong";\n${stateComponent(`(async () => { ${body} })();`)}`;
		const effect = `"use strong";\n${pendingEffectComponent(
			`useEffect(async () => { ${pending(body)} });`,
		)}`;

		expect(() => compile(render, '/src/Counter.tsrx')).toThrow(RENDER_STATE_UPDATE);
		expect(() => compile(effect, '/src/Counter.tsrx')).toThrow(EFFECT_STATE_UPDATE);
	});

	it.each([
		[
			'classic loop initializers',
			'for (let setCount = () => {}, index = 0; index < 1; index++) { setCount(); }',
		],
		['ordinary iteration bindings', 'for (const setCount of [() => {}]) { setCount(); }'],
		['async iteration bindings', 'for await (const setCount of [() => {}]) { setCount(); }'],
	])('does not mistake state updaters shadowed by %s', (_label, body) => {
		const source = `"use strong";\n${stateComponent(`(async () => { ${body} })();`)}`;

		expect(() => compile(source, '/src/Counter.tsrx')).not.toThrow();
	});

	it('does not mistake ref objects shadowed by iteration bindings', () => {
		const source = `"use strong";
import { useRef } from 'octane';
export function App() @{
  const ref = useRef(0);
  for (const ref of [{ current: 0 }]) {
    ref.current = 1;
  }
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('does not mistake state updaters shadowed by switch-scope declarations', () => {
		const source = `"use strong";\n${stateComponent(
			'switch (count) { case 0: { const setCount = () => {}; setCount(); break; } }',
		)}`;

		expect(() => compile(source, '/src/Counter.tsrx')).not.toThrow();
	});

	// A cancellable effect: its async work awaits loads that receive the
	// controller's signal, and the returned cleanup aborts them.
	const cancellable = (body: string) => `useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    (async () => { ${body} })();
    return () => controller.abort();
  });`;
	const cancellableHook = (body: string) => `"use strong";
import { useEffect, useState } from 'octane';
import { load } from './load';
export function useCounter() {
  const [count, setCount] = useState(0);
  ${cancellable(body)}
  return count;
}`;
	const loopBody =
		'for await (const value of load(signal)) { setCount(value); } for (const value of await load(signal, [])) {} setCount((current) => current + 1);';
	const nestedBody =
		'try { const delta = await load(signal, 1); setCount((current) => current + delta); } catch { await load(signal); setCount(0); }';
	const expressionBody =
		'(await load(signal, count > 0)) ? setCount(1) : setCount(2); load(signal, await load(signal, count), setCount(3)); const { value = setCount(4) } = await load(signal, {});';

	it.each([
		{ mode: 'client', dev: true },
		{ mode: 'client', dev: false },
		{ mode: 'server', dev: true },
		{ mode: 'server', dev: false },
	])('preserves yielding loop heads during $mode compilation with dev=$dev', (options) => {
		const source = `"use strong";\n${pendingEffectComponent(cancellable(loopBody))}`;

		expect(() => compile(source, '/src/Counter.tsrx', options)).not.toThrow();
	});

	it('applies yielding loop rules to plain TypeScript custom hooks', () => {
		const source = cancellableHook(loopBody);
		const synchronous = source.replace(
			'for await (const value of load(signal))',
			'for await (const value of (setCount(count + 1), load(signal)))',
		);

		expect(() => slotHooks(source, '/src/useCounter.ts')).not.toThrow();
		expect(() => slotHooks(synchronous, '/src/useCounter.ts')).toThrow(EFFECT_STATE_UPDATE);
	});

	it('publishes editor errors only for synchronous updates in yielding loops', () => {
		const source = `"use strong";\n${pendingEffectComponent(
			cancellable('for await (const value of load(signal)) { setCount(value); }'),
		)}`;
		const synchronous = source.replace(
			'for await (const value of load(signal))',
			'for await (const value of (setCount(count + 1), load(signal)))',
		);
		const valid = compileToVolarMappings(source, '/src/Counter.tsrx');
		const rejected = compileToVolarMappings(synchronous, '/src/Counter.tsrx');

		expect(valid.diagnostics).toEqual([]);
		expect(valid.errors).toEqual([]);
		expect(rejected.diagnostics).toContainEqual(
			expect.objectContaining({ code: EFFECT_STATE_UPDATE, severity: 'error' }),
		);
		expect(rejected.errors).toContainEqual(
			expect.objectContaining({ code: EFFECT_STATE_UPDATE, type: 'usage' }),
		);
	});

	it.each([
		{ mode: 'client', dev: true },
		{ mode: 'client', dev: false },
		{ mode: 'server', dev: true },
		{ mode: 'server', dev: false },
	])('preserves nested async effect updates during $mode compilation with dev=$dev', (options) => {
		const source = `"use strong";\n${pendingEffectComponent(cancellable(nestedBody))}`;

		expect(() => compile(source, '/src/Counter.tsrx', options)).not.toThrow();
	});

	it('accepts nested async effect updates in plain TypeScript custom hooks', () => {
		const source = cancellableHook(nestedBody);
		const synchronous = source.replace(
			'const delta = await load(signal, 1); setCount((current) => current + delta);',
			'setCount(count + 1); await load(signal);',
		);

		expect(() => slotHooks(source, '/src/useCounter.ts')).not.toThrow();
		expect(() => slotHooks(synchronous, '/src/useCounter.ts')).toThrow(EFFECT_STATE_UPDATE);
	});

	it('does not publish editor errors for legitimately deferred nested async updates', () => {
		const source = `"use strong";\n${pendingEffectComponent(cancellable(nestedBody))}`;
		const result = compileToVolarMappings(source, '/src/Counter.tsrx');
		const synchronous = source.replace(
			'const delta = await load(signal, 1); setCount((current) => current + delta);',
			'setCount(count + 1); await load(signal);',
		);
		const rejected = compileToVolarMappings(synchronous, '/src/Counter.tsrx');
		// An async effect callback returns a promise, so it cannot cancel its updates.
		const uncancellable = compileToVolarMappings(
			`"use strong";\n${pendingEffectComponent(`useEffect(async () => { ${pending('const next = await Promise.resolve(1); setCount((current) => current + next);')} });`)}`,
			'/src/Counter.tsrx',
		);

		expect(result.diagnostics).toEqual([]);
		expect(result.errors).toEqual([]);
		expect(rejected.diagnostics).toContainEqual(
			expect.objectContaining({ code: EFFECT_STATE_UPDATE, severity: 'error' }),
		);
		expect(rejected.errors).toContainEqual(
			expect.objectContaining({ code: EFFECT_STATE_UPDATE, type: 'usage' }),
		);
		expect(uncancellable.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
			EFFECT_DATA_FETCH,
		]);
	});

	it.each([
		{ mode: 'client', dev: true },
		{ mode: 'client', dev: false },
		{ mode: 'server', dev: true },
		{ mode: 'server', dev: false },
	])(
		'preserves yielded expression evaluation during $mode compilation with dev=$dev',
		(options) => {
			const source = `"use strong";\n${pendingEffectComponent(cancellable(expressionBody))}`;

			expect(() => compile(source, '/src/Counter.tsrx', options)).not.toThrow();
		},
	);

	it('applies yielded expression ordering to plain TypeScript custom hooks', () => {
		const source = cancellableHook(expressionBody);
		const synchronous = source.replace(
			'(await load(signal, count > 0)) ? setCount(1) : setCount(2);',
			'count > 0 ? setCount(1) : await load(signal, count);',
		);

		expect(() => slotHooks(source, '/src/useCounter.ts')).not.toThrow();
		expect(() => slotHooks(synchronous, '/src/useCounter.ts')).toThrow(EFFECT_STATE_UPDATE);
	});

	it('publishes editor errors only for synchronously evaluated expression updates', () => {
		const source = `"use strong";\n${pendingEffectComponent(
			cancellable('(await load(signal, count > 0)) ? setCount(1) : setCount(2);'),
		)}`;
		const synchronous = source.replace(
			'(await load(signal, count > 0)) ? setCount(1) : setCount(2);',
			'count > 0 ? setCount(1) : await load(signal, count);',
		);
		const valid = compileToVolarMappings(source, '/src/Counter.tsrx');
		const rejected = compileToVolarMappings(synchronous, '/src/Counter.tsrx');

		expect(valid.diagnostics).toEqual([]);
		expect(valid.errors).toEqual([]);
		expect(rejected.diagnostics).toContainEqual(
			expect.objectContaining({ code: EFFECT_STATE_UPDATE, severity: 'error' }),
		);
		expect(rejected.errors).toContainEqual(
			expect.objectContaining({ code: EFFECT_STATE_UPDATE, type: 'usage' }),
		);
	});

	it.each([
		['assignments', 'ref.current = await Promise.resolve(1);'],
		[
			'awaited conditional tests',
			'(await Promise.resolve(true)) ? (ref.current = 1) : (ref.current = 2);',
		],
		['later comma operands', '(await Promise.resolve(), ref.current++);'],
	])('allows ref writes after yields in %s', (_label, body) => {
		const source = `"use strong";
import { useRef } from 'octane';
export function App() @{
  const ref = useRef(0);
  (async () => { ${body} })();
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('rejects the ref read that precedes an awaited compound-assignment operand', () => {
		const source = `"use strong";
import { useRef } from 'octane';
export function App() @{
  const ref = useRef(0);
  (async () => { ref.current += await Promise.resolve(1); })();
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_REF_READ);
	});

	it('still rejects ref writes evaluated before a later yield', () => {
		const source = `"use strong";
import { useRef } from 'octane';
export function App() @{
  const ref = useRef(0);
  (async () => { ref.current = (ref.current++, await Promise.resolve(1)); })();
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_REF_WRITE);
	});

	it.each(['ref.current = 1;', 'ref.current++;', "ref['current'] = 1;"])(
		'rejects render-phase useRef writes: %s',
		(write) => {
			const source = `"use strong";
import { useRef } from 'octane';
export function App() @{
  const ref = useRef(0);
  ${write}
  <div />
}`;

			expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_REF_WRITE);
		},
	);

	it('preserves DOM refs and deferred imperative ref updates', () => {
		const source = `"use strong";
import { useRef } from 'octane';
export function App() @{
  const ref = useRef(null);
  const clear = () => { ref.current = null; };
  <button ref={ref} onClick={() => { ref.current = null; }} />
}`;

		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('applies the same rules to Octane-owned TSX component modules', () => {
		const source = `/** @jsxImportSource octane */
'use strong';
import { useState } from 'octane';
export function App() {
  const [count, setCount] = useState(0);
  setCount(count + 1);
  return <button onClick={() => setCount(count + 1)}>{count}</button>;
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_STATE_UPDATE);
	});

	it('rejects random crypto calls in render but keeps other crypto methods opaque', () => {
		const random = `"use strong";
export function App() @{
	  const value = crypto.randomUUID();
	  <p>{value as string}</p>
}`;
		const opaque = `"use strong";
export function App() @{
	  const subtle = crypto.subtle;
	  <button onClick={() => subtle.digest('SHA-256', new Uint8Array(crypto.getRandomValues(new Uint8Array(4))))}>{crypto.randomUUID.name as string}</button>
}`;

		expect(() => compile(random, '/src/App.tsrx')).toThrow(RENDER_IMPURE_CALL);
		expect(() => compile(opaque, '/src/App.tsrx')).not.toThrow();
	});

	it('reports the original filename, location, stable code, and migration guidance', () => {
		const source = `"use strong";\n${stateComponent('setCount(count + 1);')}`;

		try {
			compile(source, '/src/Counter.tsrx');
			throw new Error('expected Strong mode to reject the render-phase update');
		} catch (error: any) {
			expect(error).toMatchObject({
				code: RENDER_STATE_UPDATE,
				filename: '/src/Counter.tsrx',
				loc: { line: 5 },
			});
			expect(error.message).toContain('useLinkedState');
		}
	});

	it('enforces Strong mode in plain TypeScript and JavaScript custom-hook modules', () => {
		const source = `import { useState } from 'octane';
export function useCounter() {
  const [count, update] = useState(0);
  update(count + 1);
  return count;
}`;

		expect(() => slotHooks(source, '/src/useCounter.ts')).not.toThrow();
		expect(() => slotHooks(source, '/src/useCounter.ts', { strong: true } as any)).toThrow(
			RENDER_STATE_UPDATE,
		);
		expect(() => slotHooks(`"use strong";\n${source}`, '/src/useCounter.js')).toThrow(
			RENDER_STATE_UPDATE,
		);
	});

	it('publishes matching source-located errors to Volar without throwing', () => {
		const source = `"use strong";\n${stateComponent('setCount(count + 1);')}`;
		const result = compileToVolarMappings(source, '/src/Counter.tsrx');

		expect(result.diagnostics).toContainEqual(
			expect.objectContaining({
				code: RENDER_STATE_UPDATE,
				severity: 'error',
				filename: '/src/Counter.tsrx',
				start: expect.objectContaining({ line: 5 }),
			}),
		);
		expect(result.errors).toContainEqual(
			expect.objectContaining({
				code: RENDER_STATE_UPDATE,
				type: 'usage',
				fileName: '/src/Counter.tsrx',
				pos: source.indexOf('setCount(count + 1);'),
				loc: { start: { line: 5, column: 2 }, end: { line: 5, column: 10 } },
			}),
		);
	});

	it('honors the compiler-wide option in Volar while leaving compatibility files unchanged', () => {
		const source = stateComponent('setCount(count + 1);');

		expect(compileToVolarMappings(source, '/src/Counter.tsrx').diagnostics).toEqual([]);
		expect(
			compileToVolarMappings(source, '/src/Counter.tsrx', { strong: true } as any).diagnostics,
		).toContainEqual(expect.objectContaining({ code: RENDER_STATE_UPDATE, severity: 'error' }));
	});
});

describe('Strong mode render-time ref reads', () => {
	function component(setup: string): string {
		return `import { useRef, useEffect, useCallback, useMemo, useState } from 'octane';
export function App(props) @{
  const ref = useRef({ foo: 0 });
  ${setup}
  <div />
}`;
	}

	it.each([
		['direct property access', 'const value = ref.current;'],
		['an immediate hook result', 'const value = useRef(0).current;'],
		['an immutable ref alias', 'const alias = ref; const value = alias.current;'],
		['a computed literal key', "const value = ref['current' as const];"],
		['a computed constant key', "const key = 'current' as const; const value = ref[key];"],
		['optional property access', 'const value = ref?.current;'],
		['nested property mutation', 'ref.current.foo = 1;'],
		['object destructuring', 'const { current: value } = ref;'],
		['computed object destructuring', "const { ['current']: value } = ref;"],
		['object spread', 'const copy = { ...ref };'],
		['object rest', 'const { ...copy } = ref;'],
		['sequence-tail members', 'const value = (0, ref).current;'],
		['sequence-tail spreads', 'const copy = { ...(0, ref) };'],
		['lazy state initializers', 'useState(() => ref.current);'],
	])('rejects %s during render', (_label, setup) => {
		const source = component(setup);
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(RENDER_REF_READ);
	});

	it('rejects a ref read used directly by rendered JSX', () => {
		const source = `"use strong";
import { useRef } from 'octane';
export function App() @{
  const ref = useRef(0);
  <p>{ref.current as string}</p>
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_REF_READ);
	});

	it.each([
		['named helpers', 'function read() { return ref.current; } const value = read();'],
		['argument aliases', 'function read(value) { return value.current; } const value = read(ref);'],
		['immediately invoked callbacks', 'const value = (() => ref.current)();'],
		['memo factories', 'const value = useMemo(() => ref.current, []);'],
		['invoked useCallback results', 'const read = useCallback(() => ref.current, []); read();'],
		[
			'destructured helper parameters',
			'function read({ current }) { return current; } const value = read(ref);',
		],
		[
			'default destructured helper parameters',
			'function read({ current } = ref) { return current; } const value = read();',
		],
	])('follows render-time ref reads through %s', (_label, setup) => {
		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).toThrow(
			RENDER_REF_READ,
		);
	});

	it('allows ref identities and reads in event, effect, cleanup, and deferred callbacks', () => {
		const source = `"use strong";
import { useRef, useEffect, useCallback } from 'octane';
export function App(props) @{
  const ref = useRef(null);
  const readLater = () => ref.current;
  const identity = { ref };
  useEffect(() => {
    const mounted = ref.current;
    setTimeout(() => ref.current, 0);
    return () => { const cleaned = ref.current; };
  });
  (async () => { await Promise.resolve(); const afterYield = ref.current; })();
  <button ref={ref} onClick={() => { const clicked = readLater(); }} />
}`;

		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it.each([
		['unrelated objects', 'const other = { current: 1 }; const value = other.current;'],
		['lexically shadowed refs', '{ const ref = { current: 1 }; const value = ref.current; }'],
		[
			'helper parameters with unrelated arguments',
			'function read(value) { return value.current; } const value = read({ current: 1 });',
		],
		[
			'destructured parameters with unrelated arguments',
			'function read({ current }) { return current; } const value = read({ current: 1 });',
		],
		['unknown computed keys', 'const key = props.field; const value = ref[key];'],
	])('preserves %s', (_label, setup) => {
		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).not.toThrow();
	});

	it.each([
		['aliased imports', "import { useRef as createRef } from 'octane';", 'createRef(0)'],
		['namespace imports', "import * as Octane from 'octane';", "Octane['useRef' as const](0)"],
	])('recognizes useRef through %s', (_label, imported, hook) => {
		const source = `"use strong";
${imported}
export function App() @{
  const ref = ${hook};
  <p>{ref.current as string}</p>
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_REF_READ);
	});

	it.each(['client', 'server'] as const)('preserves valid ref code in %s output', (mode) => {
		const source = component('const readLater = () => ref.current;');
		const standard = compile(source, '/src/App.tsrx', { mode });
		const strong = compile(source, '/src/App.tsrx', { mode, strong: true } as any);

		expect(strong.code).toBe(standard.code);
	});

	it.each(['ref.current = 1;', 'ref.current += 1;', 'ref.current++;'])(
		'keeps %s under the ref-write diagnostic',
		(write) => {
			const result = compileToVolarMappings(`"use strong";\n${component(write)}`, '/src/App.tsrx');
			expect(result.diagnostics.map(({ code }) => code)).toEqual([RENDER_REF_WRITE]);
		},
	);

	it('does not classify a deleted ref property as a read', () => {
		const result = compileToVolarMappings(
			`"use strong";\n${component('delete ref.current;')}`,
			'/src/App.tsrx',
		);
		expect(result.diagnostics.map(({ code }) => code)).not.toContain(RENDER_REF_READ);
	});

	it.each([
		{ mode: 'client', dev: true },
		{ mode: 'server', dev: false },
	])('enforces the same read diagnostic during $mode compilation', (options) => {
		expect(() =>
			compile(
				`"use strong";\n${component('const value = ref.current;')}`,
				'/src/App.tsrx',
				options,
			),
		).toThrow(RENDER_REF_READ);
	});

	it('reports the ref expression location to the compiler and Volar', () => {
		const source = `"use strong";\n${component('const value = ref.current;')}`;
		const position = source.indexOf('ref.current');

		try {
			compile(source, '/src/App.tsrx');
			throw new Error('expected a Strong render-time ref-read diagnostic');
		} catch (error: any) {
			expect(error).toMatchObject({
				code: RENDER_REF_READ,
				filename: '/src/App.tsrx',
				loc: { line: 5 },
			});
		}

		const result = compileToVolarMappings(source, '/src/App.tsrx');
		expect(result.diagnostics).toContainEqual(
			expect.objectContaining({
				code: RENDER_REF_READ,
				severity: 'error',
				filename: '/src/App.tsrx',
				start: expect.objectContaining({ line: 5 }),
			}),
		);
		expect(result.errors).toContainEqual(
			expect.objectContaining({
				code: RENDER_REF_READ,
				type: 'usage',
				fileName: '/src/App.tsrx',
				pos: position,
				loc: expect.objectContaining({ start: expect.objectContaining({ line: 5 }) }),
			}),
		);
	});

	it('enforces reads in plain hook modules and Octane TSX components', () => {
		const hook = `"use strong";
import { useRef } from 'octane';
export function useValue() {
  const ref = useRef(0);
  return ref.current;
}`;
		const component = `/** @jsxImportSource octane */
"use strong";
import { useRef } from 'octane';
export function App() {
  const ref = useRef(0);
  return <p>{ref.current}</p>;
}`;

		expect(() => slotHooks(hook, '/src/useValue.ts')).toThrow(RENDER_REF_READ);
		expect(() => compile(component, '/src/App.tsrx')).toThrow(RENDER_REF_READ);
	});
});

describe('Strong mode render-time state getters', () => {
	function component(setup: string): string {
		return `import { useState, useReducer, useLinkedState, useEffect, useCallback, useMemo } from 'octane';
export function App(props) @{
  ${setup}
  <div />
}`;
	}

	it('rejects a live state getter during render while compatibility remains live', () => {
		const source = `import { useState } from 'octane';
export function App() @{
  const [count, setCount, getCount] = useState(0);
  const latest = getCount();
  <button onClick={() => setCount(count + 1)}>{latest as string}</button>
}`;

		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(
			RENDER_STATE_GETTER_CALL,
		);
	});

	it.each([
		['useState', 'const [, , get] = useState(0); get();'],
		['useReducer', 'const [, , get] = useReducer((value) => value, 0); get();'],
		['useLinkedState', 'const [, , get] = useLinkedState(props.value, (value) => value); get();'],
	])('diagnoses the latest-value getter from %s', (_hook, setup) => {
		const source = component(setup);
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(
			RENDER_STATE_GETTER_CALL,
		);
	});

	it.each([
		['direct tuple indexing', 'const tuple = useState(0); tuple[2]();'],
		['a tuple alias', 'const tuple = useState(0); const pair = tuple; pair[2]();'],
		[
			'a constant computed index',
			'const tuple = useState(0); const index = 2 as const; tuple[index]?.();',
		],
		['a string index', "const tuple = useState(0); tuple['2']();"],
		['direct hook indexing', 'useState(0)[2]();'],
		['object destructuring', 'const { 2: get } = useState(0); get();'],
		['a computed object key', 'const { [2]: get } = useState(0); get();'],
		[
			'array destructuring of an alias',
			'const tuple = useState(0); const [, , get] = tuple; get();',
		],
		[
			'getter aliases',
			'const tuple = useState(0); const [, , get] = tuple; const latest = get; latest();',
		],
		['optional calls', 'const [, , get] = useState(0); get?.();'],
	])('follows state getter calls through %s', (_shape, setup) => {
		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).toThrow(
			RENDER_STATE_GETTER_CALL,
		);
	});

	it.each([
		['getter arguments', 'function read(getter) { return getter(); } read(getCount);'],
		['tuple arguments', 'function read(pair) { return pair[2](); } read(tuple);'],
		[
			'destructured tuple parameters',
			'function read([, , getter]) { return getter(); } read(tuple);',
		],
		['immediate callbacks', '((getter) => getter())(getCount);'],
		['memo calculations', 'useMemo(() => getCount(), []);'],
	])('follows render-time calls through %s', (_shape, expression) => {
		const setup = `const tuple = useState(0); const [, , getCount] = tuple; ${expression}`;
		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).toThrow(
			RENDER_STATE_GETTER_CALL,
		);
	});

	it.each([
		[
			'getter parameter',
			'const [, , get] = useState(0); function read(value = get) { return value(); } read(props.maybe);',
		],
		[
			'destructured tuple parameter',
			'const tuple = useState(0); function read([, , value] = tuple) { return value(); } read(props.maybe);',
		],
	])('checks a possible %s default when an argument can be undefined', (_shape, setup) => {
		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).toThrow(
			RENDER_STATE_GETTER_CALL,
		);
	});

	it.each([
		[
			'getter parameter',
			'const [, , get] = useState(0); function read(value = get) { return value(); } read(() => 1);',
		],
		[
			'destructured tuple parameter',
			'const tuple = useState(0); function read([, , value] = tuple) { return value(); } read([0, () => {}, () => 1]);',
		],
	])('allows a definitely provided safe %s argument', (_shape, setup) => {
		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).not.toThrow();
	});

	it.each([
		['aliased hook imports', "import { useState as createState } from 'octane';", 'createState(0)'],
		['namespace hook imports', "import * as Octane from 'octane';", 'Octane.useState(0)'],
	])('recognizes %s', (_shape, imported, hook) => {
		const source = `"use strong";
${imported}
export function App() @{
  const [, , get] = ${hook};
  <p>{get() as string}</p>
}`;
		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_STATE_GETTER_CALL);
	});

	it('keeps getters live in events, Effect Events, cleanup, and deferred callbacks', () => {
		const source = `"use strong";
import { useState, useEffect, useEffectEvent, useCallback } from 'octane';
export function App(props) @{
  const [count, setCount, getCount] = useState(0);
  const readLater = () => getCount();
  const readEvent = useEffectEvent(() => props.record(getCount()));
  useEffect(() => {
    readEvent();
    return () => { props.record(getCount()); };
  });
  setTimeout(() => props.record(getCount()), 0);
  Promise.resolve().then(() => props.record(getCount()));
  (async () => { await Promise.resolve(); props.record(getCount()); })();
  <button onClick={() => { setCount(count + 1); props.record(readLater()); }}>
    {count as string}
  </button>
}`;
		expectOnlyRenderScheduling(source, '/src/App.tsrx');
	});

	it.each([
		['unrelated tuple indexing', 'const tuple = [0, () => {}, () => 1]; tuple[2]();'],
		[
			'unrelated tuple arguments',
			'function read([, , getter]) { return getter(); } read([0, () => {}, () => 1]);',
		],
		[
			'shadowed getters',
			'const [, , getCount] = useState(0); { const getCount = () => 1; getCount(); }',
		],
		['unknown tuple keys', 'const tuple = useState(0); const key = props.index; tuple[key]();'],
	])('preserves %s', (_shape, setup) => {
		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).not.toThrow();
	});

	it.each(['client', 'server'] as const)('preserves valid getter code in %s output', (mode) => {
		const source = component('const [, , get] = useState(0); const readLater = () => get();');
		const standard = compile(source, '/src/App.tsrx', { mode });
		const strong = compile(source, '/src/App.tsrx', { mode, strong: true } as any);
		expect(strong.code).toBe(standard.code);
		expect(strong.diagnostics).toEqual(standard.diagnostics);
	});

	it('locates the getter call in compiler and Volar diagnostics', () => {
		const source = `"use strong";\n${component('const [, , getCount] = useState(0); getCount();')}`;
		const position = source.indexOf('getCount();');
		const result = compileToVolarMappings(source, '/src/App.tsrx');
		expect(result.diagnostics).toContainEqual(
			expect.objectContaining({
				code: RENDER_STATE_GETTER_CALL,
				severity: 'error',
				filename: '/src/App.tsrx',
				start: expect.objectContaining({ offset: position }),
				end: expect.objectContaining({ offset: position + 'getCount'.length }),
			}),
		);
		expect(result.errors).toContainEqual(
			expect.objectContaining({
				code: RENDER_STATE_GETTER_CALL,
				type: 'usage',
				fileName: '/src/App.tsrx',
				pos: position,
			}),
		);
	});

	it('enforces getters in plain custom hooks and Octane TSX components', () => {
		const plain = `"use strong";
import { useState } from 'octane';
export function useCurrent() {
  const [, , get] = useState(0);
  return get();
}`;
		const tsx = `/** @jsxImportSource octane */
"use strong";
import { useReducer } from 'octane';
export function App() {
  const [, , get] = useReducer((value) => value, 0);
  return <p>{get()}</p>;
}`;
		expect(() => slotHooks(plain, '/src/useCurrent.ts')).toThrow(RENDER_STATE_GETTER_CALL);
		expect(() => compile(tsx, '/src/App.tsrx')).toThrow(RENDER_STATE_GETTER_CALL);
	});
});

describe('Strong mode template switch arms', () => {
	it('allows an arm-local value to shadow mutable module state', () => {
		const source = `"use strong";
let revision = 0;
function advance() { revision++; }
export function App(props) @{
  @switch (props.kind) {
    @case 'current': {
      const revision = props.revision;
      <p>{revision as string}</p>
    }
    @default: { <p /> }
  }
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('checks a case test before entering its arm scope', () => {
		const source = `"use strong";
let revision = 0;
function advance() { revision++; }
export function App(props) @{
  @switch (props.kind) {
    @case revision: {
      const revision = props.revision;
      <p>{revision as string}</p>
    }
    @default: { <p /> }
  }
}`;
		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_MODULE_STATE_READ);
	});

	it.each([
		{ mode: 'client', dev: true },
		{ mode: 'server', dev: false },
	])('preserves valid switch output in $mode compilation', (options) => {
		const source = `let revision = 0;
function advance() { revision++; }
export function App(props) @{
  @switch (props.kind) {
    @case 'current': {
      const revision = props.revision;
      <p>{revision as string}</p>
    }
    @default: { <p /> }
  }
}`;
		const ordinary = compile(source, '/src/App.tsrx', options);
		const strong = compile(source, '/src/App.tsrx', { ...options, strong: true } as any);
		expect(strong.code).toBe(ordinary.code);
	});

	it.each([
		['refs', 'ref', 'const ref = useRef(0);', 'props.other', 'ref.current', RENDER_REF_READ],
		[
			'state getters',
			'getN',
			'const [, , getN] = useState(0);',
			'() => 1',
			'getN()',
			RENDER_STATE_GETTER_CALL,
		],
		[
			'state setters',
			'setN',
			'const [n, setN] = useState(0);',
			'() => {}',
			'setN(n + 1)',
			RENDER_STATE_UPDATE,
		],
		[
			'state arrays',
			'items',
			'const [items] = useState([1]);',
			'[2]',
			'items.push(3)',
			RENDER_SNAPSHOT_MUTATION,
		],
	])(
		'keeps %s from one arm visible in a sibling arm',
		(_shape, name, declaration, other, read, code) => {
			const source = `"use strong";
import { useRef, useState } from 'octane';
export function App(props) @{
  ${declaration}
  @switch (props.kind) {
    @case 'other': {
      const ${name} = ${other};
      <p>{String(${name})}</p>
    }
    @default: { <p>{String(${read})}</p> }
  }
}`;
			expect(() => compile(source, '/src/App.tsrx')).toThrow(code);
		},
	);

	it('does not treat a shadowed ref read as a render ref read', () => {
		const source = `"use strong";
import { useRef } from 'octane';
export function App(props) @{
  const ref = useRef(0);
  @switch (props.kind) {
    @case 'other': {
      const ref = props.other;
      <p>{ref.current as string}</p>
    }
    @default: { <p /> }
  }
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('follows an arm-local function called while rendering', () => {
		const source = `"use strong";
import { useRef } from 'octane';
export function App(props) @{
  const ref = useRef(0);
  @switch (props.kind) {
    @case 'read': {
      function read() { return ref.current; }
      <p>{read() as string}</p>
    }
    @default: { <p /> }
  }
}`;
		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_REF_READ);
	});

	it('keeps same-named bindings in separate arms when tracing a state updater', () => {
		const source = `"use strong";
import { useState } from 'octane';
export function App(props) @{
  @switch (props.kind) {
    @case 'update': {
      const [n, update] = useState(0);
      update(n + 1);
      <p />
    }
    @default: {
      const update = () => {};
      <p />
    }
  }
}`;
		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_STATE_UPDATE);
	});
});

describe('Strong mode render-time mutable module state reads', () => {
	function component(
		render: string,
		moduleSetup = 'let revision = 0; function advance() { revision++; }',
	) {
		return `${moduleSetup}
export function App(props) @{
  ${render}
}`;
	}

	it('rejects an updated module binding during render while compatibility remains live', () => {
		const source = component('<p>{revision as string}</p>');
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(
			RENDER_MODULE_STATE_READ,
		);
	});

	it.each([
		['a scalar read', 'const current = revision; <p>{current as string}</p>'],
		['an attribute value', '<p data-revision={revision} />'],
		[
			'a synchronous module helper',
			'function read() { return revision; } <p>{read() as string}</p>',
		],
		[
			'a helper argument',
			'function identity(value) { return value; } <p>{identity(revision) as string}</p>',
		],
		['an immediate callback', '<p>{(() => revision)() as string}</p>'],
		['a computed property', 'const record = {}; <p>{record[revision] as string}</p>'],
		[
			'an optional computed property',
			'const record = props.record; <p>{record?.[revision] as string}</p>',
		],
		['a memo calculation', 'useMemo(() => revision, []); <p />'],
	])('rejects a mutable module read through %s', (_shape, render) => {
		const source = `import { useMemo } from 'octane';\n${component(render)}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(
			RENDER_MODULE_STATE_READ,
		);
	});

	it.each([
		['a reassigned var', 'var revision = 0; function advance() { revision++; }'],
		[
			'a destructured let',
			'let { revision } = { revision: 0 }; function advance() { revision = 1; }',
		],
		['a reassigned exported let', 'export let revision = 0; function advance() { revision++; }'],
	])('tracks %s at module scope', (_shape, setup) => {
		expect(() =>
			compile(`"use strong";\n${component('<p>{revision as string}</p>', setup)}`, '/src/App.tsrx'),
		).toThrow(RENDER_MODULE_STATE_READ);
	});

	it.each(['(revision as number) += 1;', '(revision as number)++;'])(
		'rejects the module-state read in %s',
		(expression) => {
			const source = component(`${expression} <p />`);
			expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
			expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(
				RENDER_MODULE_STATE_READ,
			);
		},
	);

	it.each([
		[
			'an ordinary component tag',
			'let Current = () => <p />; Current = () => <span />;',
			'<Current />',
		],
		[
			'an optional component expression',
			'let Current = () => <p />; Current = () => <span />;',
			'const tag = Current?.displayName; <p>{tag as string}</p>',
		],
		[
			'an underscore-prefixed component tag',
			'let _Widget = () => <p />; _Widget = () => <span />;',
			'<_Widget />',
		],
		[
			'a dollar-prefixed component tag',
			'let $Widget = () => <p />; $Widget = () => <span />;',
			'<$Widget />',
		],
		[
			'a Unicode component tag',
			'let ÄWidget = () => <p />; ÄWidget = () => <span />;',
			'<ÄWidget />',
		],
		[
			'a lowercase member component tag',
			'let widget = { Part: () => <p /> }; widget = { Part: () => <span /> };',
			'<widget.Part />',
		],
	])('rejects a mutable module component through %s', (_shape, setup, render) => {
		const source = component(render, setup);
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(
			RENDER_MODULE_STATE_READ,
		);
	});

	it.each([
		['memo alias', "import { memo as wrap } from 'octane';", 'wrap(() => <p>{revision}</p>)'],
		[
			'memo namespace import',
			"import * as Octane from 'octane';",
			'Octane.memo(() => <p>{revision}</p>)',
		],
	])('checks module reads in a render root reached through %s', (_shape, imported, wrapped) => {
		const source = `${imported}
let revision = 0;
function advance() { revision++; }
export const App = ${wrapped};`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(
			RENDER_MODULE_STATE_READ,
		);
	});

	it('keeps module reads in events, Effect Events, cleanup, and deferred work legal', () => {
		const source = `"use strong";
import { useEffect, useEffectEvent } from 'octane';
let revision = 0;
function advance() { revision++; }
function readRevision() { return revision; }
export function App(props) @{
  const record = useEffectEvent(() => props.record(readRevision()));
  useEffect(() => {
    record();
    return () => props.record(revision);
  });
  setTimeout(() => props.record(revision), 0);
  Promise.resolve().then(() => props.record(revision));
  (async () => { await Promise.resolve(); props.record(revision); })();
  <button onClick={() => { advance(); props.record(readRevision()); }}>Check</button>
}`;
		expectOnlyRenderScheduling(source, '/src/App.tsrx');
	});

	it.each([
		[
			'a module binding that is never reassigned',
			'let revision = 0;',
			'<p>{revision as string}</p>',
		],
		[
			'a module constant object',
			'const revision = { value: 0 }; revision.value = 1;',
			'<p>{revision.value as string}</p>',
		],
		[
			'a local shadow',
			'let revision = 0; function advance() { revision++; }',
			'const revision = props.value; <p>{revision as string}</p>',
		],
		[
			'an unrelated prop',
			'let revision = 0; function advance() { revision++; }',
			'<p>{props.revision as string}</p>',
		],
		[
			'a hoisted local var',
			'let revision = 0; function advance() { revision++; }',
			'const old = revision; var revision = 1; <p>{old as string}</p>',
		],
		[
			'a module snapshot alias',
			'let revision = 0; function advance() { revision++; } const captured = revision;',
			'<p>{captured as string}</p>',
		],
		['an intrinsic tag', 'let Current = () => <p />; Current = () => <span />;', '<div />'],
		[
			'a shadowed component tag',
			'let Current = () => <p />; Current = () => <span />;',
			'const Current = props.Current; <Current />',
		],
		[
			'an optional chain that cannot evaluate its key',
			'let revision = 0; function advance() { revision++; }',
			'<p>{null?.[revision] as string}</p>',
		],
		[
			'an optional call that cannot evaluate its argument',
			'let revision = 0; function advance() { revision++; }',
			'null?.(revision); <p />',
		],
		[
			'an optional method that cannot evaluate its argument',
			'let revision = 0; function advance() { revision++; }',
			'null?.x(revision); <p />',
		],
		[
			'an optional call of a skipped member',
			'let revision = 0; function advance() { revision++; }',
			'(null?.x)?.(revision); <p />',
		],
		[
			'an optional property of a skipped member',
			'let revision = 0; function advance() { revision++; }',
			'(null?.x)?.[revision]; <p />',
		],
	])('allows %s', (_shape, setup, render) => {
		expect(() =>
			compile(`"use strong";\n${component(render, setup)}`, '/src/App.tsrx'),
		).not.toThrow();
	});

	it.each([
		['the `meta` name in `import.meta`', 'meta', 'const url = import.meta.url; <p>{url}</p>'],
		[
			'the `target` name in `new.target`',
			'target',
			'const ctor = new.target; <p>{ctor?.name as string}</p>',
		],
		[
			'a public class field name',
			'revision',
			'class Entry { revision = 1; } const entry = new Entry(); <p>{entry.revision as string}</p>',
		],
		[
			'a class method name',
			'revision',
			'class Entry { revision() { return 1; } } <p>{new Entry().revision() as string}</p>',
		],
		[
			'a class getter name',
			'revision',
			'class Entry { get revision() { return 1; } } <p>{new Entry().revision as string}</p>',
		],
		[
			'a named class expression binding',
			'revision',
			'const Entry = class revision { static self = revision; }; <p>{Entry.self.name}</p>',
		],
		['a break label', 'revision', 'revision: { break revision; } <p />'],
		[
			'a continue label',
			'revision',
			'revision: for (let index = 0; index < 1; index++) { continue revision; } <p />',
		],
	])('allows %s when a module variable has the same name', (_shape, name, render) => {
		const source = `let ${name} = 0; function advance() { ${name}++; }
export function App() @{
  ${render}
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).not.toThrow();
	});

	it.each([
		['a computed class field name', 'class Entry { [revision] = 1; } <p />'],
		['a computed class method name', 'class Entry { [revision]() { return 1; } } <p />'],
	])('rejects a real module binding read in %s', (_shape, render) => {
		const source = component(render);
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(
			RENDER_MODULE_STATE_READ,
		);
	});

	it('allows an instance field initializer that runs only in an event handler', () => {
		const source = `"use strong";
let revision = 0;
function advance() { revision++; }
export function App() @{
  class Entry { value = revision; }
  <button onClick={() => { const entry = new Entry(); advance(); return entry.value; }} />
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('checks static field initializers when the class is defined during render', () => {
		const source = `"use strong";
let revision = 0;
function advance() { revision++; }
export function App() @{
  class Entry { static value = revision; }
  <p>{Entry.value as string}</p>
}`;
		expect(() => compile(source, '/src/App.tsrx')).toThrow(RENDER_MODULE_STATE_READ);
	});

	it.each([
		['a class decorator', '@revision class Entry {}'],
		['a class field decorator', 'class Entry { @revision field = 1; }'],
		['a class method decorator', 'class Entry { @revision method() {} }'],
	])('rejects a module binding read in %s', (_shape, declaration) => {
		const source = `/** @jsxImportSource octane */
let revision = (value) => value;
function advance() { revision = (value) => value; }
export function App() { ${declaration} return <p />; }`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(
			RENDER_MODULE_STATE_READ,
		);
	});

	it('allows a parameter that shadows the mutable module binding', () => {
		const source = `"use strong";
let revision = 0;
function advance() { revision++; }
export function App(revision) @{ <p>{revision as string}</p> }`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it.each(['client', 'server'] as const)('preserves valid code in %s output', (mode) => {
		const source = component('<button onClick={() => revision++}>Update</button>');
		const ordinary = compile(source, '/src/App.tsrx', { mode });
		const strong = compile(source, '/src/App.tsrx', { mode, strong: true } as any);
		expect(strong.code).toBe(ordinary.code);
		expect(strong.diagnostics).toEqual(ordinary.diagnostics);
	});

	it('locates the authored module binding read in compiler and Volar diagnostics', () => {
		const source = `"use strong";\n${component('<p>{revision as string}</p>')}`;
		const offset = source.lastIndexOf('revision');
		try {
			compile(source, '/src/App.tsrx');
			throw new Error('expected a Strong render-time module state diagnostic');
		} catch (error: any) {
			expect(error).toMatchObject({
				code: RENDER_MODULE_STATE_READ,
				filename: '/src/App.tsrx',
			});
		}
		const mapped = compileToVolarMappings(source, '/src/App.tsrx');
		expect(mapped.diagnostics).toContainEqual(
			expect.objectContaining({
				code: RENDER_MODULE_STATE_READ,
				severity: 'error',
				filename: '/src/App.tsrx',
				start: expect.objectContaining({ offset }),
				end: expect.objectContaining({ offset: offset + 'revision'.length }),
			}),
		);
		expect(mapped.errors).toContainEqual(
			expect.objectContaining({
				code: RENDER_MODULE_STATE_READ,
				type: 'usage',
				fileName: '/src/App.tsrx',
				pos: offset,
			}),
		);
	});

	it('rejects mutable module reads in plain custom hooks and Octane TSX components', () => {
		const plain = `"use strong";
let revision = 0;
function advance() { revision++; }
export function useRevision() { return revision; }`;
		const tsx = `/** @jsxImportSource octane */
"use strong";
let revision = 0;
function advance() { revision++; }
export function App() { return <p>{revision}</p>; }`;
		expect(() => slotHooks(plain, '/src/useRevision.ts')).toThrow(RENDER_MODULE_STATE_READ);
		expect(() => compile(tsx, '/src/App.tsrx')).toThrow(RENDER_MODULE_STATE_READ);
	});
});

describe('Strong mode render-time ambient browser state reads', () => {
	function component(render: string, moduleSetup = '') {
		return `${moduleSetup}
export function App(props) @{
  ${render}
}`;
	}

	it('rejects ambient browser state during render while compatibility remains legal', () => {
		const source = 'export function App() @{ <p>{window.innerWidth as string}</p> }';
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(RENDER_AMBIENT_READ);
	});

	it.each([
		'window.innerWidth',
		'document.visibilityState',
		'localStorage.getItem("theme")',
		'sessionStorage.getItem("theme")',
		'navigator.language',
		'location.pathname',
		'matchMedia("(min-width: 600px)").matches',
		'globalThis.window.innerWidth',
		'globalThis.document.visibilityState',
		'globalThis.localStorage.getItem("theme")',
		'globalThis.sessionStorage.getItem("theme")',
		'globalThis.navigator.language',
		'globalThis.location.pathname',
		'globalThis.matchMedia("(min-width: 600px)").matches',
		'window["innerWidth"]',
		'globalThis["localStorage"].getItem("theme")',
		'window?.innerWidth',
		'globalThis?.["document"]?.visibilityState',
		'matchMedia?.("(min-width: 600px)")?.matches',
		'globalThis[props.key]',
		'typeof window',
		'(window as Window).innerWidth',
	])('rejects the ambient read %s', (expression) => {
		const source = component(`<p>{${expression} as string}</p>`);
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(RENDER_AMBIENT_READ);
	});

	it.each([
		['a local alias', 'const browser = window; <p>{browser.innerWidth as string}</p>'],
		[
			'destructuring during render',
			'const { localStorage: storage } = globalThis; <p>{storage.getItem("theme") as string}</p>',
		],
		[
			'an object shorthand value',
			'const environment = { navigator }; <p>{environment.navigator.language}</p>',
		],
		[
			'a computed object key',
			'const entries = { [location.pathname]: true }; <p>{Object.keys(entries)[0]}</p>',
		],
		[
			'an object spread',
			'const environment = { ...window }; <p>{environment.innerWidth as string}</p>',
		],
		[
			'a rest destructuring read',
			'const { Math, ...environment } = globalThis; <p>{environment.innerWidth as string}</p>',
		],
		['a global property update', 'globalThis.innerWidth++; <p />'],
		['a compound global property assignment', 'globalThis.innerWidth += 1; <p />'],
		[
			'an immediate callback',
			'const width = (() => window.innerWidth)(); <p>{width as string}</p>',
		],
		[
			'a memo calculation',
			'const width = useMemo(() => window.innerWidth, []); <p>{width as string}</p>',
		],
	])('rejects ambient browser state through %s', (_shape, render) => {
		const source = component(render, 'import { useMemo } from "octane";');
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(RENDER_AMBIENT_READ);
	});

	it.each([
		['a browser handle alias', 'const browser = window;', 'browser.innerWidth'],
		[
			'an alias of an alias',
			'const browser = window; const environment = browser;',
			'environment.innerWidth',
		],
		[
			'a destructured browser handle',
			'const { localStorage: storage } = globalThis;',
			'storage.getItem("theme")',
		],
		[
			'a browser function alias',
			'const query = window.matchMedia;',
			'query("(min-width: 600px)").matches',
		],
		[
			'a global object alias',
			'const environment = globalThis;',
			'environment.document.visibilityState',
		],
		[
			'a synchronous module helper',
			'function readWidth() { return window.innerWidth; }',
			'readWidth()',
		],
	])('follows %s into render', (_shape, setup, expression) => {
		const source = component(`<p>{${expression} as string}</p>`, setup);
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(RENDER_AMBIENT_READ);
	});

	it('follows a module browser alias declared after the render root', () => {
		const source = `${component('<p>{browser.innerWidth as string}</p>')}\nconst browser = window;`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(RENDER_AMBIENT_READ);
	});

	it('follows a computed module browser alias when its constant key follows the render root', () => {
		const source = `${component('<p>{browser.innerWidth as string}</p>')}
const key = "window";
const browser = globalThis[key];`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(RENDER_AMBIENT_READ);
	});

	it('allows a standard globalThis builtin when its constant key follows the render root', () => {
		const source = `${component('<p>{globalThis[key].max(1, 2) as string}</p>')}\nconst key = "Math";`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).not.toThrow();
	});

	it.each([
		['a concatenated key before render', 'const key = "JS" + "ON";', true],
		['a concatenated key after render', 'const key = "JS" + "ON";', false],
		['a template key before render', 'const part = "SON"; const key = `J${part}`;', true],
		['a template key after render', 'const part = "SON"; const key = `J${part}`;', false],
	])('allows a standard globalThis builtin through %s', (_shape, setup, before) => {
		const render = component('<p>{globalThis[key].stringify(props.value)}</p>');
		const source = before ? `${setup}\n${render}` : `${render}\n${setup}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).not.toThrow();
	});

	it('checks an ambient helper default when its argument may be undefined', () => {
		const helper = 'function read(root = globalThis) { return root.mutableCache; }';
		const source = component('<p>{read(props.root) as string}</p>', helper);
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(RENDER_AMBIENT_READ);
		const defined = component('<p>{read({ mutableCache: props.value }) as string}</p>', helper);
		expect(() => compile(`"use strong";\n${defined}`, '/src/App.tsrx')).not.toThrow();
	});

	it('allows a globalThis optional member read after await while checking window before await', () => {
		const source =
			'"use strong"; export async function useData() { return globalThis?.[await Promise.resolve("JSON")]; }';
		expect(() => slotHooks(source, '/src/useData.ts')).not.toThrow();
		expect(() => slotHooks(source.replace('globalThis?', 'window?'), '/src/useData.ts')).toThrow(
			RENDER_AMBIENT_READ,
		);
	});

	it.each([
		[
			'nested globalThis destructuring',
			'const { globalThis: { document: page } } = globalThis; <p>{page.title}</p>',
		],
		[
			'helper parameter destructuring',
			'function title({ document: page }) { return page.title; } <p>{title(globalThis)}</p>',
		],
		['a JSX spread', '<p {...globalThis} />'],
		['a nested globalThis JSX spread', '<p {...globalThis.globalThis} />'],
		['a nested globalThis component tag', '<globalThis.globalThis.Widget />'],
	])('rejects ambient browser state through %s', (_shape, render) => {
		const source = component(render);
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).toThrow(RENDER_AMBIENT_READ);
	});

	it('checks a compound assignment before its awaited value while allowing an awaited target', () => {
		const eager = component(
			'(async () => { globalThis.innerWidth += await props.value; })(); <p />',
		);
		const deferred = component('(async () => { globalThis[await props.key] += 1; })(); <p />');
		expect(() => compile(eager, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${eager}`, '/src/App.tsrx')).toThrow(RENDER_AMBIENT_READ);
		expect(() => compile(`"use strong";\n${deferred}`, '/src/App.tsrx')).not.toThrow();
	});

	it('keeps ambient reads in events, effects, cleanup, and deferred work legal', () => {
		const source = `"use strong";
import { useEffect } from 'octane';
const browser = window;
function readWidth() { return browser.innerWidth; }
export function App(props) @{
  useEffect(() => {
    props.record(document.visibilityState, readWidth());
    return () => props.record(location.pathname);
  });
  setTimeout(() => props.record(navigator.language), 0);
  Promise.resolve().then(() => props.record(localStorage.getItem("theme")));
  (async () => { await Promise.resolve(); props.record(sessionStorage.getItem("theme")); })();
  <button onClick={() => props.record(readWidth(), matchMedia("(min-width: 600px)").matches)}>Check</button>
}`;
		expectOnlyRenderScheduling(source, '/src/App.tsrx');
	});

	it('allows lazy state and reducer initializers while checking eager arguments and memo callbacks', () => {
		const source = `"use strong";
import { useState, useReducer, useMemo } from 'octane';
function initialWidth() { return window.innerWidth; }
export function App() @{
  const [width, _setWidth] = useState(initialWidth);
  const [theme, _setTheme] = useState(() => localStorage.getItem("theme"));
  const [language] = useReducer((value) => value, null, () => navigator.language);
  <p>{width as string}{theme as string}{language as string}</p>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() =>
			compile(
				source.replace('useState(initialWidth)', 'useState(initialWidth())'),
				'/src/App.tsrx',
			),
		).toThrow(RENDER_AMBIENT_READ);
		expect(() =>
			compile(
				source.replace('useState(initialWidth)', 'useMemo(initialWidth, [])'),
				'/src/App.tsrx',
			),
		).toThrow(RENDER_AMBIENT_READ);
	});

	it('allows subscribed browser snapshots with a server snapshot', () => {
		const source = `"use strong";
import { useSyncExternalStore } from 'octane';
function subscribe(notify) {
  window.addEventListener('resize', notify);
  return () => window.removeEventListener('resize', notify);
}
function readWidth() { return window.innerWidth; }
export function App() @{
  const width = useSyncExternalStore(subscribe, readWidth, () => 0);
  <p>{width as string}</p>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() =>
			compile(
				source.replace('subscribe, readWidth, () => 0', 'subscribe, window.readWidth, () => 0'),
				'/src/App.tsrx',
			),
		).toThrow(RENDER_AMBIENT_READ);
	});

	it.each([
		[
			'parameter shadows',
			'export function App({ window, document, localStorage, sessionStorage, navigator, location, matchMedia, globalThis }) @{ <p>{window.innerWidth + document.title + localStorage.value + sessionStorage.value + navigator.language + location.pathname + matchMedia() + globalThis.value as string}</p> }',
		],
		[
			'local shadows',
			component(
				'const window = props.window; const globalThis = props.environment; <p>{window.innerWidth + globalThis.navigator.language as string}</p>',
			),
		],
		[
			'a shadowed globalThis component namespace',
			'export function App({ globalThis }) @{ <globalThis.globalThis.Widget /> }',
		],
		[
			'imported shadows',
			component('<p>{location.pathname}</p>', 'import { location } from "./config";'),
		],
		[
			'catch binding shadows',
			component(
				'let title = ""; try { throw props.error; } catch (document) { title = document.message; } <p>{title}</p>',
			),
		],
		[
			'plain property, class, and label names',
			component(
				'const entry = { window: props.value }; class Entry { document = 1; location() { return 2; } } navigator: { break navigator; } <p data-window={entry.window}>{new Entry().document as string}</p>',
			),
		],
		[
			'a module scalar snapshot',
			component('<p>{width as string}</p>', 'const width = window.innerWidth;'),
		],
		[
			'standard globalThis builtins',
			component(
				'const value = globalThis.JSON.stringify(globalThis.Math.max(props.value, 0)); <p>{value}</p>',
			),
		],
		['a plain global property assignment', component('globalThis.innerWidth = props.width; <p />')],
		[
			'an unused cyclic module alias',
			component('<p />', 'const first = second; const second = first;'),
		],
		[
			'a statically skipped optional key and argument',
			component('null?.[window.innerWidth]; (null?.read)?.(document.title); <p />'),
		],
	])('allows %s', (_shape, source) => {
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(`"use strong";\n${source}`, '/src/App.tsrx')).not.toThrow();
	});

	it.each(['client', 'server'] as const)(
		'enforces ambient reads and preserves valid %s output',
		(mode) => {
			const invalid = component('<p>{window.innerWidth as string}</p>');
			expect(() => compile(invalid, '/src/App.tsrx', { mode, strong: true } as any)).toThrow(
				RENDER_AMBIENT_READ,
			);
			const source = component(
				'<button onClick={() => props.record(window.innerWidth)}>Check</button>',
			);
			const ordinary = compile(source, '/src/App.tsrx', { mode });
			const strong = compile(source, '/src/App.tsrx', { mode, strong: true } as any);
			expect(strong.code).toBe(ordinary.code);
			expect(strong.diagnostics).toEqual(ordinary.diagnostics);
		},
	);

	it('locates the ambient browser read in compiler and Volar diagnostics', () => {
		const source = `"use strong";\n${component('<p>{window.innerWidth as string}</p>')}`;
		const offset = source.lastIndexOf('window');
		try {
			compile(source, '/src/App.tsrx');
			throw new Error('expected a Strong render-time ambient read diagnostic');
		} catch (error: any) {
			expect(error).toMatchObject({ code: RENDER_AMBIENT_READ, filename: '/src/App.tsrx' });
		}
		const mapped = compileToVolarMappings(source, '/src/App.tsrx');
		expect(mapped.diagnostics).toContainEqual(
			expect.objectContaining({
				code: RENDER_AMBIENT_READ,
				severity: 'error',
				filename: '/src/App.tsrx',
				start: expect.objectContaining({ offset }),
			}),
		);
		expect(mapped.errors).toContainEqual(
			expect.objectContaining({
				code: RENDER_AMBIENT_READ,
				type: 'usage',
				fileName: '/src/App.tsrx',
				pos: offset,
			}),
		);
	});

	it('rejects ambient reads in plain custom hooks and Octane TSX components', () => {
		const plain = '"use strong"; export function useViewportWidth() { return window.innerWidth; }';
		const tsx =
			'/** @jsxImportSource octane */\n"use strong"; export function App() { return <p>{document.visibilityState}</p>; }';
		expect(() => slotHooks(plain, '/src/useViewportWidth.ts')).toThrow(RENDER_AMBIENT_READ);
		expect(() => compile(tsx, '/src/App.tsrx')).toThrow(RENDER_AMBIENT_READ);
		expect(compileToVolarMappings(tsx, '/src/App.tsrx').diagnostics).toContainEqual(
			expect.objectContaining({ code: RENDER_AMBIENT_READ, severity: 'error' }),
		);
	});
});

describe('Strong mode returned callbacks and Effect Events', () => {
	const imports =
		'useState, useRef, useCallback, useMemo, useEffectEvent, useEffect, useLayoutEffect, useInsertionEffect, useImperativeHandle';

	function component(setup: string, hookImports = imports): string {
		return `import { ${hookImports} } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  const ref = useRef(0);
  ${setup}
  <button onClick={() => setCount(count + 1)}>{count as string}</button>
}`;
	}

	it.each([
		['useCallback result', 'const update = useCallback(() => setCount(1), []); update();'],
		['memoized setter', 'const update = useCallback(setCount, []); update(1);'],
		['immediately called useCallback result', 'useCallback(() => setCount(1), [])();'],
		[
			'immutable callback aliases',
			'const update = useCallback(() => setCount(1), []); const alias = update; alias();',
		],
		[
			'local callback helpers',
			'const update = useCallback(() => setCount(1), []); function apply() { update(); } apply();',
		],
		[
			'conditional callback choices',
			'const update = useCallback(() => setCount(1), []); const selected = props.enabled ? update : () => {}; selected();',
		],
		['useMemo result', 'const update = useMemo(() => () => setCount(1), []); update();'],
		['memo-returned setter', 'const update = useMemo(() => setCount, []); update(1);'],
		[
			'named memo factories',
			'function makeUpdate() { return () => setCount(1); } const update = useMemo(makeUpdate, []); update();',
		],
		[
			'block-bodied memo factories',
			'const update = useMemo(() => { const apply = () => setCount(1); return apply; }, []); update();',
		],
		[
			'conditionally returned callbacks',
			'const update = useMemo(() => props.enabled ? () => setCount(1) : () => {}, [props.enabled]); update();',
		],
		[
			'factory parameters receiving a setter',
			'function makeUpdate(apply) { return () => apply(1); } const update = useMemo(() => makeUpdate(setCount), []); update();',
		],
	])('rejects render state updates through %s', (_label, setup) => {
		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).toThrow(
			RENDER_STATE_UPDATE,
		);
	});

	it.each([
		['useCallback', 'useCallback(() => setCount(1), [])'],
		['useEffectEvent', 'useEffectEvent(() => setCount(1))'],
		['useMemo returned callback', 'useMemo(() => () => setCount(1), [])'],
	])('rejects synchronous effect updates through %s', (_label, initializer) => {
		for (const effect of ['useEffect', 'useLayoutEffect', 'useInsertionEffect']) {
			for (const callback of ['() => update()', 'update']) {
				const setup = `const update = ${initializer}; ${effect}(${callback}, []);`;
				expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).toThrow(
					EFFECT_STATE_UPDATE,
				);
			}
		}
	});

	it.each([
		[
			'aliased callback imports',
			'useState, useRef, useCallback as callback, useEffect as effect',
			'const update = callback(() => setCount(1), []); const alias = update; effect(alias, []);',
		],
		[
			'aliased Effect Event imports',
			'useState, useRef, useEffectEvent as effectEvent, useEffect as effect',
			'const update = effectEvent(() => setCount(1)); function apply() { update(); } effect(apply, []);',
		],
		[
			'aliased memo imports',
			'useState, useRef, useMemo as memo, useEffect as effect',
			'const update = memo(() => () => setCount(1), []); const selected = props.enabled ? update : () => {}; effect(selected, []);',
		],
	])('recognizes synchronous effect updates through %s', (_label, hookImports, setup) => {
		expect(() =>
			compile(`"use strong";\n${component(setup, hookImports)}`, '/src/App.tsrx'),
		).toThrow(EFFECT_STATE_UPDATE);
	});

	it('recognizes returned callbacks from namespace hook imports', () => {
		const source = `"use strong";
import * as Octane from 'octane';
export function App(props) @{
  const [, setCount] = Octane.useState(0);
  const update = Octane['useCallback' as const](() => setCount(1), []);
  const selected = props.enabled ? update : () => {};
  Octane.useEffect(selected, []);
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(EFFECT_STATE_UPDATE);
	});

	it.each([
		['useCallback', 'useCallback(() => { ref.current = 1; }, [])'],
		['useMemo returned callback', 'useMemo(() => () => { ref.current = 1; }, [])'],
	])('rejects render ref writes through %s', (_label, initializer) => {
		const setup = `const write = ${initializer}; const alias = write; alias();`;
		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).toThrow(
			RENDER_REF_WRITE,
		);
	});

	it.each([
		['direct calls', 'const read = useEffectEvent(() => count); read();'],
		['immediate hook results', 'useEffectEvent(() => count)();'],
		['immutable aliases', 'const read = useEffectEvent(() => count); const alias = read; alias();'],
		[
			'local helpers',
			'const read = useEffectEvent(() => count); function readNow() { return read(); } readNow();',
		],
		[
			'conditional choices',
			'const read = useEffectEvent(() => count); const selected = props.enabled ? read : () => count; selected();',
		],
		['memo factories', 'const read = useEffectEvent(() => count); useMemo(read, []);'],
		['state initializers', 'const read = useEffectEvent(() => count); useState(read);'],
		[
			'memoized Effect Events',
			'const read = useEffectEvent(() => count); const alias = useCallback(read, []); alias();',
		],
	])('rejects render-time Effect Event invocation through %s', (_label, setup) => {
		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).toThrow(
			RENDER_EFFECT_EVENT_CALL,
		);
	});

	it.each([
		['useEffect', 'useEffect(() => {}, [event]);'],
		['useLayoutEffect', 'useLayoutEffect(() => {}, [event]);'],
		['useInsertionEffect', 'useInsertionEffect(() => {}, [event]);'],
		['useMemo', 'useMemo(() => count, [event]);'],
		['useCallback', 'useCallback(() => count, [event]);'],
		['useImperativeHandle', 'useImperativeHandle(props.handle, () => ({}), [event]);'],
	])('rejects explicit Effect Event dependencies in %s', (_label, hook) => {
		const setup = `const event = useEffectEvent(() => count); ${hook}`;
		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).toThrow(
			EFFECT_EVENT_DEPENDENCY,
		);
	});

	it('recognizes aliases and namespace imports in Effect Event dependencies', () => {
		const source = `"use strong";
import { useEffectEvent as effectEvent } from 'octane';
import * as Octane from 'octane';
export function App(props) @{
  const event = effectEvent(() => props.value);
  const alias = event;
  Octane['useLayoutEffect' as const](() => {}, [alias as typeof alias]);
  <div />
}`;

		expect(() => compile(source, '/src/App.tsrx')).toThrow(EFFECT_EVENT_DEPENDENCY);
	});

	it('keeps callback creation, event handlers, cleanup, and subscription invocation legal', () => {
		const source = `"use strong";
import { ${imports} } from 'octane';
export function App(props) @{
  const [count, setCount] = useState(0);
  const ref = useRef(0);
  const update = () => setCount(count + 1);
  const event = useEffectEvent(() => setCount(count + 1));
  const memoized = () => setCount((current) => current + 1);
  useEffect(() => {
    props.subscribe(update);
    props.subscribe(event);
    props.subscribe(memoized);
    return () => { update(); event(); memoized(); };
  });
  useEffect(() => { ref.current = count; });
  <button ref={props.buttonRef} onClick={event}>{count as string}</button>
}`;

		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('keeps returned callbacks legal after asynchronous work has yielded', () => {
		const setup = `const update = () => setCount(1);
  const event = useEffectEvent(() => setCount(1));
  const memoized = () => setCount(1);
  (async () => { await Promise.resolve(); update(); event(); memoized(); })();
  useEffect(() => {
    const controller = new AbortController();
    (async () => { await load(controller.signal); update(); event(); memoized(); })();
    return () => controller.abort();
  });`;

		expect(() =>
			compile(
				`"use strong";\nimport { load } from './load';\n${component(setup)}`,
				'/src/App.tsrx',
			),
		).not.toThrow();
	});

	it('does not execute a factory-returned callback until the result is invoked', () => {
		const setup = `function makeUpdate(apply) { return () => apply(1); }
  const update = makeUpdate(setCount);
  const event = useEffectEvent(update);
  useEffect(() => () => event());`;

		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).not.toThrow();
	});

	it.each([
		[
			'separate factory captures',
			`function makeUpdate(apply) { return () => apply(1); }
  const deferred = makeUpdate(setCount);
  const safe = makeUpdate(() => {});
  safe();
  useEffect(() => deferred);`,
		],
		[
			'reassigned factory parameters',
			`function makeUpdate(apply) { apply = () => {}; return () => apply(1); }
  const safe = makeUpdate(setCount);
  safe();`,
		],
		[
			'overridden factory returns',
			`const safe = (() => {
    try { return () => setCount(1); }
    finally { return () => {}; }
  })();
  safe();`,
		],
		[
			'asynchronous factory results',
			`const pending = (async () => () => setCount(1))();
  useEffect(() => { pending.then((update) => update()); });`,
		],
		[
			'generator factory results',
			`const iterator = (function* () { return () => setCount(1); })();
  useEffect(() => () => { iterator.next().value?.(); });`,
		],
	])('does not invent synchronous writes from %s', (_label, setup) => {
		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).not.toThrow();
	});

	it('keeps shadowed hooks and opaque callback results legal', () => {
		const source = `"use strong";
import { useState, useRef, useMemo, useEffect, useEffectEvent as octaneEvent } from 'octane';
import { makeCallback } from './external';
function useCallback(callback) { return () => {}; }
function useEffectEvent(callback) { return () => {}; }
export function App(props) @{
  const [count, setCount] = useState(0);
  const ref = useRef(0);
  const ignored = useCallback(() => setCount(1));
  const unrelated = useEffectEvent(() => { ref.current = 1; });
  ignored();
  unrelated();
  const external = props.makeCallback();
  const unknown = makeCallback(() => setCount(1));
  external();
  unknown();
  function makeUpdate(setCount) { return () => setCount(1); }
  const safe = makeUpdate(props.onUpdate);
  safe();
  const event = octaneEvent(() => props.value);
  useEffect(() => { props.register(event); });
  <div>{count as string}</div>
}`;

		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('keeps inferred dependencies, ordinary callbacks, and deferred ref writes legal', () => {
		const setup = `const event = useEffectEvent(() => count);
  const callback = () => props.value;
  const write = () => { ref.current = count; };
  useEffect(() => { props.register(event); });
  useEffect(() => { write(); props.record(callback()); });
  const alias = callback;`;

		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).not.toThrow();
	});

	it.each([
		['a return', 'const update = () => { return; setCount(1); }; update();'],
		['a false branch', 'const update = () => { if (false) setCount(1); }; update();'],
		['short-circuiting', 'const update = () => false && setCount(1); update();'],
	])('does not report callback writes made unreachable by %s', (_label, setup) => {
		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).not.toThrow();
	});

	it.each([
		['a later return', 'const update = useCallback(() => { setCount(1); return; }, []); update();'],
		[
			'a possible branch',
			'const update = useCallback(() => { if (props.enabled) setCount(1); }, []); update();',
		],
		['a true operand', 'const update = useCallback(() => true && setCount(1), []); update();'],
	])('still reports callback writes reachable before %s', (_label, setup) => {
		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).toThrow(
			RENDER_STATE_UPDATE,
		);
	});

	it.each([
		[
			'reassigned function declarations',
			'function update() { setCount(1); } update = () => {}; update();',
		],
		[
			'initialized function/var redeclarations',
			'function run() { function update() { setCount(1); } var update = () => {}; update(); } run();',
		],
		[
			'reassigned call parameters',
			'function invoke(apply) { apply = () => {}; apply(); } invoke(setCount);',
		],
		[
			'parameter/function redeclarations',
			'function invoke(apply) { function apply() {} apply(); } invoke(setCount);',
		],
		[
			'for-of writes to a function',
			'function update() { setCount(1); } for (update of [() => {}]) {} update();',
		],
		[
			'for-of var writes to a parameter',
			'function invoke(apply) { for (var apply of [() => {}]) {} apply(); } invoke(setCount);',
		],
	])('does not retain stale callable proofs across %s', (_label, setup) => {
		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).not.toThrow();
	});

	it.each([
		[
			'uninitialized block vars sharing a parameter',
			'function invoke(apply) { { var apply; } apply(1); } invoke(setCount);',
		],
		[
			'uninitialized vars sharing a function declaration',
			'function run() { function update() { setCount(1); } var update; update(); } run();',
		],
		[
			'writes to a shadowing iteration binding',
			'function invoke(apply) { for (let apply of [() => {}]) { apply = () => {}; } apply(1); } invoke(setCount);',
		],
		[
			'writes to a shadowing block binding',
			'function update() { setCount(1); } { let update = () => {}; update = () => {}; } update();',
		],
	])('preserves callable proofs through %s', (_label, setup) => {
		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).toThrow(
			RENDER_STATE_UPDATE,
		);
	});

	it("follows conditional factory returns using each call's arguments", () => {
		const make = `function make(enabled, apply) {
    if (enabled) return () => apply(1);
    return () => {};
  }`;
		const unsafe = `${make} const update = useMemo(() => make(true, setCount), []); update();`;
		const safe = `${make} const update = make(false, setCount); update();`;

		expect(() => compile(`"use strong";\n${component(unsafe)}`, '/src/App.tsrx')).toThrow(
			RENDER_STATE_UPDATE,
		);
		expect(() => compile(`"use strong";\n${component(safe)}`, '/src/App.tsrx')).not.toThrow();
	});

	it('keeps the fallback of an optional factory call reachable', () => {
		const setup = `const factory = props.enabled ? () => () => {} : null;
  const selected = factory?.();
  const update = selected ?? setCount;
  update(1);`;

		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).toThrow(
			RENDER_STATE_UPDATE,
		);
	});

	it('preserves a known non-callable factory result when selecting a callback', () => {
		const setup = `const disabled = (() => false)();
  const update = disabled ? setCount : () => {};
  update(1);`;

		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).not.toThrow();
	});

	it('respects function-hoisted vars that shadow an outer setter', () => {
		const setup = `const outer = setCount;
  function make() {
    if (false) { var outer; }
    return () => outer?.(1);
  }
  const update = make();
  update();`;

		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).not.toThrow();
	});

	it.each([
		[
			'vars hoisted from a body branch',
			'const outer = setCount; function run(value = outer(1)) { if (false) { var outer; } } run();',
		],
		[
			'uninitialized body vars',
			'const outer = setCount; function run(value = outer(1)) { var outer; } run();',
		],
		[
			'explicitly undefined arguments',
			'const outer = setCount; function run(value = outer(1)) { var outer; } run(undefined);',
		],
	])('resolves executing parameter defaults outside %s', (_label, setup) => {
		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).toThrow(
			RENDER_STATE_UPDATE,
		);
	});

	it.each([
		[
			'a supplied non-undefined argument',
			'const outer = setCount; function run(value = outer(1)) { var outer; } run(0);',
		],
		[
			'an earlier supplied parameter',
			'const outer = setCount; function run(outer, value = outer(1)) {} run(() => {});',
		],
		[
			'an earlier defaulted parameter',
			'const outer = setCount; function run(outer = () => {}, value = outer(1)) {} run();',
		],
		[
			'a body var redeclaring a supplied parameter',
			'const outer = setCount; function run(outer, value = outer(1)) { var outer; } run(() => {});',
		],
	])('does not invent parameter-default writes with %s', (_label, setup) => {
		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).not.toThrow();
	});

	it('skips a parameter default for a null-or-callback argument', () => {
		const setup = `const value = props.enabled ? null : () => {};
  function run(value = setCount(1)) {}
  run(value);`;

		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).not.toThrow();
	});

	it('keeps a parameter default reachable for an undefined-or-callback argument', () => {
		const setup = `const value = props.enabled ? undefined : () => {};
  function run(value = setCount(1)) {}
  run(value);`;

		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).toThrow(
			RENDER_STATE_UPDATE,
		);
	});

	it.each(['{}', '[]'])(
		'preserves the truthiness of %s passed to a callback factory',
		(argument) => {
			const setup = `function make(value) { return value ? () => {} : setCount; }
  const update = make(${argument});
  update(1);`;

			expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).not.toThrow();
		},
	);

	it('does not invent a factory return after complementary branches both return', () => {
		const setup = `const noop = () => {};
  const bad = () => setCount(1);
  function make(enabled) {
    if (enabled) return noop;
    if (!enabled) return noop;
    return bad;
  }
  const update = make(props.enabled);
  update();`;

		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).not.toThrow();
	});

	it.each([
		['optional calls', 'const event = useEffectEvent(() => count); event?.();'],
		['tagged calls', 'const event = useEffectEvent(() => count); event`value`;'],
	])('rejects render-time Effect Events used in %s', (_label, setup) => {
		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).toThrow(
			RENDER_EFFECT_EVENT_CALL,
		);
	});

	it.each([
		[
			'render callbacks',
			'const tag = useCallback((strings, apply) => apply(1), []); tag`${setCount}`;',
			RENDER_STATE_UPDATE,
		],
		[
			'Effect Events during effect setup',
			'const tag = useEffectEvent((strings, apply) => apply(1)); useEffect(() => { tag`${setCount}`; }, []);',
			EFFECT_STATE_UPDATE,
		],
	])('tracks tagged-template arguments passed to %s', (_label, setup, code) => {
		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).toThrow(code);
	});

	it('distinguishes Effect Event dependency values from ordinary callback wrappers', () => {
		const actual = `const event = useEffectEvent(() => count);
  function identity(value) { return value; }
  const selected = useMemo(() => identity(event), []);
  useEffect(() => {}, [selected]);`;
		const wrapped = `const event = useEffectEvent(() => count);
  const wrapper = () => event();
  useEffect(() => { props.register(wrapper, () => event(), false ? event : wrapper); });`;

		expect(() => compile(`"use strong";\n${component(actual)}`, '/src/App.tsrx')).toThrow(
			EFFECT_EVENT_DEPENDENCY,
		);
		expect(() => compile(`"use strong";\n${component(wrapped)}`, '/src/App.tsrx')).not.toThrow();
	});

	it.each([
		[
			'generator callback creation',
			'const make = function* () { setCount(1); }; const iterator = make(); useEffect(() => () => { iterator.next(); });',
		],
		[
			'asynchronous callbacks after yielding',
			'const update = async (signal) => { await props.load(signal); setCount(1); }; useEffect(() => { const controller = new AbortController(); update(controller.signal); return () => controller.abort(); });',
		],
		[
			'optional calls after yielding',
			'const event = useEffectEvent(() => count); (async () => { event?.(await Promise.resolve()); })();',
		],
		[
			'tagged calls after yielding',
			'const event = useEffectEvent(() => count); (async () => { event`${await Promise.resolve()}`; })();',
		],
		[
			'recursive factory returns',
			'function make(recur) { if (recur) return make(false); return () => {}; } const update = make(true); update();',
		],
		[
			'mutually recursive factory returns',
			'function first(recur) { if (recur) return second(false); return () => {}; } function second(recur) { if (recur) return first(false); return () => {}; } const update = first(true); update();',
		],
	])('keeps %s legal without inventing synchronous execution', (_label, setup) => {
		expect(() => compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx')).not.toThrow();
	});

	it('finishes repeated optional self-return calls and still checks later writes', () => {
		const setup = `function next() { return next; }
  const result = next${'?.()'.repeat(8)};
  result?.();`;
		const valid = compile(`"use strong";\n${component(setup)}`, '/src/App.tsrx');

		expect(valid.diagnostics).toEqual([]);
		expect(() =>
			compile(`"use strong";\n${component(`${setup}\n  setCount(1);`)}`, '/src/App.tsrx'),
		).toThrow(RENDER_STATE_UPDATE);
	});

	it.each([
		[
			'returned state updater',
			'const update = useCallback(() => setCount(1), []); update();',
			RENDER_STATE_UPDATE,
		],
		[
			'Effect Event invocation',
			'const event = useEffectEvent(() => count); event();',
			RENDER_EFFECT_EVENT_CALL,
		],
		[
			'Effect Event dependency',
			'const event = useEffectEvent(() => count); useEffect(() => {}, [event]);',
			EFFECT_EVENT_DEPENDENCY,
		],
	])('preserves compatibility behavior for %s until opted in', (_label, setup, code) => {
		const source = component(setup);
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(source, '/src/App.tsrx', { strong: false } as any)).not.toThrow();
		expect(() => compile(source, '/src/App.tsrx', { strong: true } as any)).toThrow(code);
		expect(() =>
			compile(`"use strong";\n${source}`, '/src/App.tsrx', { strong: false } as any),
		).toThrow(code);
	});

	it.each([
		[
			'returned callback render writes',
			'const update = useCallback(() => setCount(1), []); update();',
			RENDER_STATE_UPDATE,
		],
		[
			'memo-returned effect callbacks',
			'const update = useMemo(() => () => setCount(1), []); useEffect(update, []);',
			EFFECT_STATE_UPDATE,
		],
		[
			'Effect Event render calls',
			'const event = useEffectEvent(() => count); event();',
			RENDER_EFFECT_EVENT_CALL,
		],
		[
			'Effect Event dependencies',
			'const event = useEffectEvent(() => count); useEffect(() => {}, [event]);',
			EFFECT_EVENT_DEPENDENCY,
		],
	])('publishes matching plain TypeScript and editor errors for %s', (_label, setup, code) => {
		const source = `"use strong";
import { ${imports} } from 'octane';
export function useCounter(props) {
  const [count, setCount] = useState(0);
  const ref = useRef(0);
  ${setup}
  return count;
}`;
		const editorSource = `"use strong";\n${component(setup)}`;
		const result = compileToVolarMappings(editorSource, '/src/App.tsrx');

		expect(() => slotHooks(source, '/src/useCounter.ts')).toThrow(code);
		expect(result.diagnostics).toContainEqual(
			expect.objectContaining({ code, severity: 'error', filename: '/src/App.tsrx' }),
		);
		expect(result.errors).toContainEqual(
			expect.objectContaining({ code, type: 'usage', fileName: '/src/App.tsrx' }),
		);
	});

	it.each([
		{ mode: 'client', dev: true },
		{ mode: 'client', dev: false },
		{ mode: 'server', dev: true },
		{ mode: 'server', dev: false },
	])('enforces Effect Event diagnostics in $mode compilation with dev=$dev', (options) => {
		const render = component('const event = useEffectEvent(() => count); event();');
		const dependency = component(
			'const event = useEffectEvent(() => count); useEffect(() => {}, [event]);',
		);

		expect(() => compile(`"use strong";\n${render}`, '/src/App.tsrx', options)).toThrow(
			RENDER_EFFECT_EVENT_CALL,
		);
		expect(() => compile(`"use strong";\n${dependency}`, '/src/App.tsrx', options)).toThrow(
			EFFECT_EVENT_DEPENDENCY,
		);
	});

	it.each([
		['alias();', RENDER_EFFECT_EVENT_CALL],
		['useEffect(() => {}, [alias]);', EFFECT_EVENT_DEPENDENCY],
	])('locates %s at the authored use, not its declaration', (statement, code) => {
		const source = `"use strong";
import { useEffect, useEffectEvent } from 'octane';
export function App(props) @{
  const event = useEffectEvent(() => props.value);
  const alias = event;
  ${statement}
  <div />
}`;
		const start = source.lastIndexOf('alias');
		let failure: unknown;
		try {
			compile(source, '/src/App.tsrx');
		} catch (error) {
			failure = error;
		}
		expect(failure).toMatchObject({
			code,
			filename: '/src/App.tsrx',
			pos: start,
			end: start + 'alias'.length,
		});
		expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toContainEqual(
			expect.objectContaining({
				code,
				start: expect.objectContaining({ offset: start, line: 6 }),
				end: expect.objectContaining({ offset: start + 'alias'.length, line: 6 }),
			}),
		);
	});
});

describe('Strong mode built-in hooks under another name', () => {
	// What a bundler proves about `@kit/utils`: it re-exports or aliases these
	// built-ins (see the bundler and analyze suites for the proof itself).
	const builtinHookImports = [
		{ source: '@kit/utils', imported: 'useIsoLayoutEffect', hook: 'useLayoutEffect' },
		{ source: '@kit/utils', imported: 'useBox', hook: 'useRef' },
	];
	const component = (imports: string, effect: string, ref: string) => `${imports}
import { useState } from 'octane';
export function Panel(props: { a: number; b: number }) @{
  const [x, setX] = useState(0);
  const box = ${ref}(0);
  ${effect}(() => { setX(props.a); }, [props.b]);
  <div>{(x + box.current) as unknown as string}</div>
}`;
	const direct = component(
		"import { useLayoutEffect, useRef } from 'octane';",
		'useLayoutEffect',
		'useRef',
	);
	const aliased = component(
		"import { useIsoLayoutEffect, useBox } from '@kit/utils';",
		'useIsoLayoutEffect',
		'useBox',
	);
	// The alias names are longer, so only columns differ.
	const findings = (
		diagnostics: readonly { code: string; message: string; start: { line: number } }[],
	) => diagnostics.map(({ code, message, start }) => ({ code, message, line: start.line }));

	it('reports what a direct call reports, with the same codes, messages, and lines', () => {
		const expected = findings(
			collectDiagnostics(direct, '/src/Panel.tsrx', { strong: true }).diagnostics,
		);
		expect(new Set(expected.map(({ code }) => code))).toEqual(
			new Set([RENDER_REF_READ, EFFECT_STATE_UPDATE, 'OCTANE_STRONG_EXPLICIT_DEPENDENCIES']),
		);
		const options = { strong: true, builtinHookImports };
		expect(findings(collectDiagnostics(aliased, '/src/Panel.tsrx', options).diagnostics)).toEqual(
			expected,
		);
		expect(() => compile(aliased, '/src/Panel.tsrx', options)).toThrow(EFFECT_STATE_UPDATE);
		// The editor reports the same findings from the same facts.
		expect(
			findings(compileToVolarMappings(aliased, '/src/Panel.tsrx', options).diagnostics),
		).toEqual(
			findings(compileToVolarMappings(direct, '/src/Panel.tsrx', { strong: true }).diagnostics),
		);
		// One module alone cannot see what `@kit/utils` exports, so it trusts the import.
		expect(collectDiagnostics(aliased, '/src/Panel.tsrx', { strong: true }).diagnostics).toEqual(
			[],
		);
	});

	it('checks plain Strong hook modules through the alias', () => {
		const hook = `"use strong";
import { useState } from 'octane';
import { useIsoLayoutEffect } from '@kit/utils';
export function usePanel(a: number, b: number) {
  const [x, setX] = useState(0);
  useIsoLayoutEffect(() => { setX(a); }, [b]);
  return x;
}`;
		expect(() => slotHooks(hook, '/src/usePanel.ts', { builtinHookImports })).toThrow(
			EFFECT_STATE_UPDATE,
		);
		expect(() => slotHooks(hook, '/src/usePanel.ts')).not.toThrow();
	});

	it('leaves the compiled output of valid modules unchanged', () => {
		const valid = `import { useIsoLayoutEffect, useBox } from '@kit/utils';
export function Focus(props: { label: string }) @{
  const box = useBox<HTMLButtonElement | null>(null);
  useIsoLayoutEffect(() => { box.current?.focus(); });
  <button ref={box}>{props.label}</button>
}`;
		for (const mode of ['client', 'server'] as const) {
			const options = { strong: true, mode, dev: mode === 'client' };
			expect(compile(valid, '/src/Focus.tsrx', { ...options, builtinHookImports }).code).toBe(
				compile(valid, '/src/Focus.tsrx', options).code,
			);
		}
		const hook = `"use strong";
import { useIsoLayoutEffect } from '@kit/utils';
export function useFocus(box: { current: HTMLElement | null }) {
  useIsoLayoutEffect(() => { box.current?.focus(); });
}`;
		expect(slotHooks(hook, '/src/useFocus.ts', { builtinHookImports })?.code).toBe(
			slotHooks(hook, '/src/useFocus.ts')?.code,
		);
	});
});

describe('OCTANE_STRONG_DERIVED_WRITE', () => {
	const DERIVED_WRITE = 'OCTANE_STRONG_DERIVED_WRITE';

	it.each([
		[
			'module-scope derived$ calling signal$.set()',
			`import { derived$, signal$ } from 'octane/signals';
const count$ = signal$(0);
const mirror$ = signal$(0);
export const doubled$ = derived$(() => {
	mirror$.set(count$.get());
	return count$.get() * 2;
});`,
		],
		[
			'namespace import Signals.derived$ calling signal$.set()',
			`import * as Signals from 'octane/signals';
const count$ = Signals.signal$(0);
export const doubled$ = Signals.derived$(() => {
	count$.set(1);
	return count$.get();
});`,
		],
		[
			'store factory derived$ calling signal$.set()',
			`import { derived$, signal$ } from 'octane/signals';
export function createStore$() {
	const count$ = signal$(0);
	const mirror$ = signal$(0);
	const doubled$ = derived$(() => {
		mirror$.set(count$.get());
		return count$.get() * 2;
	});
	return { count$, mirror$, doubled$ };
}`,
		],
		[
			'component-scope derived$ calling signal$.set()',
			`import { derived$, signal$ } from 'octane/signals';
const count$ = signal$(0);
const mirror$ = signal$(0);
export function Counter() @{
	const doubled$ = derived$(() => {
		mirror$.set(count$.get());
		return count$.get() * 2;
	});
	<span>{String(doubled$.get())}</span>
}`,
		],
		[
			'component-scope derived$ calling useState setter',
			`import { useState } from 'octane';
import { derived$, signal$ } from 'octane/signals';
const count$ = signal$(0);
export function Counter() @{
	const [seen, setSeen] = useState(0);
	const doubled$ = derived$(() => {
		setSeen(count$.get());
		return count$.get() * 2;
	});
	<span>{String(seen)} {String(doubled$.get())}</span>
}`,
		],
		[
			'component-scope derived$ calling useReducer dispatch',
			`import { useReducer } from 'octane';
import { derived$, signal$ } from 'octane/signals';
const count$ = signal$(0);
export function Counter() @{
	const [total, dispatch] = useReducer((s: number, a: number) => s + a, 0);
	const doubled$ = derived$(() => {
		dispatch(1);
		return count$.get() * 2;
	});
	<span>{String(total)} {String(doubled$.get())}</span>
}`,
		],
		[
			'module-scope derived$ writing DOM via document.body.classList.add',
			`import { derived$, signal$ } from 'octane/signals';
const dark$ = signal$(false);
export const theme$ = derived$(() => {
	const dark = dark$.get();
	document.body.classList.add(dark ? 'dark' : 'light');
	return dark;
});`,
		],
		[
			'module-scope derived$ writing document.title',
			`import { derived$, signal$ } from 'octane/signals';
const count$ = signal$(0);
export const label$ = derived$(() => {
	const n = count$.get();
	document.title = String(n);
	return n;
});`,
		],
		[
			'component-scope derived$ writing ref.current.textContent',
			`import { useRef } from 'octane';
import { derived$, signal$ } from 'octane/signals';
const count$ = signal$(0);
export function Counter() @{
	const box = useRef<HTMLDivElement | null>(null);
	const label$ = derived$(() => {
		const n = count$.get();
		if (box.current) box.current.textContent = String(n);
		return n;
	});
	<div ref={box}>{String(label$.get())}</div>
}`,
		],
		[
			'derived$ calling synchronous helper that writes a signal',
			`import { derived$, signal$ } from 'octane/signals';
const count$ = signal$(0);
const mirror$ = signal$(0);
function writeMirror(n: number) {
	mirror$.set(n);
}
export const doubled$ = derived$(() => {
	writeMirror(count$.get());
	return count$.get() * 2;
});`,
		],
		[
			'async derived$ writing a signal after await',
			`import { derived$, signal$ } from 'octane/signals';
const id$ = signal$('a');
const cache$ = signal$<string | null>(null);
export const user$ = derived$(async () => {
	const id = id$.get();
	const data = await Promise.resolve(id);
	cache$.set(data);
	return data;
});`,
		],
		[
			'async derived$ calling synchronous helper that writes after await',
			`import { derived$, signal$ } from 'octane/signals';
const id$ = signal$('a');
const cache$ = signal$<string | null>(null);
function storeResult(data: string) {
	cache$.set(data);
}
export const user$ = derived$(async () => {
	const id = id$.get();
	const data = await Promise.resolve(id);
	storeResult(data);
	return data;
});`,
		],
		[
			'conditional async derived$ callback writing after await',
			`import { derived$, signal$ } from 'octane/signals';
const flag$ = signal$(true);
const cache$ = signal$(0);
export const value$ = derived$(
	flag$.get()
		? async () => {
				const n = await Promise.resolve(1);
				cache$.set(n);
				return n;
			}
		: () => 0,
);`,
		],
		[
			'async derived$ writing inside synchronous array callback after await',
			`import { derived$, signal$ } from 'octane/signals';
const cache$ = signal$(0);
export const value$ = derived$(async () => {
	const items = await Promise.resolve([1, 2]);
	items.forEach((n) => {
		cache$.set(n);
	});
	return items.length;
});`,
		],
	])('rejects %s', (_label, source) => {
		const strongSource = `"use strong";\n${source}`;
		expect(() => compile(source, 'App.tsrx')).not.toThrow();
		expect(() => compile(strongSource, 'App.tsrx')).toThrow(DERIVED_WRITE);
		const { diagnostics } = collectDiagnostics(strongSource, 'App.tsrx');
		expect(diagnostics.some((d) => d.code === DERIVED_WRITE && d.severity === 'error')).toBe(true);
	});

	it('allows async derived$ loaders, returned write callbacks, action$, and event handlers', () => {
		const valid = `"use strong";
import { action$, derived$, signal$ } from 'octane/signals';

const id$ = signal$('1');
const count$ = signal$(0);

export const user$ = derived$(async ({ signal }) => {
	const response = await fetch(\`/api/users/\${id$.get()}\`, { signal });
	return response.json();
});

export const handler$ = derived$(() => () => {
	count$.set((current) => current + 1);
});

export const increment = action$(() => {
	count$.set((current) => current + 1);
});

export function Counter() @{
	<button onClick={() => count$.set((current) => current + 1)}>{String(count$.get())}</button>
}`;
		expect(() => compile(valid, 'App.tsrx')).not.toThrow();
		expect(collectDiagnostics(valid, 'App.tsrx').diagnostics).toEqual([]);
	});

	it('already rejects state and signal writes inside useMemo factories via OCTANE_STRONG_RENDER_STATE_UPDATE', () => {
		const source = `"use strong";
import { useMemo, useState } from 'octane';
export function Counter() @{
	const [count, setCount] = useState(0);
	const doubled = useMemo(() => {
		setCount(1);
		return count * 2;
	});
	<span>{String(doubled)}</span>
}`;
		expect(() => compile(source, 'App.tsrx')).toThrow('OCTANE_STRONG_RENDER_STATE_UPDATE');
	});
});

describe('OCTANE_STRONG_LOCAL_REASSIGNMENT', () => {
	const LOCAL_REASSIGNMENT = 'OCTANE_STRONG_LOCAL_REASSIGNMENT';

	it.each([
		[
			'event handler assignment on let',
			`export function Disclosure() @{
	let open = false;
	<div>
		<button onClick={() => (open = !open)}>Toggle</button>
		@if (open) { <p>Details</p> }
	</div>
}`,
		],
		[
			'event handler assignment on var',
			`export function Disclosure() @{
	var open = false;
	<button onClick={() => (open = true)}>Toggle</button>
}`,
		],
		[
			'compound assignment in event handler',
			`export function Counter() @{
	let count = 0;
	<button onClick={() => (count += 1)}>{String(count)}</button>
}`,
		],
		[
			'update expression (++) in event handler',
			`export function Counter() @{
	let count = 0;
	<button onClick={() => count++}>{String(count)}</button>
}`,
		],
		[
			'array destructuring assignment in event handler',
			`export function Pair() @{
	let a = 0;
	<button onClick={() => ([a] = [1])}>{String(a)}</button>
}`,
		],
		[
			'object destructuring assignment in event handler',
			`export function Pair() @{
	let a = 0;
	<button onClick={() => ({ a } = { a: 1 })}>{String(a)}</button>
}`,
		],
		[
			'for-of assignment target in event handler',
			`export function List({ items }: { items: number[] }) @{
	let last = 0;
	<button onClick={() => { for (last of items) {} }}>{String(last)}</button>
}`,
		],
		[
			'named local handler passed to event attribute',
			`export function Disclosure() @{
	let open = false;
	function toggle() {
		open = !open;
	}
	<button onClick={toggle}>Toggle</button>
}`,
		],
		[
			'hoisted local handler referenced before its declaration',
			`export function Disclosure() {
	let open = false;
	const button = <button onClick={toggle}>Toggle</button>;
	function toggle() {
		open = !open;
	}
	return button;
}`,
		],
		[
			'escaped local handler calling another helper that reassigns let',
			`export function Disclosure() @{
	let open = false;
	function flip() {
		open = !open;
	}
	function handleClick() {
		flip();
	}
	<button onClick={handleClick}>Toggle</button>
}`,
		],
		[
			'render-only helper returning a nested closure that reassigns let',
			`export function Disclosure() @{
	let open = false;
	function makeHandler() {
		function inner() {
			open = !open;
		}
		return inner;
	}
	const handler = makeHandler();
	<button onClick={handler}>Toggle</button>
}`,
		],
		[
			'async local helper reassigning let after await when called in render',
			`export function Disclosure() @{
	let open = false;
	async function load() {
		await Promise.resolve();
		open = true;
	}
	void load();
	<div>{String(open)}</div>
}`,
		],
		[
			'nested async helper inside a render-only helper reassigning let after await',
			`export function Disclosure() @{
	let open = false;
	function run() {
		async function load() {
			await Promise.resolve();
			open = true;
		}
		void load();
	}
	run();
	<div>{String(open)}</div>
}`,
		],
		[
			'effect setup reassignment',
			`import { useEffect } from 'octane';
export function Panel() @{
	let ready = false;
	useEffect(() => {
		ready = true;
	});
	<div>{String(ready)}</div>
}`,
		],
		[
			'effect cleanup reassignment',
			`import { useEffect } from 'octane';
export function Panel() @{
	let active = true;
	useEffect(() => () => {
		active = false;
	});
	<div>{String(active)}</div>
}`,
		],
		[
			'callback ref reassignment',
			`export function Panel() @{
	let el: HTMLDivElement | null = null;
	<div ref={(node) => { el = node; }} />
}`,
		],
		[
			'timer callback reassignment',
			`import { useEffect } from 'octane';
export function Panel() @{
	let ticked = false;
	useEffect(() => {
		const id = setTimeout(() => { ticked = true; }, 100);
		return () => clearTimeout(id);
	});
	<div>{String(ticked)}</div>
}`,
		],
		[
			'microtask callback reassignment',
			`export function Panel() @{
	let done = false;
	<button onClick={() => queueMicrotask(() => { done = true; })}>{String(done)}</button>
}`,
		],
		[
			'promise callback reassignment',
			`export function Panel() @{
	let done = false;
	<button onClick={() => Promise.resolve().then(() => { done = true; })}>{String(done)}</button>
}`,
		],
		[
			'code after await in async component',
			`export async function Page({ load }: { load: () => Promise<string> }) {
	let label = 'loading';
	label = await load();
	return <p>{label}</p>;
}`,
		],
		[
			'custom hook local let reassigned in event callback',
			`export function useToggle() {
	let open = false;
	return { open, toggle: () => { open = !open; } };
}`,
		],
		[
			'memo-wrapped component local let reassigned in event handler',
			`import { memo } from 'octane';
export const Panel = memo(() => {
	let open = false;
	return <button onClick={() => (open = !open)}>Toggle</button>;
});`,
		],
	])('rejects %s', (_label, source) => {
		const strongSource = `"use strong";\n${source}`;
		expect(() => compile(source, 'App.tsrx')).not.toThrow();
		expect(() => compile(strongSource, 'App.tsrx')).toThrow(LOCAL_REASSIGNMENT);
		const { diagnostics } = collectDiagnostics(strongSource, 'App.tsrx');
		expect(diagnostics.some((d) => d.code === LOCAL_REASSIGNMENT && d.severity === 'error')).toBe(
			true,
		);
	});

	it('allows reassignment during render, sync render callbacks, and callback-local lets', () => {
		const valid = `"use strong";
import { useEffect, useLazyRef } from 'octane';

export function Valid({ items, wide }: { items: number[]; wide: boolean }) @{
	let label = 'a';
	if (wide) label = 'b';

	let total = 0;
	items.forEach((n) => {
		total += n;
	});
	(() => {
		total += 1;
	})();

	function addSync(n: number) {
		total += n;
	}
	function addChain(n: number) {
		if (n <= 0) return;
		addSync(1);
		[1].forEach((step) => {
			total += step;
		});
		(() => {
			total += 1;
		})();
		function inner() {
			total += 1;
		}
		inner();
		addChain(n - 1);
	}
	addChain(2);

	const nextId = useLazyRef(() => {
		let count = 0;
		return () => ++count;
	});

	useEffect(() => {
		let ignore = false;
		Promise.resolve().then(() => {
			if (!ignore) nextId.current();
		});
		return () => {
			ignore = true;
		};
	});

	<button
		onClick={async () => {
			let local = 0;
			await Promise.resolve();
			local += 1;
			void local;
		}}
	>
		{label}: {String(total)}
	</button>
}`;
		expect(() => compile(valid, 'App.tsrx')).not.toThrow();
		expect(collectDiagnostics(valid, 'App.tsrx').diagnostics).toEqual([]);
	});

	it("allows reassignment in a string's replacement function during render", () => {
		const valid = `"use strong";
const SPACE = / /g;
export function Highlight({ text }: { text: string }) @{
	let matches = 0;
	const marked = text.replace(/a/g, (match) => {
		matches += 1;
		return match.toUpperCase();
	});
	const spaced = text.replaceAll(SPACE, () => {
		matches++;
		return '_';
	});
	<p>{marked} {spaced} {String(matches)}</p>
}`;
		expect(() => compile(valid, 'App.tsrx')).not.toThrow();
		expect(collectDiagnostics(valid, 'App.tsrx').diagnostics).toEqual([]);
	});
});
