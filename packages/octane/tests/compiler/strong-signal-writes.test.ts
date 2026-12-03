import { describe, expect, it } from 'vitest';
import { collectDiagnostics, compile } from '../../src/compiler/compile.js';
import { slotHooks } from '../../src/compiler/slot-hooks.js';

// A signal write is a state update: Strong reports `handle$.set()` in the same
// places it reports a state setter call.
const RENDER = 'OCTANE_STRONG_RENDER_STATE_UPDATE';
const EFFECT = 'OCTANE_STRONG_EFFECT_STATE_UPDATE';
const REF = 'OCTANE_STRONG_REF_STATE_UPDATE';
const IMPURE_UPDATER = 'OCTANE_STRONG_IMPURE_UPDATER';
const FETCH = 'OCTANE_STRONG_EFFECT_DATA_FETCH';

const HEADER = `import { startTransition, useEffect, useLayoutEffect, useState } from 'octane';
import { signal$, useSignal$ } from 'octane/signals';
declare function load(id: string): Promise<number>;
declare const store: { subscribe(notify: () => void): () => void; get(): number };
const count$ = signal$(0);
const other$ = signal$(0);
`;

type Diagnostic = { code: string; severity: string; message: string };

function errors(body: string): Diagnostic[] {
	const { diagnostics, error } = collectDiagnostics(
		`"use strong";\n${HEADER}${body}`,
		'/src/App.tsrx',
	);
	expect(error, String(error)).toBe(null);
	return (diagnostics as Diagnostic[]).filter((diagnostic) => diagnostic.severity === 'error');
}

/** Strong's error codes for `body`, after proving compatibility mode accepts it. */
function codes(body: string): string[] {
	expect(() => compile(`${HEADER}${body}`, '/src/App.tsrx')).not.toThrow();
	return errors(body).map((diagnostic) => diagnostic.code);
}

const show = '<p>{String(count$.get())}</p>';

