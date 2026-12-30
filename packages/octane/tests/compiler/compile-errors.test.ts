import { describe, it, expect } from 'vitest';
import { DIAGNOSTIC_CODES } from '@tsrx/core/diagnostics';
import { compile, compileToVolarMappings, type CompileOptions } from 'octane/compiler';
import { assertNoBareHoles } from '../../src/compiler/bare-holes.js';
import { parseModule } from '../../src/compiler/parser.node.js';

// Compile-error coverage: pin the maintained rejection messages so future
// parser/compiler edits can't silently drop a guard. Each test asserts
// both the throw and a recognizable regex on the message — the regex is
// the user-facing contract, not the throw itself.

describe('compile errors — rejected authoring patterns', () => {
	it.each(['client', 'server'] as const)(
		'reserves the hydration marker for a signal range control in %s output',
		(mode) => {
			const source = (value: string) =>
				`export function App(props) @{ <input type="range" value={${value}} max={props.max} data-octane-input="custom" /> }`;
			expect(() =>
				compile(source('props.primary$ ?? props.secondary$'), 'signal-range.tsrx', { mode }),
			).toThrow(expect.objectContaining({ code: 'OCTANE_RESERVED_ATTRIBUTE' }));
			expect(compile(source('props.value'), 'plain-range.tsrx', { mode }).diagnostics).toEqual([]);
		},
	);

	it.each(['client', 'server'] as const)('accepts literal less-than text in %s output', (mode) => {
		const source = `export function Text() @{ <p><3 and 1 < 2 and <= 3</p> }`;
		expect(compile(source, 'text.tsrx', { mode }).diagnostics).toEqual([]);
	});

	it('rejects multiple `ref={…}` attributes on a single element', () => {
		const src = `
      import { useRef } from 'octane';
      export function MultiRef() @{
        const a = useRef(null);
        const b = useRef(null);
        <div ref={a} ref={b}>{'two refs'}</div>
      }
    `;
		expect(() => compile(src, 'multi-ref.tsrx')).toThrow(/multiple `ref=.*?` attributes/);
		expect(() => compile(src, 'multi-ref.tsrx')).toThrow(/ref=\{\[a, b\]\}/);
	});

	it('allows a single `ref={[a, b]}` array form (canonical multi-attach)', () => {
		const src = `
      import { useRef } from 'octane';
      export function ArrayRef() @{
        const a = useRef(null);
        const b = useRef(null);
        <div ref={[a, b]}>{'array form'}</div>
      }
    `;
		expect(() => compile(src, 'array-ref.tsrx')).not.toThrow();
	});

	it('rejects an `async function` component with an actionable message', () => {
		const src = `export async function Foo() @{ <div>{1}</div> }`;
		// Without this guard an async component compiles to broken synchronous
		// code with no diagnostic — silent miscompilation is the worst failure.
		expect(() => compile(src, 'async-comp.tsrx')).toThrow(/declared `async`/);
		expect(() => compile(src, 'async-comp.tsrx')).toThrow(/use\(promise\)/);
	});

	it('rejects an `async` exported-default component', () => {
		const src = `export default async function Foo() @{ <div>{1}</div> }`;
		expect(() => compile(src, 'async-default.tsrx')).toThrow(/declared `async`/);
	});

	it.each([
		['async', 'export default async function () @{ <div>{1}</div> }', /declared `async`/],
		['generator', 'export default function* () @{ <div>{1}</div> }', /declared as a generator/],
		['async arrow', 'export default async () => @{ <div>{1}</div> }', /declared `async`/],
	])('names an anonymous %s default component by its export', (_kind, src, message) => {
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(src, 'anonymous-default.tsrx', { mode })).toThrow(message);
			expect(() => compile(src, 'anonymous-default.tsrx', { mode })).toThrow(
				/^Component `default` /,
			);
		}
	});

	// `export default (function Name() @{…})` binds `Name` only inside the
	// component, so a module binding of `Name` is legal beside it.
	it('compiles a parenthesized named default component beside a module binding of its name', () => {
		const src = `const Name = 1;\nexport default (function Name() @{ <p>plain</p>; })`;
		for (const options of [{ mode: 'client' }, { mode: 'server' }, { hmr: 'vite' }] as const) {
			// Lowering must not redeclare the module's `Name`.
			expect(() =>
				parseModule(compile(src, 'named-default.tsrx', options).code, 'out.js'),
			).not.toThrow();
		}
		// A self-reference reads the component through an alias that must not
		// displace the body's directive prologue.
		const strict = `const Name = 1;\nexport default (function Name() @{ 'use strict'; <p>{Name.name as string}</p>; })`;
		for (const mode of ['client', 'server'] as const) {
			const code = compile(strict, 'named-default.tsrx', { mode }).code;
			expect(() => parseModule(code, 'out.js')).not.toThrow();
			expect(code).toMatch(/\(__props, __s, __extra\) \{\s*'use strict';/);
		}
		const asyncSource = `const Name = 1;\nexport default (async function Name() @{ <p>{1}</p>; })`;
		expect(() => compile(asyncSource, 'named-default.tsrx')).toThrow(
			/^Component `Name` is declared `async`/,
		);
	});

	// A self-reference reads the component through a body alias, which neither a
	// parameter expression nor a body that redeclares the name can use safely.
	it.each([
		[
			'in a parameter default',
			'function Name({ x = Name.name }: { x?: string }) @{ <p>{x as string}</p>; }',
			/^Component `Name` refers to itself by name in a parameter, /,
		],
		[
			'in a computed parameter key',
			'function Name({ [Name.name]: x }: Record<string, string>) @{ <p>{x as string}</p>; }',
			/^Component `Name` refers to itself by name in a parameter, /,
		],
		[
			'beside a body redeclaration',
			`function Name() @{
	const read = () => { const Name = 'inner'; return Name; };
	<p>{read() as string}{Name.name as string}</p>;
}`,
			/^Component `Name` refers to itself by name while its body also declares `Name`, /,
		],
	])(
		'rejects a colliding named default component that refers to itself %s',
		(_where, fn, message) => {
			const src = `const Name = 1;\nexport default (${fn})`;
			for (const mode of ['client', 'server'] as const) {
				expect(() => compile(src, 'named-default.tsrx', { mode })).toThrow(message);
				expect(() => compile(src, 'named-default.tsrx', { mode })).toThrow(
					/but its module also declares `Name`\. Rename the component's function expression\.$/,
				);
			}
		},
	);

	// `const X = function Name() @{…}` binds the component as `X`, so a
	// self-reference by `Name` reads it through the same body alias, which a
	// declaration of `X` inside the component would shadow.
	it.each([
		[
			'in a parameter default',
			'function Name({ x = Name.name }: { x?: string }) @{ <p>{x as string}</p>; }',
			/^Component `X` refers to itself as `Name` in a parameter, /,
		],
		[
			'beside a body redeclaration',
			`function Name() @{
	const read = () => { const Name = 'inner'; return Name; };
	<p>{read() as string}{Name.name as string}</p>;
}`,
			/^Component `X` refers to itself as `Name` while its body also declares `Name`, /,
		],
		[
			'beside a parameter named like its binding',
			'function Name(X: { label: string }) @{ <p>{X.label as string}{Name.name as string}</p>; }',
			/^Component `X` refers to itself as `Name` while it also declares `X`, /,
		],
	])('rejects a const named component that refers to itself %s', (_where, fn, message) => {
		const src = `export const X = ${fn};`;
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(src, 'named-const.tsrx', { mode })).toThrow(message);
			expect(() => compile(src, 'named-const.tsrx', { mode })).toThrow(
				/but only its function expression binds `Name`\. Rename the function expression to `X` and refer to the component by that name\.$/,
			);
		}
	});

	it('rejects a generator (`function*`) component', () => {
		const src = `export function* Gen() @{ <div>{1}</div> }`;
		expect(() => compile(src, 'gen-comp.tsrx')).toThrow(/generator/);
	});

	it('rejects `@for await (...)` (async iteration) — must fail loudly, not lower to a sync loop', () => {
		const src = `
      export function L(props) @{
        <ul>
          @for await (const x of props.items) {
            <li>{x as any}</li>
          }
        </ul>
      }
    `;
		// The TSRX parser rejects the surface syntax outright today; makeForCall
		// also guards the lowered node. Either way the contract is: it throws.
		expect(() => compile(src, 'for-await.tsrx')).toThrow();
	});

	it('rejects children on a void element (`<input>…</input>`)', () => {
		const src = `export function V() @{ <input>{'kid'}</input> }`;
		// React throws at render time (ReactDOMComponent-test.js:1794); octane's
		// templates are static so the rejection moves to compile time. Without it
		// the template parser silently DROPS the children.
		expect(() => compile(src, 'void-children.tsrx')).toThrow(/void element/);
		expect(() => compile(src, 'void-children.tsrx', { mode: 'server' })).toThrow(/void element/);
	});

	it('rejects `dangerouslySetInnerHTML` on a void element', () => {
		const src = `export function V(props) @{ <input dangerouslySetInnerHTML={{ __html: props.h }} /> }`;
		// Without this guard the htmlOnlyChild fast path writes invisible
		// `input.innerHTML` (ReactDOMComponent-test.js:1807 throws).
		expect(() => compile(src, 'void-danger.tsrx')).toThrow(/void element/);
		expect(() => compile(src, 'void-danger.tsrx', { mode: 'server' })).toThrow(/void element/);
	});

	it('accepts a childless void element (attributes, whitespace, and comments are fine)', () => {
		const src = `
      export function V(props) @{
        <div>
          <input value={props.v} />
          <br />
          <img src={props.src} />
        </div>
      }
    `;
		expect(() => compile(src, 'void-ok.tsrx')).not.toThrow();
		expect(() => compile(src, 'void-ok.tsrx', { mode: 'server' })).not.toThrow();
	});

	it('accepts a valueless `key` attribute on an element inside @for', () => {
		const src = `
      export function L(props) @{
        <ul>
          @for (const x of props.items) {
            <li key>{x as string}</li>
          }
        </ul>
      }
    `;
		// A bare `key` carries no expression — makeForCall must skip it (like
		// makeCompCall's null-value handling) and fall back to the default
		// `x.id ?? x` key, not crash dereferencing `keyAttr.value.type`.
		expect(() => compile(src, 'valueless-key.tsrx')).not.toThrow();
		expect(() => compile(src, 'valueless-key.tsrx', { mode: 'server' })).not.toThrow();
	});

	it.each(['client', 'server'] as const)(
		'rejects an @for row key that reads a declaration from the loop body (%s)',
		(mode) => {
			// Row keys are computed before the body runs; this key would otherwise
			// hoist into a key function where `label` does not exist.
			const src = `
      export function L(props) @{
        const label = 'outer';
        <ul>
          @for (const x of props.items) {
            const label = x.first + ' ' + x.last;
            <li key={label}>{label as string}</li>
          }
        </ul>
      }
    `;
			expect(() => compile(src, 'body-local-key.tsrx', { mode })).toThrow(
				/`key` attribute on this `@for` row reads `label`, which is declared inside the loop body/,
			);
			expect(() => compile(src, 'body-local-key.tsrx', { mode })).toThrow(/; key …\)/);
		},
	);

	// Every declaration the row function sees is out of the key's reach, not
	// only a top-level `const`, `let`, or `function`.
	it.each([
		['a class declaration', 'class K { static id = 1 }', 'K.id', 'K'],
		['an enum declaration', 'enum E { A }', 'E.A', 'E'],
		['a `const` after an array hole', 'const k = row.id;', '[, k].join()', 'k'],
	])('rejects an @for row key that reads %s from the loop body', (_, setup, key, name) => {
		const src = `export function R(props) @{ <ul>@for (const row of props.rows) { ${setup} <li key={${key}}>x</li> }</ul> }`;
		const message =
			`The \`key\` attribute on this \`@for\` row reads \`${name}\`, which is declared inside the ` +
			'loop body. Row keys are computed before the body runs, so they can only read the item, ' +
			'its `index` binding, and names from outside the loop. Derive the key from the item in ' +
			`the loop header instead: \`@for (const item of items; key …)\`. (r.tsrx:1:${src.indexOf('key=')})`;
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(src, 'r.tsrx', { mode, dev: false, hmr: false })).toThrow(message);
		}
	});
});

