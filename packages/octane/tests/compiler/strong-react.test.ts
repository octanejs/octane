import { describe, expect, it } from 'vitest';
import { collectDiagnostics, compile } from '../../src/compiler/compile.js';
import { slotHooks } from '../../src/compiler/slot-hooks.js';
import { compileToVolarMappings } from '../../src/compiler/volar.js';

const WRONG_RENDERER_HOOK = 'OCTANE_STRONG_WRONG_RENDERER_HOOK';
const REACT_HOOK_ORDER = 'OCTANE_STRONG_REACT_HOOK_ORDER';

const MODES = [
	{ mode: 'client', dev: true },
	{ mode: 'client', dev: false },
	{ mode: 'server', dev: true },
	{ mode: 'server', dev: false },
] as const;

function strongErrors(source: string, filename = '/src/Counter.tsrx', options: any = {}) {
	const { diagnostics, error } = collectDiagnostics(source, filename, options);
	expect(error, String(error)).toBe(null);
	return diagnostics.filter((item: { severity: string }) => item.severity === 'error');
}

function addStrongDirective(source: string): string {
	const pragma = /^(\/\*\*[\s\S]*?\*\/\s*)/.exec(source);
	return pragma
		? `${pragma[1]}"use strong";\n${source.slice(pragma[1].length)}`
		: `"use strong";\n${source}`;
}

function expectStrongRejects(
	source: string,
	code: string,
	filename = '/src/Counter.tsrx',
	options: any = {},
) {
	// Compatibility mode stays opt-in and accepts the module.
	expect(() => compile(source, filename, options)).not.toThrow();
	const withDirective = addStrongDirective(source);
	expect(() => compile(withDirective, filename, options)).toThrow(code);
	for (const modeOptions of MODES) {
		expect(() => compile(source, filename, { ...options, ...modeOptions, strong: true })).toThrow(
			code,
		);
	}
	expect(strongErrors(withDirective, filename, options)).toContainEqual(
		expect.objectContaining({ code, severity: 'error' }),
	);
	if (!options.renderer) {
		expect(compileToVolarMappings(withDirective, filename).diagnostics).toContainEqual(
			expect.objectContaining({ code, severity: 'error' }),
		);
	}
}