describe('Strong signal writes', () => {
	it.each([
		['a module signal', `export function A(props) @{ count$.set(props.n); ${show} }`],
		['a computed set call', `export function A(props) @{ count$['set'](props.n); ${show} }`],
		[
			'an array callback',
			`export function A(props) @{ props.items.forEach((item) => count$.set(item)); ${show} }`,
		],
		[
			'a component signal',
			'export function A(props) @{ const local$ = useSignal$(0); local$.set(props.n); <p>{String(local$.get())}</p> }',
		],
		[
			'a handle prop',
			'export function A({ value$, n }) @{ value$.set(n); <p>{String(value$.get())}</p> }',
		],
		[
			'a helper render calls',
			`function sync(n) { count$.set(n); }\nexport function A(props) @{ sync(props.n); ${show} }`,
		],
	])('rejects a write to %s during render', (_, body) => {
		expect(codes(body)).toEqual([RENDER]);
		const [diagnostic] = errors(body);
		expect(diagnostic.message).toContain('signal writes during render');
		expect(diagnostic.message).toContain('derived$');
	});

	it.each([
		['directly', `useEffect(() => { count$.set(props.n); });`],
		['in a microtask', `useEffect(() => { queueMicrotask(() => count$.set(props.n)); });`],
		[
			'in an animation frame',
			`useEffect(() => { const id = requestAnimationFrame(() => count$.set(props.n)); return () => cancelAnimationFrame(id); });`,
		],
		[
			'in a delayed timer',
			`useEffect(() => { const id = setTimeout(() => count$.set(props.n), 100); return () => clearTimeout(id); });`,
		],
		['in a transition', `useEffect(() => { startTransition(() => count$.set(props.n)); });`],
		[
			'through a helper',
			`const sync = () => count$.set(props.n);\n\tuseLayoutEffect(() => { sync(); });`,
		],
	])('rejects a synchronous write in effect setup %s', (_, setup) => {
		const body = `export function A(props) @{\n\t${setup}\n\t${show}\n}`;
		expect(codes(body)).toEqual([EFFECT]);
		const [diagnostic] = errors(body);
		expect(diagnostic.message).toContain('signal writes inside effect setup');
		expect(diagnostic.message).toContain('derived$');
	});

	it('rejects a write in a callback ref', () => {
		const body = `export function A() @{ <p ref={(el) => { if (el) count$.set(el.offsetWidth); }}>{'x'}</p> }`;
		expect(codes(body)).toEqual([REF]);
		expect(errors(body)[0].message).toContain('signal writes in a callback ref');
	});

	it.each([
		[
			'a state updater that writes a signal',
			'const [n, setN] = useState(0);\n\t<button onClick={() => setN((c) => { count$.set(c); return c + 1; })}>{String(n)}</button>',
		],
		[
			'a signal updater that reads the clock',
			`<button onClick={() => count$.set((c) => c + Date.now())}>{'x'}</button>`,
		],
		[
			'a signal updater that writes another signal',
			`<button onClick={() => count$.set((c) => { other$.set(c); return c + 1; })}>{'x'}</button>`,
		],
		[
			'an impure updater passed to a choice of signals',
			`<button onClick={(event) => (event.shiftKey ? count$.set : other$.set)((c) => c + Date.now())}>{'x'}</button>`,
		],
		[
			'an impure updater passed to a choice of a signal and a state setter',
			'const [n, setN] = useState(0);\n\t<button onClick={(event) => (event.shiftKey ? count$.set : setN)((c) => c + Date.now())}>{String(n)}</button>',
		],
	])('rejects %s', (_, template) => {
		expect(codes(`export function A() @{\n\t${template}\n}`)).toEqual([IMPURE_UPDATER]);
	});

	it('requires effect cleanup for a write after a request the effect starts', () => {
		expect(
			codes(
				`export function A(props) @{ useEffect(() => { load(props.id).then((value) => count$.set(value)); }); ${show} }`,
			),
		).toEqual([FETCH]);
		expect(
			codes(
				`export function A(props) @{ useEffect(() => { let ignore = false; load(props.id).then((value) => { if (!ignore) count$.set(value); }); return () => { ignore = true; }; }); ${show} }`,
			),
		).toEqual([]);
	});

	it.each([
		[
			'an event handler',
			`export function A() @{ <button onClick={() => count$.set((c) => c + 1)}>{'+'}</button> }`,
		],
		[
			'an event handler after await',
			`export function A(props) @{ <button onClick={async () => { count$.set(await load(props.id)); }}>{'load'}</button> }`,
		],
		[
			'a subscription callback',
			`export function A() @{ useEffect(() => store.subscribe(() => count$.set(store.get()))); ${show} }`,
		],
		[
			'an interval',
			`export function A(props) @{ useEffect(() => { const id = setInterval(() => count$.set(props.n), 100); return () => clearInterval(id); }); ${show} }`,
		],
		[
			'a delayed timer an event handler starts',
			`export function A(props) @{ <button onClick={() => setTimeout(() => count$.set(props.n), 100)}>{'later'}</button> }`,
		],
		['effect cleanup', `export function A() @{ useEffect(() => () => count$.set(0)); ${show} }`],
		[
			'a module action called from events',
			`export function increment() { count$.set((c) => c + 1); }\nexport function A() @{ <button onClick={increment}>{'+'}</button> }`,
		],
		[
			'a set method on a value without a $ name',
			`const cache = new Map();\nexport function A(props) @{ cache.set(props.id, props.n); useEffect(() => { cache.set(props.id, props.n); }); ${show} }`,
		],
	])('accepts a write from %s', (_, body) => {
		expect(codes(body)).toEqual([]);
	});

	it('checks plain TypeScript hooks and keeps their module actions valid', () => {
		const module = (body: string) =>
			`"use strong";\nimport { useEffect } from 'octane';\nimport { signal$ } from 'octane/signals';\nconst count$ = signal$(0);\n${body}`;
		expect(() =>
			slotHooks(
				module('export function useSync(n) { count$.set(n); return count$.get(); }'),
				'/src/sync.ts',
			),
		).toThrow(RENDER);
		expect(() =>
			slotHooks(
				module('export function useSync(n) { useEffect(() => { count$.set(n); }); }'),
				'/src/sync.ts',
			),
		).toThrow(EFFECT);
		expect(() =>
			slotHooks(module('export function reset() { count$.set(0); }'), '/src/actions.ts'),
		).not.toThrow();
	});
});