describe('compile errors — slot-keyed hooks in plain JS loops', () => {
	// Hooks are keyed by a compiler-assigned per-call-site symbol, so every
	// iteration of a plain JS loop hits the SAME slot: useState shares one state
	// cell across iterations, useMemo thrashes (only the last iteration's entry
	// survives), effects collide — all silently. The compiler rejects the
	// pattern; the keyed `@for` template directive (per-item block scope) and
	// child-component extraction are the supported loop forms.

	it('rejects a builtin hook inside a `for` loop', () => {
		const src = `
      import { useMemo } from 'octane';
      export function C(props) @{
        const memos = [];
        for (let i = 0; i < props.n; i++) memos.push(useMemo(() => i * 10, [i]));
        <div>{memos.length + ''}</div>
      }
    `;
		expect(() => compile(src, 'hook-for.tsrx')).toThrow(/`useMemo` is called inside a `for` loop/);
		// The message must carry the fix, not just the rule.
		expect(() => compile(src, 'hook-for.tsrx')).toThrow(/keyed `@for` directive/);
		expect(() => compile(src, 'hook-for.tsrx', { mode: 'server' })).toThrow(/`for` loop/);
	});

	it('rejects useState inside `while`, useRef inside `do…while`, useId inside `for…in`', () => {
		const whileSrc = `
      import { useState } from 'octane';
      export function C(props) @{
        let i = 0;
        while (i < props.n) { const [x] = useState(0); i++; }
        <div>{'x'}</div>
      }
    `;
		expect(() => compile(whileSrc, 'hook-while.tsrx')).toThrow(/`useState`.*`while` loop/);
		const doSrc = `
      import { useRef } from 'octane';
      export function C(props) @{
        let i = 0;
        do { useRef(null); i++; } while (i < props.n);
        <div>{'x'}</div>
      }
    `;
		expect(() => compile(doSrc, 'hook-do.tsrx')).toThrow(/`useRef`.*`do…while` loop/);
		const inSrc = `
      import { useId } from 'octane';
      export function C(props) @{
        const ids = [];
        for (const k in props.obj) ids.push(useId());
        <div>{ids.length + ''}</div>
      }
    `;
		expect(() => compile(inSrc, 'hook-forin.tsrx')).toThrow(/`useId`.*`for…in` loop/);
	});

	it('rejects an aliased Octane base hook inside a plain JS loop', () => {
		const source = `
      import { useState as state } from 'octane';
      export function App(props) @{
        for (const item of props.items) state(item);
        <div />
      }
    `;
		expect(() => compile(source, 'aliased-hook-loop.tsrx')).toThrow(/`useState`.*`for…of` loop/);
	});

	it('rejects a custom hook (identifier and method form) inside a `for…of` loop', () => {
		// A custom hook repeats ONE withSlot call-site symbol per iteration → its
		// inner base hooks share one path → shared state, same failure as builtins.
		const identSrc = `
      export function C(props) @{
        const out = [];
        for (const k of props.keys) out.push(useThing(k));
        <div>{out.length + ''}</div>
      }
    `;
		expect(() => compile(identSrc, 'custom-forof.tsrx')).toThrow(/`useThing`.*`for…of` loop/);
		const methodSrc = `
      export function C(props) @{
        const out = [];
        for (const r of props.routes) out.push(r.useMatch());
        <div>{out.length + ''}</div>
      }
    `;
		expect(() => compile(methodSrc, 'method-forof.tsrx')).toThrow(/`useMatch`.*`for…of` loop/);
	});

	it('rejects a hook in a loop inside a plain custom-hook function (client compile)', () => {
		// Plain module functions get the same slotting ("hooks everywhere"), so the
		// same loop hazard applies. Server compile does not slot plain functions
		// (no cross-render hook persistence in a single SSR pass), so the guard is
		// client-side — any real build compiles the client artifact and fails.
		const src = `
      import { useState } from 'octane';
      function useMany(n) {
        const out = [];
        for (let i = 0; i < n; i++) out.push(useState(0));
        return out;
      }
      export function C(props) @{
        const s = useMany(props.n);
        <div>{s.length + ''}</div>
      }
    `;
		expect(() => compile(src, 'custom-hook-loop.tsrx')).toThrow(/`useState`.*`for` loop.*useMany/);
	});

	it('rejects a hook inside JSX values nested in a plain loop', () => {
		// JSX used as a value inside a plain JS loop still repeats each hook's
		// compiler-assigned call-site slot on every iteration. Keep the values
		// consumed by the final output so target-neutral unused-output validation
		// does not preempt the loop-specific diagnostic this test protects.
		const ifSrc = `
      import { useMemo } from 'octane';
      export function C(props) @{
        const output = [];
        for (let i = 0; i < props.n; i++) {
          if (props.flag) {
            output.push(<div>{useMemo(() => i, [i])}</div>);
          }
        }
        <div>{output}</div>
      }
    `;
		expect(() => compile(ifSrc, 'if-jsx-loop.tsrx')).toThrow(/`useMemo`.*`for` loop/);
		expect(() => compile(ifSrc, 'if-jsx-loop.tsrx', { mode: 'server' })).toThrow(/`for` loop/);
		const forOfSrc = `
      import { useState } from 'octane';
      export function C(props) @{
        const output = [];
        for (let i = 0; i < props.n; i++) {
          for (const x of props.items) {
            output.push(<li>{useState(0)[0] + ''}</li>);
          }
        }
        <div>{output}</div>
      }
    `;
		expect(() => compile(forOfSrc, 'forof-jsx-loop.tsrx')).toThrow(/`useState`.*`for` loop/);
	});

	it('rejects a plain JS loop with a hook inside a template @for item body', () => {
		// The @for item body gets a per-item scope, but WITHIN one item render the
		// inner plain loop still repeats the hook's slot every pass.
		const src = `
      import { useState } from 'octane';
      export function C(props) @{
        <ul>
          @for (const item of props.items; key item.id) {
            const xs = [];
            for (let i = 0; i < 3; i++) xs.push(useState(0));
            <li>{xs.length + ''}</li>
          }
        </ul>
      }
    `;
		expect(() => compile(src, 'loop-in-for-item.tsrx')).toThrow(/`useState`.*`for` loop/);
		expect(() => compile(src, 'loop-in-for-item.tsrx', { mode: 'server' })).toThrow(/`for` loop/);
	});

	it('allows a template @if with a hook inside a template @for body', () => {
		const src = `
      import { useState } from 'octane';
      export function C(props) @{
        <ul>
          @for (const item of props.items; key item.id) {
            @if (item.flag) {
              <li>{useState(0)[0] + ''}</li>
            }
          }
        </ul>
      }
    `;
		expect(() => compile(src, 'if-in-for-hooks.tsrx')).not.toThrow();
		expect(() => compile(src, 'if-in-for-hooks.tsrx', { mode: 'server' })).not.toThrow();
	});

	it('rejects a hook inside a loop in a useMemo factory (runs during render)', () => {
		const src = `
      import { useMemo, useState } from 'octane';
      export function C(props) @{
        const v = useMemo(() => {
          for (let i = 0; i < 3; i++) { useState(0); }
          return 1;
        }, []);
        <div>{v + ''}</div>
      }
    `;
		expect(() => compile(src, 'memo-factory-loop.tsrx')).toThrow(/`useState`.*`for` loop/);
	});

	it('allows `useContext` and `use()` in a loop (not slot-keyed)', () => {
		// useContext is keyed by context identity; use(thenable) by per-render call
		// order (client `block.__thenableIdx`, server frame occurrence counter) —
		// each iteration genuinely gets its own entry.
		const ctxSrc = `
      import { useContext, createContext } from 'octane';
      const Ctx = createContext(1);
      export function C(props) @{
        const out = [];
        for (const k of props.keys) out.push(useContext(Ctx));
        <div>{out.length + ''}</div>
      }
    `;
		expect(() => compile(ctxSrc, 'ctx-loop.tsrx')).not.toThrow();
		expect(() => compile(ctxSrc, 'ctx-loop.tsrx', { mode: 'server' })).not.toThrow();
		const useSrc = `
      import { use } from 'octane';
      export function C(props) @{
        const out = [];
        for (const p of props.promises) out.push(use(p));
        <div>{out.length + ''}</div>
      }
    `;
		expect(() => compile(useSrc, 'use-loop.tsrx')).not.toThrow();
		expect(() => compile(useSrc, 'use-loop.tsrx', { mode: 'server' })).not.toThrow();
	});

	it('allows hooks in a keyed `@for` template body (per-item block scope)', () => {
		const src = `
      import { useState } from 'octane';
      export function C(props) @{
        <ul>
          @for (const item of props.items; key item.id) {
            const [n, setN] = useState(0);
            <li onClick={() => setN(n + 1)}>{item.label + ':' + n}</li>
          }
        </ul>
      }
    `;
		expect(() => compile(src, 'for-directive-hooks.tsrx')).not.toThrow();
		expect(() => compile(src, 'for-directive-hooks.tsrx', { mode: 'server' })).not.toThrow();
	});

	it('rejects a hook in a closure that executes during the iteration (IIFE, sync callbacks)', () => {
		// A function boundary only exempts DEFERRED bodies. An IIFE and an inline
		// callback to a synchronous array-iteration method run during the loop
		// iteration itself, so their hooks repeat the one call-site slot exactly
		// like inline calls (found by review on the initial guard).
		const iifeSrc = `
      import { useMemo } from 'octane';
      export function C(props) @{
        const out = [];
        for (let i = 0; i < props.n; i++) {
          out.push((() => useMemo(() => i, [i]))());
        }
        <div>{out.length + ''}</div>
      }
    `;
		expect(() => compile(iifeSrc, 'iife-loop.tsrx')).toThrow(/`useMemo`.*`for` loop/);
		expect(() => compile(iifeSrc, 'iife-loop.tsrx', { mode: 'server' })).toThrow(/`for` loop/);
		const mapSrc = `
      export function C(props) @{
        const out = [];
        for (const group of props.groups) {
          out.push(group.items.map((x) => useThing(x)));
        }
        <div>{out.length + ''}</div>
      }
    `;
		expect(() => compile(mapSrc, 'map-cb-loop.tsrx')).toThrow(/`useThing`.*`for…of` loop/);
		const forEachSrc = `
      import { useRef } from 'octane';
      export function C(props) @{
        for (const g of props.groups) {
          g.items.forEach(() => { useRef(null); });
        }
        <div>{'x'}</div>
      }
    `;
		expect(() => compile(forEachSrc, 'foreach-cb-loop.tsrx')).toThrow(/`useRef`.*`for…of` loop/);
	});

	it('allows a hook behind a deferred arrow inside an IIFE inside a loop', () => {
		// The IIFE body executes per iteration, but the hook sits behind a FURTHER
		// (deferred) function boundary inside it — still exempt.
		const src = `
      import { useState } from 'octane';
      export function C(props) @{
        const out = [];
        for (const k of props.keys) {
          out.push((() => { const f = () => useState(0); return f; })());
        }
        <div>{out.length + ''}</div>
      }
    `;
		expect(() => compile(src, 'iife-deferred.tsrx')).not.toThrow();
		expect(() => compile(src, 'iife-deferred.tsrx', { mode: 'server' })).not.toThrow();
	});

	it('allows hooks behind a nested function boundary inside a loop', () => {
		// A function declared in the loop may be a local component (each instance
		// renders in its own scope) or a deferred callback — not this render's
		// slot traffic, so the scan must not cross the boundary.
		const src = `
      import { useState } from 'octane';
      export function C(props) @{
        const comps = [];
        for (const k of props.keys) {
          comps.push(function Item() {
            const [n] = useState(0);
            return <li>{n + ''}</li>;
          });
        }
        <div>{comps.length + ''}</div>
      }
    `;
		expect(() => compile(src, 'nested-fn-loop.tsrx')).not.toThrow();
		expect(() => compile(src, 'nested-fn-loop.tsrx', { mode: 'server' })).not.toThrow();
	});

	it('allows a hook-free loop, including inside an effect callback', () => {
		const src = `
      import { useEffect } from 'octane';
      export function C(props) @{
        const data = [];
        for (let i = 0; i < props.n; i++) data.push(i);
        useEffect(() => {
          for (const t of props.timers) clearTimeout(t);
        }, [props.timers]);
        <div>{data.length + ''}</div>
      }
    `;
		expect(() => compile(src, 'plain-loop.tsrx')).not.toThrow();
		expect(() => compile(src, 'plain-loop.tsrx', { mode: 'server' })).not.toThrow();
	});

	it('allows a `.map()` child with a hook in the callback (lowers to keyed @for)', () => {
		const src = `
      import { useState } from 'octane';
      export function C(props) {
        return <ul>{props.items.map((item) => { const [n] = useState(0); return <li key={item.id}>{n}</li>; })}</ul>;
      }
    `;
		expect(() => compile(src, 'map-hook.tsrx')).not.toThrow();
		expect(() => compile(src, 'map-hook.tsrx', { mode: 'server' })).not.toThrow();
	});
});