describe('Strong wrong-renderer hook checks', () => {
	it('rejects the issue #3417 react useState repro in an Octane template and suggests octane', () => {
		const source = `import { useState } from "react";

export function Counter() @{
  const [count, setCount] = useState(0);
  <button onClick={() => setCount(count + 1)}>{count}</button>
}`;
		expectStrongRejects(source, WRONG_RENDERER_HOOK, 'counter.tsrx');
		const [diagnostic] = strongErrors(source, 'counter.tsrx', {
			mode: 'client',
			strong: true,
			dev: false,
		});
		expect(diagnostic.code).toBe(WRONG_RENDERER_HOOK);
		expect(diagnostic.message).toContain(
			'This template renders with Octane. Import `useState` from `octane` instead of `react`.',
		);
		expect(source.slice(diagnostic.start.offset, diagnostic.end.offset)).toBe('useState(0)');
	});

	it.each([
		[
			'named useReducer import',
			`import { useReducer } from 'react';
export function Counter() @{
  const [count, dispatch] = useReducer((n: number) => n + 1, 0);
  <button onClick={() => dispatch()}>{count}</button>
}`,
			'useReducer',
			'react',
		],
		[
			'aliased named import',
			`import { useState as useLocalState } from 'react';
export function Counter() @{
  const [count, setCount] = useLocalState(0);
  <button onClick={() => setCount(count + 1)}>{count}</button>
}`,
			'useState',
			'react',
		],
		[
			'namespace member call',
			`import * as React from 'react';
export function Counter() @{
  const [count, setCount] = React.useState(0);
  <button onClick={() => setCount(count + 1)}>{count}</button>
}`,
			'useState',
			'react',
		],
		[
			'default import member call',
			`import React from 'react';
export function Counter() @{
  const [count, setCount] = React.useState(0);
  <button onClick={() => setCount(count + 1)}>{count}</button>
}`,
			'useState',
			'react',
		],
		[
			'computed and optional namespace call',
			`import * as React from 'react';
export function Counter() @{
  const [count, setCount] = React?.['useState'](0);
  <button onClick={() => setCount(count + 1)}>{count}</button>
}`,
			'useState',
			'react',
		],
		[
			'destructured namespace alias',
			`import * as React from 'react';
const { useMemo: memoize } = React;
export function Counter({ value }: { value: number }) @{
  const doubled = memoize(() => value * 2, [value]);
  <p>{doubled}</p>
}`,
			'useMemo',
			'react',
		],
		[
			'local const alias of react hook',
			`import { useRef } from 'react';
export function Counter() @{
  const makeRef = useRef;
  const el = makeRef(null);
  <div ref={el} />
}`,
			'useRef',
			'react',
		],
		[
			'react-dom hook import',
			`import { useFormStatus } from 'react-dom';
export function Submit() @{
  const { pending } = useFormStatus();
  <button disabled={pending}>Save</button>
}`,
			'useFormStatus',
			'react-dom',
		],
	])('rejects %s in an Octane template', (_label, source, hook, fromModule) => {
		expectStrongRejects(source, WRONG_RENDERER_HOOK);
		const [diagnostic] = strongErrors(`"use strong";\n${source}`);
		expect(diagnostic.message).toContain(
			`This template renders with Octane. Import \`${hook}\` from \`octane\` instead of \`${fromModule}\`.`,
		);
	});

	it('rejects react hooks in plain Octane custom-hook modules', () => {
		const source = `"use strong";
import { useState } from 'react';
export function useCounter() {
  return useState(0);
}`;
		expect(() => slotHooks(source, '/src/useCounter.ts')).toThrow(WRONG_RENDERER_HOOK);
	});

	it('allows octane hooks, react type imports, shadowed names, and React-rendered components in the same file', () => {
		const validCases = [
			// Importing hooks from octane.
			`"use strong";
import { useState } from 'octane';
export function Counter() @{
  const [count, setCount] = useState(0);
  <button onClick={() => setCount(count + 1)}>{count}</button>
}`,
			// React type-only imports.
			`"use strong";
import type { FC, ReactNode } from 'react';
import { type ComponentProps } from 'react';
import { useState } from 'octane';
export function Counter(props: { label: string }) @{
  const [count, setCount] = useState(0);
  <button onClick={() => setCount(count + 1)}>{props.label as string}{count}</button>
}`,
			// Shadowed parameter and local bindings.
			`"use strong";
import { useState } from 'react';
import * as React from 'react';
export function Shadowed({ useState, React }: { useState: (n: number) => number; React: { useMemo: (fn: () => number) => number } }) @{
  const value = useState(1) + React.useMemo(() => 2);
  <p>{value}</p>
}`,
			// React-rendered component via ReactCompat children in the same file.
			`"use strong";
import { useState as useReactState } from 'react';
import { useState } from 'octane';
import { ReactCompat } from 'octane/react';

function ReactCounter() {
  const [n, setN] = useReactState(0);
  return <button onClick={() => setN(n + 1)}>{n}</button>;
}

export function App() @{
  const [count, setCount] = useState(0);
  <div>
    <button onClick={() => setCount(count + 1)}>{count}</button>
    <ReactCompat>
      <ReactCounter />
    </ReactCompat>
  </div>
}`,
			// React-rendered component via ReactCompat component prop and React.memo.
			`"use strong";
import * as React from 'react';
import { ReactCompat } from 'octane/react';

const ReactBadge = React.memo(function ReactBadge() {
  const [open, setOpen] = React.useState(false);
  return <button onClick={() => setOpen(!open)}>{open ? 'Open' : 'Closed'}</button>;
});

export function App() @{
  <ReactCompat component={ReactBadge} />
}`,
		];

		for (const source of validCases) {
			expect(strongErrors(source)).toEqual([]);
			expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		}
	});

	it('still rejects a component rendered in both ReactCompat and native Octane', () => {
		const source = `import { useState } from 'react';
import { ReactCompat } from 'octane/react';

function Shared() {
  const [n, setN] = useState(0);
  return <button onClick={() => setN(n + 1)}>{n}</button>;
}

export function App() @{
  <div>
    <Shared />
    <ReactCompat><Shared /></ReactCompat>
  </div>
}`;
		expectStrongRejects(source, WRONG_RENDERER_HOOK);
	});
});

