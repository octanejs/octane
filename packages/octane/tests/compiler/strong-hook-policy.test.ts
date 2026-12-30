import { describe, expect, it } from 'vitest';
import { compile } from '../../src/compiler/compile.js';
import { slotHooks } from '../../src/compiler/slot-hooks.js';
import { compileToVolarMappings } from '../../src/compiler/volar.js';

const EXPLICIT = 'OCTANE_STRONG_EXPLICIT_DEPENDENCIES';
const REDUNDANT = EXPLICIT;
const EVERY_RENDER = 'OCTANE_STRONG_UNTRACKED_EFFECT';
const app = (
	setup: string,
	output = '<div />',
) => `import { useEffect, useLayoutEffect, useInsertionEffect, useImperativeHandle, useMemo, useCallback, useEffectEvent, useRef, useState } from 'octane';
export function App(props) @{ ${setup} ${output} }`;
const strong = (source: string) => `"use strong";\n${source}`;

describe('Strong compiler-owned hook policies', () => {
	it.each([
		['missing captures', 'useEffect(() => console.log(props.value), []);'],
		['extra captures', 'useEffect(() => console.log(props.value), [props.value, props.other]);'],
		['coarser member paths', 'useEffect(() => console.log(props.value), [props]);'],
		['opaque arrays', 'useEffect(() => console.log(props.value), props.dependencies);'],
		['spread dependencies', 'useEffect(() => console.log(props.value), [...props.dependencies]);'],
		['layout effects', 'useLayoutEffect(() => console.log(props.value), []);'],
		['insertion effects', 'useInsertionEffect(() => console.log(props.value), []);'],
		['imperative handles', 'useImperativeHandle(props.ref, () => ({ value: props.value }), []);'],
	])('rejects %s while preserving compatibility', (_label, setup) => {
		const source = app(setup);
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(strong(source), '/src/App.tsrx')).toThrow(EXPLICIT);
	});

	it.each(['useEffect', 'useLayoutEffect', 'useInsertionEffect'])(
		'rejects null dependencies on %s',
		(hook) => {
			const source = app(`${hook}(() => console.log(props.value), null as any);`);
			expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
			expect(() => compile(strong(source), '/src/App.tsrx')).toThrow(EVERY_RENDER);
		},
	);

	it('leaves useCallback dependency control to the author without Strong diagnostics', () => {
		for (const deps of [
			'',
			', undefined',
			', [props.value]',
			', [props.revision]',
			', []',
			', props.dependencies',
			', null',
		]) {
			const source = strong(
				app(
					`const value = useCallback(() => props.value * 2${deps});`,
					'<span>{String(value)}</span>',
				),
			);
			for (const options of [{}, { dev: true }, { mode: 'server' }]) {
				expect(compile(source, '/src/App.tsrx', options as any).diagnostics).toEqual([]);
			}
			expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toEqual([]);
		}
	});

	it('allows inferred, complete, coarser, extra, opaque, and null useMemo dependencies while rejecting missing captures', () => {
		for (const deps of [
			'',
			', undefined',
			', [props.value]',
			', [props]',
			', [props.value, props.revision]',
			', props.dependencies',
			', [...props.dependencies]',
			', null',
		]) {
			const source = strong(
				app(`const value = useMemo(() => props.value * 2${deps});`, '<span>{String(value)}</span>'),
			);
			for (const options of [{}, { dev: true }, { mode: 'server' }]) {
				expect(compile(source, '/src/App.tsrx', options as any).diagnostics).toEqual([]);
			}
			expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toEqual([]);
		}
		for (const deps of [', []', ', [props.revision]']) {
			const source = app(
				`const value = useMemo(() => props.value * 2${deps});`,
				'<span>{String(value)}</span>',
			);
			expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
			expect(() => compile(strong(source), '/src/App.tsrx')).toThrow(EXPLICIT);
		}
	});

	it.each([
		["import { useMemo as memo } from 'octane';", 'memo'],
		["import * as Octane from 'octane';", 'Octane.useMemo'],
		["import * as Octane from 'octane'; const { useMemo: memo } = Octane;", 'memo'],
		["import { useMemo } from 'octane/server';", 'useMemo'],
	])('enforces missing useMemo captures through recognized bindings: %s', (imports, callee) => {
		const missing = strong(`${imports}
export function useExample(props) { return ${callee}(() => props.value, [props.revision]); }`);
		expect(() => compile(missing, '/src/useExample.tsrx')).toThrow(EXPLICIT);
		expect(() => slotHooks(missing, '/src/useExample.ts')).toThrow(EXPLICIT);
		expect(compileToVolarMappings(missing, '/src/useExample.tsrx').diagnostics).toEqual(
			expect.arrayContaining([expect.objectContaining({ code: EXPLICIT, severity: 'error' })]),
		);
		const complete = strong(`${imports}
export function useExample(props) { return ${callee}(() => props.value, [props.value, props.revision]); }`);
		expect(compile(complete, '/src/useExample.tsrx').diagnostics).toEqual([]);
		expect(slotHooks(complete, '/src/useExample.ts')?.diagnostics ?? []).toEqual([]);
		expect(compileToVolarMappings(complete, '/src/useExample.tsrx').diagnostics).toEqual([]);
	});

	it.each([
		["import { useCallback as callback } from 'octane';", 'callback'],
		["import * as Octane from 'octane';", 'Octane.useCallback'],
		["import * as Octane from 'octane'; const { useCallback: callback } = Octane;", 'callback'],
		["import { useCallback } from 'octane/server';", 'useCallback'],
		["import { useCallback } from 'octane';", 'useCallback?.'],
		["import * as Octane from 'octane';", 'Octane?.useCallback'],
	])(
		'accepts manual useCallback dependencies through recognized bindings: %s',
		(imports, callee) => {
			const source = strong(`${imports}
export function useExample(props) { return ${callee}(() => props.value, [props.revision]); }`);
			expect(compile(source, '/src/useExample.tsrx').diagnostics).toEqual([]);
			expect(slotHooks(source, '/src/useExample.ts')?.diagnostics ?? []).toEqual([]);
			expect(compileToVolarMappings(source, '/src/useExample.tsrx').diagnostics).toEqual([]);
		},
	);

	it.each([
		'useEffect(() => console.log(props.value), [props.value]);',
		'useEffect(() => console.log(props.first, props.second), [props.second, props.first]);',
		'useEffect(() => console.log(props.value), [props.value, props.value]);',
		'useEffect(() => console.log("mounted"), []);',
		'const ref = useRef(null); const [value, setValue] = useState(0); useEffect(() => { console.log(value, ref.current); }, [value]);',
		'const event = useEffectEvent(() => console.log(props.value)); useEffect(() => { event(); }, []);',
		'const ref = useRef(null); useEffect(() => { console.log(ref.current, props.value); }, [ref, props.value]);',
	])('reports equivalent explicit dependencies as a non-fatal redundancy hint', (setup) => {
		const result = compile(strong(app(setup)), '/src/App.tsrx');
		expect(result.diagnostics).toEqual(
			expect.arrayContaining([expect.objectContaining({ code: REDUNDANT, severity: 'hint' })]),
		);
	});

	it('treats stable imported and module-invariant entries as redundant rather than conflicting', () => {
		const source = strong(`import { useEffect, useRef } from 'octane';
import { observe } from './observe';
const LIMIT = 10;
export function App(props) @{
  const ref = useRef(null);
  useEffect(() => observe(LIMIT, ref.current, props.value), [observe, LIMIT, ref, props.value]);
  <div ref={ref} />
}`);
		expect(compile(source, '/src/App.tsrx').diagnostics).toEqual(
			expect.arrayContaining([expect.objectContaining({ code: REDUNDANT, severity: 'hint' })]),
		);
	});

	it('does not treat callback argument reordering as equivalent', () => {
		const source = app(
			'useEffect((first, second) => console.log(props.first, props.second, first, second), [props.second, props.first]);',
		);
		expect(() => compile(strong(source), '/src/App.tsrx')).toThrow(EXPLICIT);
	});

	it('preserves the argument positions observable through a function callback', () => {
		const source = app(
			'useEffect(function () { console.log(props.first, props.second, arguments[0]); }, [props.second, props.first]);',
		);
		expect(() => compile(strong(source), '/src/App.tsrx')).toThrow(EXPLICIT);
	});

	it('respects aliased imports, namespaces, and immutable hook aliases', () => {
		for (const [imports, setup] of [
			[
				"import { useEffect as effect } from 'octane';",
				'effect(() => console.log(props.value), []);',
			],
			[
				"import * as Octane from 'octane';",
				'Octane.useEffect(() => console.log(props.value), []);',
			],
			[
				"import { useEffect } from 'octane'; const effect = useEffect;",
				'effect(() => console.log(props.value), []);',
			],
			[
				"import * as Octane from 'octane'; const effect = Octane.useEffect;",
				'effect(() => console.log(props.value), []);',
			],
		]) {
			expect(() =>
				compile(
					strong(`${imports}\nexport function App(props) @{ ${setup} <div /> }`),
					'/src/App.tsrx',
				),
			).toThrow(EXPLICIT);
		}
	});

	it('preserves shadowed and unrelated same-named functions', () => {
		for (const source of [
			`import { useEffect, useMemo, useCallback } from './other'; export function App(props) @{ useEffect(props.callback, null); const value = useMemo(props.callback, []); const cb = useCallback(props.callback); <div /> }`,
			`export function App({ useEffect, useMemo, useCallback }) @{ useEffect(() => 1, null); useMemo(() => 1, []); useCallback(() => 1); <div /> }`,
			`import * as Other from './other'; const { useMemo } = Other; export function App(props) @{ useMemo?.(() => props.value); Other?.useEffect(() => props.value, []); <div /> }`,
			`import * as Octane from 'octane'; export function App({ Octane, useMemo }) @{ const { useEffect: effect } = Octane; effect?.(() => 1, []); Octane?.useMemo(() => 1); useMemo?.(() => 1); <div /> }`,
		])
			expect(() => compile(strong(source), '/src/App.tsrx')).not.toThrow();
	});

	it.each([
		'undefined',
		'(undefined)',
		'(undefined as undefined)',
		'(undefined satisfies undefined)',
		'undefined!',
	])('treats unshadowed %s as the optional dependency form', (dependencies) => {
		for (const [imports, callee] of [
			["import { useEffect } from 'octane';", 'useEffect'],
			["import { useEffect as effect } from 'octane';", 'effect'],
			["import * as Octane from 'octane';", 'Octane.useEffect'],
		]) {
			const source = strong(
				`${imports} export function useLog(props) { ${callee}(() => console.log(props.value), ${dependencies}); }`,
			);
			for (const options of [{}, { dev: true }, { mode: 'server' }])
				expect(() => compile(source, '/src/useLog.tsrx', options as any)).not.toThrow();
			expect(() => slotHooks(source, '/src/useLog.ts')).not.toThrow();
			expect(compileToVolarMappings(source, '/src/useLog.tsrx').diagnostics).toEqual([]);
		}
	});

	it.each([
		'export function useLog(props, undefined) { useEffect(() => console.log(props.value), undefined); }',
		'const undefined = []; export function useLog(props) { useEffect(() => console.log(props.value), (undefined as any)); }',
	])('retains explicit policy for a shadowed undefined binding', (declaration) => {
		const source = strong(`import { useEffect } from 'octane'; ${declaration}`);
		expect(() => compile(source, '/src/useLog.tsrx')).toThrow(EXPLICIT);
		expect(() => slotHooks(source, '/src/useLog.ts')).toThrow(EXPLICIT);
		expect(compileToVolarMappings(source, '/src/useLog.tsrx').diagnostics).toEqual(
			expect.arrayContaining([expect.objectContaining({ code: EXPLICIT })]),
		);
	});

	it.each(['event', 'alias'])('rejects removing an explicit dependency on %s', (entry) => {
		const source = strong(
			app(`const event = useEffectEvent(() => props.value);
			const alias = event;
			useEffect(() => { event(); }, [${entry}]);`),
		);
		expect(compileToVolarMappings(source, '/src/App.tsrx').diagnostics).toEqual(
			expect.arrayContaining([expect.objectContaining({ code: EXPLICIT, severity: 'error' })]),
		);
	});

	it('retains Effect Event dependency errors', () => {
		const source = app(
			'const event = useEffectEvent(() => console.log(props.value)); useEffect(() => event(), [event]);',
		);
		expect(() => compile(strong(source), '/src/App.tsrx')).toThrow(
			'OCTANE_STRONG_EFFECT_EVENT_DEPENDENCY',
		);
	});

	it('uses authored argument locations in Volar diagnostics', () => {
		const source = strong(app('useEffect(() => console.log(props.value), []);'));
		const result = compileToVolarMappings(source, '/src/App.tsrx');
		const diagnostic = result.diagnostics.find((item: any) => item.code === EXPLICIT);
		expect(diagnostic).toBeDefined();
		expect(diagnostic?.start.offset).toBe(source.indexOf('[]'));
	});

	it('retains redundant dependency hints from the plain surgical pass', () => {
		const source = `"use strong"; import { useEffect } from 'octane'; export function useLog(value: string) { useEffect(() => console.log(value), [value]); }`;
		expect(slotHooks(source, '/src/useLog.ts')?.diagnostics).toEqual(
			expect.arrayContaining([expect.objectContaining({ code: REDUNDANT, severity: 'hint' })]),
		);
	});

	// Compatibility modules infer `null` here and run the hook every render.
	it.each([
		'useEffect(() => console.log(prefix)); const prefix = props.prefix;',
		'useEffect(() => console.log(prefix), undefined); const prefix = props.prefix;',
		'useLayoutEffect(() => console.log(prefix)); var prefix = props.prefix;',
		'useImperativeHandle(props.ref, () => ({ prefix })); const prefix = props.prefix;',
	])('rejects an omitted list that reads a later declaration: %s', (setup) => {
		const source = app(setup);
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
		expect(() => compile(strong(source), '/src/App.tsrx')).toThrow(
			/UNTRACKED_EFFECT\] Strong mode does not allow \w+ to read `prefix` before its declaration/,
		);
		const reordered = strong(app(setup.replace(/^(.*?;) (.*)$/, '$2 $1')));
		expect(() => compile(reordered, '/src/App.tsrx')).not.toThrow();
	});

	it('rejects an omitted list that reads a variable assigned after the call', () => {
		const setup = 'let label = props.a; useEffect(() => console.log(label)); label = props.b;';
		expect(() => compile(app(setup), '/src/App.tsrx')).not.toThrow();
		expect(() => compile(strong(app(setup)), '/src/App.tsrx')).toThrow(
			/UNTRACKED_EFFECT\] Strong mode does not allow useEffect to read `label` while the component assigns it after the call/,
		);
		const assignedFirst =
			'let label = props.a; label = props.b; useEffect(() => console.log(label));';
		expect(() => compile(strong(app(assignedFirst)), '/src/App.tsrx')).not.toThrow();
	});

	it('rejects a later declaration read by a plain TypeScript hook', () => {
		const source = `"use strong"; import { useEffect } from 'octane'; export function useLog(value: string) { useEffect(() => console.log(label)); const label = value.trim(); }`;
		expect(() => slotHooks(source, '/src/useLog.ts')).toThrow(EVERY_RENDER);
		expect(() => compile(source, '/src/useLog.tsrx')).toThrow(EVERY_RENDER);
	});

	it('enforces policies in plain TypeScript and .tsrx', () => {
		const source = `"use strong"; import { useEffect } from 'octane'; export function useLog(value: string) { useEffect(() => console.log(value), []); }`;
		expect(() => slotHooks(source, '/src/useLog.ts')).toThrow(EXPLICIT);
		expect(() => compile(source, '/src/useLog.tsrx')).toThrow(EXPLICIT);
	});

	it.each([{ mode: 'client' }, { mode: 'server' }, { dev: true }, { hmr: true }])(
		'enforces the same authoring contract in %j',
		(options) => {
			expect(() =>
				compile(
					strong(app('useEffect(() => console.log(props.value), []);')),
					'/src/App.tsrx',
					options as any,
				),
			).toThrow(EXPLICIT);
		},
	);
	it('keeps reflective callbacks live without requiring automatic caching', () => {
		const source =
			app('useRead(props);') +
			`
			function useRead(props) {
				const read = () => eval('props.value');
				useEffect(() => console.log(read()));
			}`;
		expect(() => compile(strong(source), '/src/Reflective.tsrx')).not.toThrow();
		expect(compileToVolarMappings(strong(source), '/src/Reflective.tsrx').diagnostics).toEqual([]);
	});

	it('keeps host attribute literals in their templates', () => {
		// Only component props and ref arrays rely on a literal's identity.
		const source = `export function List(props) @{
			<ul style={{ margin: 0 }}>
				@for (const row of props.rows; key row.id) {
					<li style={{ color: 'red', padding: '4px' }}>{row.label as string}</li>
				}
			</ul>
		}`;
		const templates = (code: string) =>
			compile(code, '/src/List.tsrx', {
				dev: false,
				hmr: false,
				inspect: true,
			}).inspect.templates.map((template: { html: string }) => template.html);
		expect(templates(strong(source))).toEqual(templates(source));
	});

	it('retains hashbang syntax when a plain module needs a cache', () => {
		const source = `#!/usr/bin/env node
"use strong"; import { useEffect } from 'octane'; export function useOptions(value: string) { const options = { value }; useEffect(() => console.log(options)); }`;
		const result = slotHooks(source, '/src/useOptions.ts');
		expect(result?.code.startsWith('#!/usr/bin/env node')).toBe(true);
	});
	it.each([false, true])(
		'rejects generated caches with manual slots (inline=%s)',
		(inlineHookMemo) => {
			const source = `"use strong"; import { useEffect } from 'octane'; export function useOptions(value: string) { const options = { value }; useEffect(() => console.log(options)); }`;
			expect(() =>
				slotHooks(source, '/src/useOptions.ts', { manualSlots: true, inlineHookMemo }),
			).toThrow('OCTANE_STRONG_AUTOMATIC_MEMO_UNSUPPORTED');
		},
	);

	it.each([
		['', 'useEffect(() => console.log(props.value), [])', EXPLICIT],
		[
			"import * as Octane from 'octane/server'; const {useEffect: effect}=Octane;",
			'effect(() => console.log(props.value), [])',
			EXPLICIT,
		],
	])('matches compiler hook identity for server and unbound calls %s %s', (imports, call, code) => {
		const source = strong(`${imports} export function App(props) @{ ${call}; <div/> }`);
		expect(() => compile(source, '/src/HookIdentity.tsrx')).toThrow(code);
		expect(compileToVolarMappings(source, '/src/HookIdentity.tsrx').diagnostics).toEqual(
			expect.arrayContaining([expect.objectContaining({ code })]),
		);
	});

	it.each([
		[
			"import { useEffect } from 'octane';",
			'useEffect?.(() => console.log(props.value), [])',
			EXPLICIT,
		],
		[
			"import * as Octane from 'octane';",
			'Octane.useEffect?.(() => console.log(props.value), [])',
			EXPLICIT,
		],
		[
			"import * as Octane from 'octane'; const { useEffect: effect } = Octane;",
			'effect(() => console.log(props.value), [])',
			EXPLICIT,
		],
	])(
		'enforces hook identity through optional/destructured spelling %s %s',
		(imports, call, code) => {
			const setup = `${imports} export function useExample(props) { const result = ${call}; return result; }`;
			const source = strong(setup);
			expect(() => compile(setup, '/src/useExample.tsrx')).not.toThrow();
			expect(() => compile(source, '/src/useExample.tsrx')).toThrow(code);
			expect(() => slotHooks(source, '/src/useExample.ts')).toThrow(code);
			expect(compileToVolarMappings(source, '/src/useExample.tsrx').diagnostics).toEqual(
				expect.arrayContaining([expect.objectContaining({ code })]),
			);
		},
	);

	it('names missing captured values in explicit useMemo dependency lists while allowing valid near-matches', () => {
		const missing = strong(
			app(
				`const label = useMemo(() => props.user.name + props.suffix, [props.user]);`,
				'<p>{label as string}</p>',
			),
		);
		const [diagnostic] = compileToVolarMappings(missing, '/src/App.tsrx').diagnostics;
		expect(diagnostic).toMatchObject({ code: EXPLICIT, severity: 'error' });
		expect(diagnostic.message).toContain('`props.suffix`');

		// Destructuring default reads must not be hidden by a deeper authored dependency.
		const defaultRead = strong(`import { useMemo } from 'octane';
export function App(props: { user: { name: string }; fallback: { value?: { name: string } } }) @{
  const picked = useMemo(() => {
    const { value = props.user } = props.fallback;
    return value.name;
  }, [props.user.name, props.fallback]);
  <p>{picked as string}</p>
}`);
		expect(() => compile(defaultRead, '/src/App.tsrx')).toThrow(EXPLICIT);

		// Valid near-matches: inferred, coarser ancestor (including optional-chain spelling differences), invariant-only empty deps.
		const valid = strong(`import { useMemo, useRef, useState } from 'octane';
const FACTOR = 2;
export function App(props: { user: { profile: { name: string } }; suffix: string }) @{
  const [count, setCount] = useState(0);
  const box = useRef(null);
  const inferred = useMemo(() => (props.user?.profile?.name ?? '') + props.suffix);
  const ancestor = useMemo(() => props.user?.profile?.name ?? '', [props.user]);
  const nonOptionalToOptional = useMemo(() => props.user.profile.name, [props.user?.profile]);
  const optionalToNonOptional = useMemo(() => props.user?.profile?.name ?? '', [props.user.profile]);
  const invariant = useMemo(() => ({ factor: FACTOR, bump: () => setCount((c) => c + 1) }), []);
  <div ref={box}>{inferred as string}{ancestor as string}{nonOptionalToOptional as string}{optionalToNonOptional as string}{String(count + invariant.factor)}</div>
}`);
		expect(() => compile(valid, '/src/App.tsrx')).not.toThrow();
		expect(compileToVolarMappings(valid, '/src/App.tsrx').diagnostics).toEqual([]);
	});
});