// Textarea content is RCDATA: the parser keeps markup inside it as literal
// text, so an element or template directive there cannot mean what it says.
describe('compile errors — textarea children', () => {
	it.each([
		['an element', '<textarea><b>x</b></textarea>', /contains `<b>`/],
		['a component', '<textarea>{"a"}<Field /></textarea>', /contains an element/],
		['document metadata', '<div><textarea><title>x</title></textarea></div>', /contains `<title>`/],
		[
			'an @if block',
			'<textarea>@if (props.on) {\n<>{"a"}</>\n}</textarea>',
			/contains an `@if` block/,
		],
		['a JSX expression', '<textarea>{props.on ? <b /> : "x"}</textarea>', /a JSX expression/],
		[
			'a mapped JSX list',
			'<textarea>{props.items.map((item) => <i key={item}>{item}</i>)}</textarea>',
			/contains an `@for` block or a mapped JSX list/,
		],
	])('rejects %s inside a textarea on both emit paths', (_label, markup, detail) => {
		const src = `function Field() @{ <input /> }\nexport function T(props: any) @{\n\t${markup}\n}\n`;
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(src, 'textarea.tsrx', { mode })).toThrow(
				/`<textarea>` children must be text/,
			);
			expect(() => compile(src, 'textarea.tsrx', { mode })).toThrow(detail);
		}
	});

	it('allows text and markup children of an SVG-namespace textarea', () => {
		const src = `export function T(props: any) @{
			<div>
				<textarea>hello {props.a}{props.b as string}</textarea>
				<svg><textarea><b>x</b></textarea></svg>
			</div>
		}`;
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(src, 'textarea.tsrx', { mode })).not.toThrow();
		}
	});
});