describe('Strong React-mode hook ordering checks', () => {
	it.each([
		[
			'hook inside if branch (pragma react mode)',
			`/** @jsxImportSource react */
import { useState } from 'react';
export function Counter({ show }: { show: boolean }) {
  if (show) {
    const [count, setCount] = useState(0);
    return <button onClick={() => setCount(count + 1)}>{count}</button>;
  }
  return <span />;
}`,
			'conditionally',
		],
		[
			'hook inside @if template arm (pragma react mode)',
			`/** @jsxImportSource react */
import { useState } from 'react';
export function Counter({ show }: { show: boolean }) @{
  <div>
    @if (show) {
      const [count, setCount] = useState(0);
      <button onClick={() => setCount(count + 1)}>{count}</button>
    }
  </div>
}`,
			'conditionally',
		],
		[
			'hook after early return (pragma react mode)',
			`/** @jsxImportSource react */
import { useState } from 'react';
export function Counter({ show }: { show: boolean }) {
  if (!show) return null;
  const [count, setCount] = useState(0);
  return <button onClick={() => setCount(count + 1)}>{count}</button>;
}`,
			'after an early return',
		],
		[
			'hook inside ternary expression',
			`/** @jsxImportSource react */
import { useMemo } from 'react';
export function Counter({ show, value }: { show: boolean; value: number }) {
  const doubled = show ? useMemo(() => value * 2, [value]) : 0;
  return <p>{doubled}</p>;
}`,
			'conditionally',
		],
		[
			'hook inside short-circuit logical expression',
			`/** @jsxImportSource react */
import { useRef } from 'react';
export function Counter({ active }: { active: boolean }) {
  const box = active && useRef(null);
  return <div data-has={String(Boolean(box))} />;
}`,
			'conditionally',
		],
		[
			'custom hook called conditionally in React mode',
			`/** @jsxImportSource react */
import { useState } from 'react';
function useFlag() {
  return useState(false);
}
export function Counter({ enabled }: { enabled: boolean }) {
  if (enabled) {
    const [flag] = useFlag();
    return <p>{String(flag)}</p>;
  }
  return <p>off</p>;
}`,
			'conditionally',
		],
		[
			'hook called after early return inside ReactCompat island',
			`import { useState } from 'react';
import { ReactCompat } from 'octane/react';
function ReactChild({ show }: { show: boolean }) {
  if (!show) return null;
  const [count, setCount] = useState(0);
  return <button onClick={() => setCount(count + 1)}>{count}</button>;
}
export function App({ show }: { show: boolean }) @{
  <ReactCompat><ReactChild show={show} /></ReactCompat>
}`,
			'after an early return',
		],
	])('rejects %s', (_label, source, phrase) => {
		expectStrongRejects(source, REACT_HOOK_ORDER);
		const [diagnostic] = strongErrors(addStrongDirective(source));
		expect(diagnostic.code).toBe(REACT_HOOK_ORDER);
		expect(diagnostic.message).toContain(phrase);
	});

	it('allows unconditional top-level hooks and conditional use()/useContext() in React mode', () => {
		const source = `/** @jsxImportSource react */
"use strong";
import { createContext, use, useContext, useState } from 'react';
const Theme = createContext('light');

export function Panel({ show, resource }: { show: boolean; resource: Promise<string> }) {
  const [count, setCount] = useState(0);
  if (!show) return null;
  const data = use(resource);
  const theme = useContext(Theme);
  return <button onClick={() => setCount(count + 1)}>{theme}{data}{count}</button>;
}`;
		expect(strongErrors(source)).toEqual([]);
	});

	it('does NOT impose React hook ordering on native Octane components', () => {
		const source = `"use strong";
import { useEffect, useState } from 'octane';

export function Editor({ editable, initialValue }: { editable: boolean; initialValue: string }) {
  if (!editable) return <p>Read only</p>;
  const [draft, setDraft] = useState(() => initialValue);
  if (draft.length > 0) {
    useEffect(() => {
      document.title = draft;
    });
  }
  return <input value={draft} onInput={(e) => setDraft(e.currentTarget.value)} />;
}`;
		expect(strongErrors(source)).toEqual([]);
		expect(() => compile(source, '/src/Editor.tsrx')).not.toThrow();
	});
});