// A directive arm's output is its final node, so it can end early only with
// `return;`, `return null;`, or (in an `@for` body) `continue;`. A value return
// has nothing to render in the node's place, and a `break` that targets the
// directive has no loop to leave in the compiled arm. Every emit path shares
// this contract, including the universal compiler, whose arms are closures.
describe('compile errors — directive arm exits', () => {
	const component = (markup: string) =>
		`export function Arm({ x, items }: { x: number; items: string[] }) @{\n\t<div>${markup}</div>\n}\n`;
	const object = { id: 'object', module: 'octane/universal', target: 'universal', text: 'host' };
	// Each emit path compiles a source; its diagnostics end with the location in this form.
	const paths = [
		[
			'client',
			(src: string) => compile(src, 'arm-exit.tsrx', { mode: 'client' }),
			'(arm-exit.tsrx:',
		],
		[
			'server',
			(src: string) => compile(src, 'arm-exit.tsrx', { mode: 'server' }),
			'(arm-exit.tsrx:',
		],
		[
			'universal',
			(src: string) => compile(src, 'arm-exit.object.tsrx', { hmr: false, renderer: object }),
			' at arm-exit.object.tsrx:',
		],
	] as const;

	it.each([
		['a returned element', '@if (x > 0) { if (x > 1) return <i />; <b /> }'],
		['a returned string', '@if (x > 0) { <b /> } @else { if (x < -1) return "none"; <i /> }'],
		[
			'a value returned from a nested loop',
			'@for (const item of items; key item) { for (const c of item) { if (c === "a") return c; } <b /> }',
		],
		[
			'an explicit `undefined`',
			'@switch (x) { @case 1: { if (x > 0) { return undefined; } <b /> } }',
		],
	])('rejects %s in an arm on every emit path, at the return', (_label, markup) => {
		// The markup sits on line 2 after `\t<div>`; columns are zero-based.
		const at = `2:${'\t<div>'.length + markup.indexOf('return')}`;
		for (const [path, run, prefix] of paths) {
			const compileArm = () => run(component(markup));
			expect(compileArm, path).toThrow(/can only end early with `return;` or `return null;`/);
			expect(compileArm, path).toThrow(prefix + at);
		}
	});

	it.each([
		['an `@for` body', '@for (const item of items; key item) { if (item === "") break; <b /> }'],
		['an `@switch` case', '@switch (x) { @case 1: { if (x > 0) break; <b /> } }'],
		[
			'an `@if` arm inside an `@for`',
			'@for (const item of items; key item) { @if (x > 0) { { break; } <b /> } }',
		],
	])('rejects a `break` that targets the directive around %s', (_label, markup) => {
		const at = `2:${'\t<div>'.length + markup.indexOf('break')}`;
		for (const [path, run, prefix] of paths) {
			const compileArm = () => run(component(markup));
			expect(compileArm, path).toThrow(
				/`break` cannot leave the `@for` or `@switch` around a directive arm/,
			);
			expect(compileArm, path).toThrow(prefix + at);
		}
	});

	it('allows value returns outside arms and jumps that the arm setup owns', () => {
		const src = `export function Arm({ x }: { x: number }) @{
			if (x < 0) return <i />;
			<div>
				@if (x > 0) {
					const pick = () => {
						return x > 1 ? 'b' : 'a';
					};
					for (const c of [pick()]) {
						if (c === 'a') break;
					}
					block: {
						if (x > 2) break block;
					}
					<b>{pick()}</b>
				}
			</div>
		}`;
		for (const [path, run] of paths) {
			expect(() => run(src), path).not.toThrow();
		}
	});

	// A `@{ … }` block is a nested template, not an arm, so no jump ends it early
	// (the parser rejects `return` there). Every target compiles the block apart
	// from the loop or switch around it, so before this diagnostic each shape
	// emitted a module that failed to load.
	it.each([
		[
			'a `continue` in a child block of an `@for` row',
			'@for (const item of items; key item) { <p>@{ if (item === "a") continue; <b>{item}</b> }</p> }',
			'continue',
		],
		[
			'a `continue` in a block that is an `@for` body output',
			'@for (const item of items; key item) { @{ if (item === "a") continue; <b>{item}</b> } }',
			'continue',
		],
		[
			'a `break` in a child block of an `@for` row',
			'@for (const item of items; key item) { <p>@{ if (item === "a") break; <b /> }</p> }',
			'break',
		],
		[
			'a `break` in a child block of an `@switch` case',
			'@switch (x) { @case 1: { <p>@{ if (x > 0) break; <b /> }</p> } }',
			'break',
		],
		[
			'a `continue` inside a `switch` in a block',
			'@for (const item of items; key item) { <p>@{ switch (item) { case "a": continue; } <b /> }</p> }',
			'continue',
		],
		[
			'a `continue` in a code-only block',
			'@for (const item of items; key item) { <p>@{ if (item === "a") continue; console.log(item); }</p> }',
			'continue',
		],
		[
			'a `continue` in a block nested in a block',
			'@for (const item of items; key item) { <p>@{ const n = item.length; <i>@{ if (n > 1) continue; <b /> }</i> }</p> }',
			'continue',
		],
		[
			'a `continue` that targets a plain loop around the block',
			'@if (x > 0) { for (const item of items) { <p>@{ if (item === "a") continue; <b /> }</p> } <i /> }',
			'continue',
		],
		[
			'a labeled `break` that targets a label around the block',
			'@if (x > 0) { outer: { <p>@{ if (x > 1) break outer; <b /> }</p> } <i /> }',
			'break',
		],
	])('rejects %s on every emit path, at the jump', (_label, markup, jump) => {
		const col = '\t<div>'.length + markup.indexOf(jump);
		for (const [path, run] of paths) {
			const file = path === 'universal' ? 'arm-exit.object.tsrx' : 'arm-exit.tsrx';
			const compileBlock = () => run(component(markup));
			expect(compileBlock, path).toThrow(/`break` and `continue` cannot leave a `@\{ … \}` block/);
			expect(compileBlock, path).toThrow(`(${file}:2:${col})`);
		}
	});

	it('rejects a jump that leaves a block under returned JSX on every emit path', () => {
		const src = `export function Arm({ items }: { items: string[] }) {
	return <div>@for (const item of items; key item) { <p>@{ if (item === "a") continue; <b /> }</p> }</div>;
}
`;
		for (const [path, run] of paths) {
			expect(() => run(src), path).toThrow(/cannot leave a `@\{ … \}` block/);
		}
	});

	// The parser also accepts a labeled jump from an arm to a label in the setup
	// around it, which the compiled arm has no statement for.
	it.each([
		[
			'a labeled `break` to a label around an `@if` arm',
			'@if (x > 0) { outer: { <p>@if (x > 1) { if (x > 2) break outer; <b /> }</p> } <i /> }',
		],
		[
			'a labeled `continue` to a loop around an `@if` arm',
			'@for (const item of items; key item) { outer: for (const c of item) { <p>@if (c !== "") { if (c === "a") continue outer; <b /> }</p> } <i /> }',
		],
	])('rejects %s on every emit path, at the jump', (_label, markup) => {
		const col = '\t<div>'.length + markup.search(/(?:break|continue) outer/);
		for (const [path, run] of paths) {
			const file = path === 'universal' ? 'arm-exit.object.tsrx' : 'arm-exit.tsrx';
			const compileArm = () => run(component(markup));
			expect(compileArm, path).toThrow(
				/A labeled `break` or `continue` cannot leave a directive arm/,
			);
			expect(compileArm, path).toThrow(`(${file}:2:${col})`);
		}
	});

	it('allows jumps that a block owns, and an exit from an arm inside a block', () => {
		const src = `export function Arm({ items }: { items: string[] }) @{
			<ul>
				@for (const item of items; key item) {
					<li>
						@{
							let seen = 0;
							outer: for (const c of item) {
								for (const d of item) {
									if (d === c) continue outer;
								}
								if (c === 'y') continue;
								if (c === 'z') break;
								seen++;
							}
							switch (seen) {
								case 0:
									break;
							}
							check: {
								if (seen > 1) break check;
							}
							const visit = () => {
								for (const c of item) if (c === 'a') return c;
							};
							@if (item !== '') {
								if (item === visit()) continue;
								<b>{seen}</b>
							}
						}
					</li>
				}
			</ul>
		}`;
		for (const [path, run] of paths) {
			expect(() => run(src), path).not.toThrow();
		}
	});
});

// The universal compiler compiles every module-scope function, but the
// synchronous-body restriction belongs to component shapes only: a helper that
// JSX never mounts stays an ordinary function and may be async or a generator.
describe('compile errors — universal async/generator functions', () => {
	const object = {
		id: 'object',
		module: 'octane/universal',
		target: 'universal',
		text: 'host',
	} as const;
	const universal = (src: string) =>
		compile(src, 'async-helper.object.tsrx', { hmr: false, renderer: object });

	it('compiles module-scope async and generator helpers that JSX never mounts', () => {
		expect(() =>
			universal(`
				async function load(url: string) {
					return (await fetch(url)).text();
				}
				const cached = async () => 'hit';
				function* ids() {
					yield 1;
				}
				export function Screen() @{
					<view onTap={() => load('/x')} />
				}
			`),
		).not.toThrow();
	});

	it('compiles an async helper nested in component setup', () => {
		expect(() =>
			universal(`
				export function Screen() @{
					const load = async () => 'hit';
					<view onTap={() => load()} />
				}
			`),
		).not.toThrow();
	});

	it.each([
		['an async `@{ }` component', 'export async function Screen() @{ <view /> }'],
		['a generator `@{ }` component', 'export function* Screen() @{ <view /> }'],
		[
			'an async function with a JSX return',
			'async function Row() { return <view />; }\nexport function Screen() @{ <view /> }',
		],
		[
			'an async function mounted in JSX',
			'async function Loader() { return null; }\nexport function Screen() @{ <Loader /> }',
		],
		[
			'a default-exported async function',
			'export default async function Screen() { return null; }',
		],
		['an async arrow with a JSX body', 'export const Screen = async () => <view />'],
	])('still rejects %s', (_label, src) => {
		expect(() => universal(src)).toThrow(
			/async\/generator component functions are not supported yet\./,
		);
	});
});

// Every emit path, for the contracts checked once on the authored module.
const object = {
	id: 'object',
	module: 'octane/universal',
	target: 'universal',
	text: 'host',
} as const;
const valdi = {
	id: 'native',
	module: '@test/valdi-writer',
	target: 'valdi',
	server: 'unsupported',
	text: 'reject',
} as const;
type Path = [path: string, run: (src: string) => ReturnType<typeof compile>];
const paths: Path[] = [
	...[true, false].flatMap((dev): Path[] => [
		[`client dev=${dev}`, (src) => compile(src, 'For.tsrx', { mode: 'client', dev })],
		[`server dev=${dev}`, (src) => compile(src, 'For.tsrx', { mode: 'server', dev })],
		[
			`universal dev=${dev}`,
			(src) => compile(src, 'For.object.tsrx', { hmr: false, renderer: object, dev }),
		],
	]),
	['valdi', (src) => compile(src, 'For.tsrx', { hmr: false, renderer: valdi })],
];

// `@for` lowers to a keyed row list over an iterable. The parser also accepts a
// `for…in` header and a C-style header. No target can lower either, and
// lowering `for…in` as `for…of` would render an object's values (or nothing)
// instead of its keys, so every target rejects them at the directive.
describe('compile errors — @for headers', () => {
	const component = (markup: string) =>
		`export function List({ o, n, items }: { o: Record<string, string>; n: number; items: string[] }) @{\n\t<view>${markup}</view>\n}\n`;
	const FOR_IN = /a `for…in` header is not supported/;
	const FOR_STATEMENT = /a C-style `\(init; test; update\)` header is not supported/;

	it.each([
		['a `for…in` header', '@for (const name in o) { <label value={name} /> }', FOR_IN],
		[
			'a `for…in` header with `@empty`',
			'@for (const name in o) { <label value={name} /> } @empty { <label /> }',
			FOR_IN,
		],
		[
			'a C-style header',
			'@for (let i = 0; i < n; i++) { <label value={String(i)} /> }',
			FOR_STATEMENT,
		],
		['an empty C-style header', '@for (;;) { <label /> }', FOR_STATEMENT],
		[
			'a `for…in` header nested in an `@for` row',
			'@for (const item of items; key item) { <view>@for (const name in o) { <label value={name} /> }</view> }',
			FOR_IN,
		],
	])('rejects %s on every emit path, at the directive', (_label, markup, message) => {
		// The markup sits on line 2 after `\t<view>`; columns are zero-based.
		const at = `:2:${'\t<view>'.length + markup.lastIndexOf('@for')})`;
		for (const [path, run] of paths) {
			const compileFor = () => run(component(markup));
			expect(compileFor, path).toThrow(message);
			expect(compileFor, path).toThrow(at);
		}
	});

	it('rejects a `for…in` header under returned JSX on every emit path', () => {
		const src = `export function List({ o }: { o: Record<string, string> }) {
	return <view>@for (const name in o) { <label value={name} /> }</view>;
}
`;
		for (const [path, run] of paths) {
			expect(() => run(src), path).toThrow(FOR_IN);
		}
	});

	it('compiles for-of headers and plain JS `for…in` and C-style loops around them', () => {
		const src = `export function List({ o, n, items }: { o: Record<string, string>; n: number; items: string[] }) @{
	const names = [];
	for (const name in o) names.push(name);
	for (let i = 0; i < n; i++) names.push(String(i));
	<view>
		@for (const item of items; key item) {
			let count = 0;
			for (const name in o) if (o[name] === item) count++;
			for (let i = 0; i < count; i++) names.push(item);
			<label value={item} />
		}
		@for (let name of names; key name) {
			<label value={name} />
		}
	</view>
}
`;
		for (const [path, run] of paths) {
			expect(run(src).diagnostics, path).toEqual([]);
		}
	});
});

// A `@{ … }` body or directive arm ends with one output node, and `{expr}` in
// statement position is a JavaScript block around a dead expression, so the
// body rendered nothing in the hole's place. Every target rejects it instead.
describe('compile errors — bare holes in template bodies', () => {
	const component = (markup: string) =>
		`export function Arms({ x, y, items, children }: { x: boolean; y: boolean; items: string[]; children?: any }) @{\n\t<view>${markup}</view>\n}\n`;
	const BARE_HOLE =
		/is a JavaScript block, not a hole, so it renders nothing\. Wrap it in a fragment/;

	it.each([
		['an `@if` arm', '@if (x) { {children} }', '{children}'],
		['an `@else` arm', '@if (x) { <view /> } @else { {children} }', '{children}'],
		['an `@else if` arm', '@if (x) { <view /> } @else if (y) { {children} }', '{children}'],
		['an `@for` row', '@for (const item of items; key item) { {item} }', '{item}'],
		[
			'an `@empty` arm',
			'@for (const item of items; key item) { <view /> } @empty { {children} }',
			'{children}',
		],
		['a `@try` body', '@try { {children} } @catch (e) { <view /> }', '{children}'],
		['a `@pending` arm', '@try { <view /> } @pending { {children} }', '{children}'],
		['a `@catch` arm', '@try { <view /> } @catch (e) { {String(e)} }', '{String(e)}'],
		['a nested `@{ … }` block', '@{ {children} }', '{children}'],
		['an arm after setup statements', '@if (x) { const label = items.join(); {label} }', '{label}'],
		['an arm before its output node', '@if (x) { {children} <view /> }', '{children}'],
	])('rejects a bare hole as %s on every emit path, at the hole', (_label, markup, hole) => {
		// The markup sits on line 2 after `\t<view>`; columns are zero-based.
		const at = `:2:${'\t<view>'.length + markup.indexOf(hole)})`;
		for (const [path, run] of paths) {
			const compileArms = () => run(component(markup));
			expect(compileArms, path).toThrow(BARE_HOLE);
			expect(compileArms, path).toThrow(at);
		}
	});

	it('locates each dropped expression in the editor and keeps the virtual document', () => {
		const src = component('@if (x) { {children} } @else if (y) { {items.length} }');
		const { errors, mappings } = compileToVolarMappings(src, 'Arms.tsrx');
		expect(mappings.length).toBeGreaterThan(0);
		expect(errors).toHaveLength(2);
		for (const [index, text] of ['{children}', '{items.length}'].entries()) {
			expect(errors[index]).toMatchObject({
				code: 'OCTANE_BARE_HOLE',
				severity: 'error',
				message: expect.stringMatching(BARE_HOLE),
				pos: src.indexOf(text),
				end: src.indexOf(text) + text.length,
			});
		}
		const fixed = src
			.replace('{children}', '<>{children}</>')
			.replace('{items.length}', '<>{items.length}</>');
		expect(compileToVolarMappings(fixed, 'Arms.tsrx').errors).toEqual([]);
	});

	it("rejects a bare hole as a component's `@{ … }` body on every emit path", () => {
		const src = `export function Body({ children }: { children?: any }) @{\n\t{children}\n}\n`;
		for (const [path, run] of paths) {
			expect(() => run(src), path).toThrow(BARE_HOLE);
			expect(() => run(src), path).toThrow(':2:1)');
		}
	});

	it('checks the arm shapes the compilers accept beyond what the parser builds', () => {
		// The parser always braces an arm and chains `@else if` as an IfStatement;
		// lowering also produces JSXIfExpression chains and single-node arms.
		const src = `export function Arms({ x, y, children }: any) @{\n\t<div>@if (x) { <a /> } @else if (y) { {children} }</div>\n}\n`;
		const directive = (parseModule(src, 'Arms.tsrx') as any).body[0].declaration.body.render
			.children[0];
		const chained = {
			...directive,
			alternate: { ...directive.alternate, type: 'JSXIfExpression' },
		};
		expect(() => assertNoBareHoles({ type: 'Program', body: [chained] }, src, 'Arms.tsrx')).toThrow(
			BARE_HOLE,
		);
		const unbraced = { ...directive, consequent: directive.consequent.body[0], alternate: null };
		expect(() =>
			assertNoBareHoles({ type: 'Program', body: [unbraced] }, src, 'Arms.tsrx'),
		).not.toThrow();
	});

	it('compiles wrapped holes, `@case` holes, and blocks that are setup code', () => {
		const src = `export function Arms({ x, items, children }: { x: number; items: string[]; children?: any }) @{
	{
		items.sort();
		items.reverse();
	}
	const sort = () => {
		{
			items.sort();
		}
	};
	if (x) {
		sort();
	}
	<view>
		@if (x) {
			<>{children}</>
		}
		@switch (x) {
			@case 1: {
				{children}
			}
		}
	</view>
}
`;
		// Valdi renders text only through `<label value>`, so it has no holes.
		for (const [path, run] of paths.filter(([path]) => path !== 'valdi')) {
			expect(run(src).diagnostics, path).toEqual([]);
		}
	});
});

describe('script __executeOnMount authoring contract', () => {
	it.each(['client', 'server'] as const)(
		'rejects unsupported %s script execution options',
		(mode) => {
			for (const expression of [
				'active',
				'(active)',
				'active as boolean',
				'(active as boolean)',
				'active satisfies boolean',
				'active!',
			])
				expect(() =>
					compile(
						`export function App({active}) @{ <script __executeOnMount={${expression}} /> }`,
						'script-option.tsrx',
						{ mode },
					),
				).toThrow(/__executeOnMount requires a static boolean on a native <script> template/);
			for (const source of [
				'export function App() @{ <script __executeOnMount="true" /> }',
				'export function App() @{ <div __executeOnMount /> }',
			])
				expect(() => compile(source, 'script-option.tsrx', { mode })).toThrow(
					/__executeOnMount requires a static boolean on a native <script> template/,
				);
			for (const tag of ['script', 'div'])
				expect(() =>
					compile(
						`export function App() @{ <${tag} {...{__executeOnMount:true}} /> }`,
						'spread-script.tsrx',
						{ mode },
					),
				).toThrow(/__executeOnMount must be a direct attribute/);
			expect(() =>
				compile(
					'export function App() @{ <svg><script __executeOnMount /></svg> }',
					'foreign-script.tsrx',
					{ mode },
				),
			).toThrow(/__executeOnMount requires an HTML <script> template/);
			expect(() =>
				compile('export const script = <script __executeOnMount />;', 'script-value.tsx', { mode }),
			).toThrow(/__executeOnMount requires a native <script> in an owned template/);
		},
	);

	it('rejects script execution outside the DOM renderer', () => {
		expect(() =>
			compile('export function App() @{ <script __executeOnMount /> }', 'script.object.tsrx', {
				renderer: { id: 'object', target: 'universal', module: 'object-renderer' },
			}),
		).toThrow(/__executeOnMount requires the DOM template renderer/);
	});

	it.each(['client', 'server'] as const)(
		'accepts literal true and false without changing component props in %s output',
		(mode) => {
			for (const option of [
				'',
				...['true', 'false'].flatMap((value) => [
					`={${value}}`,
					`={(${value})}`,
					`={${value} as const}`,
					`={(${value} as const)}`,
					`={${value} satisfies boolean}`,
					`={${value}!}`,
				]),
			]) {
				expect(
					compile(
						`export function App() @{ <script __executeOnMount${option} /> }`,
						'script-option.tsrx',
						{ mode },
					).diagnostics,
				).toEqual([]);
			}
			expect(
				compile(
					'export function App({Child, active}) @{ <Child __executeOnMount={active} /> }',
					'component-option.tsrx',
					{ mode },
				).diagnostics,
			).toEqual([]);
		},
	);
});

// Every compile error for an authoring mistake carries a stable `code`, so tools
// and agents can recognize it without matching its message. A mistake
// `@tsrx/core` also reports on its own targets carries core's code; one only
// Octane reports carries an `OCTANE_*` code.
describe('compile errors — codes', () => {
	const object = { id: 'object', module: 'octane/universal', target: 'universal', text: 'host' };
	const valdi = { id: 'native', module: '@test/valdi', target: 'valdi', text: 'reject' };
	const universal = { hmr: false, renderer: object } as CompileOptions;
	const writer = { hmr: false, renderer: valdi } as CompileOptions;
	const server: CompileOptions = { mode: 'server' };
	const sx = { source: 'sx-lib', imported: 'sx', fields: ['class'], jsxAttribute: 'sx' };
	const arm = (markup: string) =>
		`export function Arm({ x, items }: { x: number; items: string[] }) @{ <div>${markup}</div> }`;

	it.each([
		['OCTANE_VOID_ELEMENT_CONTENT', `export function V() @{ <input>{'kid'}</input> }`],
		[
			'OCTANE_TEXTAREA_CHILDREN',
			`export function T(props) @{ <textarea value={props.v}>{'kid'}</textarea> }`,
		],
		['OCTANE_TEXTAREA_CHILDREN', `export function T() @{ <textarea><b /></textarea> }`],
		[
			'OCTANE_INNER_HTML_WITH_CHILDREN',
			`export function H() @{ <div dangerouslySetInnerHTML={{ __html: '' }}>{'kid'}</div> }`,
		],
		['OCTANE_EXECUTE_ON_MOUNT', 'export function App() @{ <script __executeOnMount="true" /> }'],
		[
			'OCTANE_EXECUTE_ON_MOUNT',
			'export function App() @{ <script {...{ __executeOnMount: true }} /> }',
		],
		[
			'OCTANE_EXECUTE_ON_MOUNT',
			'export function App() @{ <script __executeOnMount /> }',
			'script.object.tsrx',
			universal,
		],
		[
			'OCTANE_COMPONENT_SELF_REFERENCE',
			'const Name = 1;\nexport default (function Name({ x = Name.name }: { x?: string }) @{ <p>{x as string}</p>; })',
		],
		['OCTANE_COMPONENT_FUNCTION_KIND', 'export async function Foo() @{ <div /> }'],
		['OCTANE_COMPONENT_FUNCTION_KIND', 'export function* Foo() @{ <div /> }', 'codes.tsrx', server],
		[
			'OCTANE_COMPONENT_FUNCTION_KIND',
			'export async function Foo() @{ <view /> }',
			'codes.object.tsrx',
			universal,
		],
		[
			'OCTANE_COMPONENT_FUNCTION_KIND',
			'export async function Foo() @{ <view /> }',
			'codes.tsrx',
			writer,
		],
		[
			'OCTANE_HOOK_IN_LOOP',
			`import { useMemo } from 'octane';
export function C(props) @{
	const memos = [];
	for (let i = 0; i < props.n; i++) memos.push(useMemo(() => i * 10, [i]));
	<div>{memos.length + ''}</div>
}`,
		],
		[
			'OCTANE_HOOK_IN_LOOP',
			`import { useCell as cell } from './cells';
export function C(props) @{
	const cells = [];
	for (let i = 0; i < props.n; i++) cells.push(cell(i));
	<div>{cells.length + ''}</div>
}`,
		],
		[
			'OCTANE_HOOK_DEPENDENCIES_UNINFERABLE',
			`import { useEffect } from 'octane';
export function App(props) @{ useEffect(props.makeEffect()); <div /> }`,
		],
		[
			'OCTANE_FOR_ITEM_BINDING',
			'export function Rows(props) @{ <ul>@for (props.current of props.rows) { <li /> }</ul> }',
		],
		[
			'OCTANE_FOR_KEY_BODY_BINDING',
			`export function Rows(props) @{
	<ul>@for (const row of props.rows) { const id = row.id; <li key={id} /> }</ul>
}`,
		],
		[
			DIAGNOSTIC_CODES.FOR_OF_ONLY,
			'export function List({ o }) @{ <ul>@for (const name in o) { <li /> }</ul> }',
		],
		[
			DIAGNOSTIC_CODES.MULTIPLE_REFS,
			`export function R({ a, b }) @{ <div ref={a} ref={b}>{'two refs'}</div> }`,
		],
		['OCTANE_ARM_VALUE_RETURN', arm('@if (x > 0) { if (x > 1) return <i />; <b /> }')],
		[
			'OCTANE_ARM_VALUE_RETURN',
			arm('@if (x > 0) { if (x > 1) return <i />; <b /> }'),
			'arm.object.tsrx',
			universal,
		],
		[
			'OCTANE_ARM_BREAK',
			arm('@for (const item of items; key item) { if (item === "") break; <b /> }'),
		],
		[
			'OCTANE_ARM_LABELED_JUMP',
			arm('@if (x > 0) { outer: { <p>@if (x > 1) { if (x > 2) break outer; <b /> }</p> } <i /> }'),
		],
		[
			'OCTANE_BLOCK_JUMP',
			arm('@for (const item of items; key item) { <i>@{ if (item) continue; <b /> }</i> }'),
		],
		['OCTANE_BARE_HOLE', 'export function B({ children }) @{ @if (true) { {children} <b /> } }'],
		[
			'OCTANE_SIGNAL_STYLE_OBJECT',
			'export function S({ style$ }) @{ <div style={style$} /> }',
			'codes.tsrx',
			server,
		],
		[
			'OCTANE_RENDERER_SERVER_UNSUPPORTED',
			'export function App() @{ <view /> }',
			'codes.object.tsrx',
			{ ...universal, mode: 'server' },
		],
		[
			'OCTANE_NATIVE_READ_TARGET',
			`import 'octane/signals';\nexport function App() @{ <view /> }`,
			'codes.object.tsrx',
			universal,
		],
		[
			'OCTANE_UNIVERSAL_STYLE',
			'export function App() @{ <view><style>.a { color: red; }</style></view> }',
			'codes.object.tsrx',
			universal,
		],
		[
			'OCTANE_UNIVERSAL_UNSUPPORTED',
			'export function App() @{ <view a:b="x" /> }',
			'codes.object.tsrx',
			universal,
		],
		[
			DIAGNOSTIC_CODES.TARGET_FOR_AWAIT_UNSUPPORTED,
			'export function App(props) @{ <view>@for await (const x of props.xs) { <view /> }</view> }',
			'codes.object.tsrx',
			universal,
		],
		[
			'OCTANE_RENDERER_VALIDATION',
			'export function App() @{ <unknown-host /> }',
			'codes.object.tsrx',
			{ hmr: false, renderer: { ...object, validation: { allowedTags: ['view'] } } },
		],
		[
			'OCTANE_THREAD_FUNCTION',
			`function run() { 'main thread'; }\nexport function App() @{ <view onTap={run} /> }`,
			'codes.object.tsrx',
			{ hmr: false, renderer: { ...object, capabilities: ['thread-functions'] } },
		],
		[
			'OCTANE_ACTIVITY_MODE',
			`import { Activity } from 'octane';\nexport function App() @{ <Activity mode="later"><view /></Activity> }`,
			'codes.object.tsrx',
			{ hmr: false, renderer: { ...object, capabilities: ['visibility'] } },
		],
		[
			'OCTANE_NATIVE_ATTRIBUTE_SHORTHAND',
			'export const value = <div sx={1} />;',
			'codes.tsx',
			{ knownAttributeSpreads: [sx] },
		],
		[
			'OCTANE_NATIVE_PROJECTION_CONFLICT',
			'export function A({ c$ }) @{ <div sx={c$} class="x" /> }',
			'codes.tsrx',
			{ knownAttributeSpreads: [sx] },
		],
		[
			'OCTANE_NATIVE_PROJECTION_READ',
			'export function A({ c$ }) @{ <div sx={c$.value} /> }',
			'codes.tsrx',
			{ knownAttributeSpreads: [sx] },
		],
		[
			'OCTANE_RESERVED_ATTRIBUTE',
			`import { signal$ } from 'octane/signals';
const v$ = signal$('');
export function A() @{ <input value={v$} data-octane-input="x" /> }`,
		],
		[
			'OCTANE_VALDI_UNSUPPORTED',
			'module server {}\nexport function App() @{ <view /> }',
			'codes.tsrx',
			writer,
		],
		[
			DIAGNOSTIC_CODES.TARGET_FOR_AWAIT_UNSUPPORTED,
			'export function App(props) @{ <view>@for await (const x of props.xs; key x) { <view /> }</view> }',
			'codes.tsrx',
			writer,
		],
		[
			'OCTANE_FOR_ITEM_BINDING',
			'export function App(props) @{ <view>@for (props.x of props.xs; key 1) { <view /> }</view> }',
			'codes.tsrx',
			writer,
		],
		[
			'OCTANE_SERVER_MODULE_CAPTURE',
			`import { database } from './database.js'; module server { export function save() { return database.save(); } }`,
		],
		['OCTANE_SERVER_MODULE_DECLARATION', 'module server {} module server {}'],
		[
			'OCTANE_SERVER_MODULE_DECLARATION',
			'function nested() { module server { export function nope() {} } }',
		],
		[
			'OCTANE_SERVER_MODULE_IMPORT',
			`import { nope } from 'server'; export function App() @{ <p /> }`,
		],
		[
			'OCTANE_SERVER_MODULE_IMPORT',
			`module server { export function ok() {} } import { nope } from 'server';`,
		],
		['OCTANE_SERVER_MODULE_EXPORT', 'module server { export default function save() {} }'],
		['OCTANE_SERVER_MODULE_DECLARATION', 'module other { export function nope() {} }'],
		[
			'OCTANE_SERVER_MODULE_CAPTURE',
			`module worker { export function sum() { return 1; } } import { sum } from 'worker'; module server { export function save() { return sum(); } }`,
		],
		[
			'OCTANE_WORKER_MODULE_CAPTURE',
			`import { rows } from './rows.js'; module worker { export function count() { return rows.length; } }`,
		],
		['OCTANE_WORKER_MODULE_DECLARATION', 'module worker {} module worker {}'],
		[
			'OCTANE_WORKER_MODULE_DECLARATION',
			'function nested() { module worker { export function nope() {} } }',
		],
		[
			'OCTANE_WORKER_MODULE_IMPORT',
			`import { nope } from 'worker'; export function App() @{ <p /> }`,
		],
		[
			'OCTANE_WORKER_MODULE_IMPORT',
			`module worker { export function ok() {} } import { nope } from 'worker';`,
		],
		[
			'OCTANE_WORKER_MODULE_IMPORT',
			`module worker { import { useState } from 'octane'; export function hook() { return useState; } }`,
		],
		[
			'OCTANE_WORKER_MODULE_IMPORT',
			`module worker { export function load() { return import('octane/server'); } }`,
		],
		[
			'OCTANE_WORKER_MODULE_IMPORT',
			`module worker { import './theme.css'; export function f() {} }`,
		],
		[
			'OCTANE_WORKER_MODULE_IMPORT',
			`module worker { import styles from './card.module.scss'; export function f() { return styles; } }`,
		],
		[
			'OCTANE_WORKER_MODULE_IMPORT',
			`module worker { export function load() { return import('./print.less?inline'); } }`,
		],
		['OCTANE_WORKER_MODULE_EXPORT', 'module worker { export default function sum() {} }'],
		[
			'OCTANE_SERVER_CALL_CONTEXT',
			`module server {
	import type { ServerCallContext } from 'octane/server';
	export function invalid(context: ServerCallContext, value: string) { return value; }
}`,
			'codes.tsrx',
			server,
		],
		[
			'OCTANE_WORKER_CALL_CONTEXT',
			`module worker {
	import type { WorkerCallContext } from 'octane/worker';
	export function invalid(context: WorkerCallContext, value: string) { return value; }
}`,
		],
		[
			'OCTANE_SHARED_WORKER_MODULE_CAPTURE',
			`import { rows } from './rows.js'; module sharedWorker { export function count() { return rows.length; } }`,
		],
		['OCTANE_SHARED_WORKER_MODULE_DECLARATION', 'module sharedWorker {} module sharedWorker {}'],
		[
			'OCTANE_SHARED_WORKER_MODULE_IMPORT',
			`module sharedWorker { export function ok() {} } import { nope } from 'sharedWorker';`,
		],
		[
			'OCTANE_SHARED_WORKER_MODULE_IMPORT',
			`module sharedWorker { import { useState } from 'octane'; export function hook() { return useState; } }`,
		],
		[
			'OCTANE_SHARED_WORKER_MODULE_IMPORT',
			`module sharedWorker { import './theme.css'; export function f() {} }`,
		],
		[
			'OCTANE_SHARED_WORKER_MODULE_EXPORT',
			'module sharedWorker { export default function f() {} }',
		],
		// One worker runs a shared block for every tab, so there are no copies to pool calls across.
		[
			'OCTANE_SHARED_WORKER_MODULE_POOLED',
			`module sharedWorker {
	import { pooled } from 'octane/worker';
	export const resize = pooled((width: number) => width);
}`,
		],
		[
			'OCTANE_SHARED_WORKER_CALL_CONTEXT',
			`module sharedWorker {
	import type { WorkerCallContext } from 'octane/worker';
	export function invalid(context: WorkerCallContext, value: string) { return value; }
}`,
		],
		[
			'OCTANE_SIGNAL_ATTEMPT_READ',
			`import { signal$, derived$ } from 'octane/signals';
import { inspectSignal } from './opaque';
const count$ = signal$(1);
export const result$ = derived$(async () => { await pause(); return inspectSignal(count$); });`,
			'/src/signal-attempts.tsrx',
			{ hmr: false },
		],
	] as [string, string, string?, CompileOptions?][])(
		'reports %s',
		(code, source, filename = 'codes.tsrx', options = {}) => {
			expect(() => compile(source, filename, options)).toThrow(expect.objectContaining({ code }));
		},
	);
});
