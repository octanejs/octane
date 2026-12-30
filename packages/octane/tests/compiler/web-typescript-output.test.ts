// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compile } from 'octane/compiler';
import { decodeMappings } from '../_source-map.js';

const parser = vi.hoisted(() => ({ javascript: false }));
vi.mock('../../src/compiler/parser.node.js', async (importOriginal) => {
	const native = await importOriginal<typeof import('../../src/compiler/parser.node.js')>();
	const javascript = await import('../../src/compiler/parser.browser.js');
	return {
		...native,
		parseModule: (...args: Parameters<typeof native.parseModule>) =>
			(parser.javascript ? javascript.parseModule : native.parseModule)(...args),
	};
});
afterEach(() => {
	parser.javascript = false;
	vi.unstubAllEnvs();
});

const PATHS = {
	octane: [fileURLToPath(new URL('../../src/index.ts', import.meta.url))],
	'octane/server': [fileURLToPath(new URL('../../src/server/index.ts', import.meta.url))],
	'octane/internal/client': [
		fileURLToPath(new URL('../../src/internal/client.ts', import.meta.url)),
	],
	'octane/internal/hydration-query': [
		fileURLToPath(new URL('../../src/signals/hydration-query-input.ts', import.meta.url)),
	],
	'octane/internal/server': [
		fileURLToPath(new URL('../../src/internal/server.ts', import.meta.url)),
	],
	'octane/signals': [fileURLToPath(new URL('../../src/signals/index.ts', import.meta.url))],
};

// Resolve against the runtime's actual signatures: synthetic adapters cannot
// catch a generated numeric slot or helper call that its real declaration rejects.
function typecheck(
	files: Record<string, string>,
	lib = ['lib.esnext.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
) {
	const directory = mkdtempSync(join(tmpdir(), 'octane-web-ts-'));
	try {
		for (const [name, source] of Object.entries(files))
			writeFileSync(join(directory, name), source);
		const program = ts.createProgram({
			rootNames: Object.keys(files).map((name) => join(directory, name)),
			options: {
				module: ts.ModuleKind.ESNext,
				moduleResolution: ts.ModuleResolutionKind.Bundler,
				noEmit: true,
				strict: true,
				verbatimModuleSyntax: true,
				skipLibCheck: true,
				target: ts.ScriptTarget.ESNext,
				lib,
				types: [],
				paths: PATHS,
			},
		});
		// The runtime has its own project checks. Here its types supply the real
		// contract, while diagnostics belong to the emitted module and its consumer.
		const diagnostics = [
			...program.getOptionsDiagnostics(),
			...Object.keys(files).flatMap((name) => {
				const source = program.getSourceFile(join(directory, name))!;
				return [
					...program.getSyntacticDiagnostics(source),
					...program.getSemanticDiagnostics(source),
				];
			}),
		];
		return diagnostics.map((diagnostic) => ({
			file: diagnostic.file?.fileName.slice(directory.length + 1),
			code: diagnostic.code,
			message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
		}));
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

it('preserves an inferred private memo callback return type observed by TypeScript', () => {
	const source = `import { memo } from 'octane';

const Counter = memo(function CounterImpl({ shown }: { shown: boolean }) @{
	if (!shown) return null;
	<button>visible</button>
});

export type CounterResult = ReturnType<typeof Counter.type>;
export const hidden: CounterResult = null;

export function App({ shown }: { shown: boolean }) @{
	<main><Counter shown={shown} /></main>
}`;
	const result = compile(source, '/src/memo-return-contract.tsrx', {
		mode: 'client',
		output: 'ts',
	});
	expect(result.diagnostics).toEqual([]);
	expect(typecheck({ 'memo-return-contract.ts': result.code })).toEqual([]);
});

it.each(['client', 'server'] as const)(
	'preserves typed writable template initializers in %s output',
	(mode) => {
		const source = `
		type Props = { label: string };
		type ViewBody = (props: Props) => void;
		export let View: ViewBody = (props) => @{ <span>{props.label}</span> };
		export var Other: (props: Props) => unknown = function Original(props: Props) @{ <span>{props.label}</span> };
		export function replace() {
			View = (props: Props) => { String(props.label); };
			Other = (props: Props) => props.label;
		}
	`;
		const result = compile(source, '/src/mutable-template.tsrx', { mode, output: 'ts' });
		expect(typecheck({ 'mutable-template.ts': result.code })).toEqual([]);
	},
);

it('typechecks generated traversal when the host exposes an opaque Node', () => {
	const result = compile(
		`export function Scene(props: { label: string }) @{
			<div><span title={props.label} /><div><span title={props.label} /></div></div>
		}`,
		'/src/scene.tsrx',
		{ mode: 'client', hmr: false, output: 'ts' },
	);
	expect(result.diagnostics).toEqual([]);
	expect(
		typecheck(
			{
				'host.d.ts': 'interface Node {} interface Element extends Node {}',
				'scene.ts': result.code,
				'consumer.ts':
					'declare const node: Node;\n// @ts-expect-error Host nodes are opaque.\nnode.firstChild;',
			},
			['lib.esnext.d.ts'],
		),
	).toEqual([]);
});

it.each([
	'request$.get() as typeof props.domain',
	"active ? (request$.get() as typeof props.domain) : 'inactive'",
])('keeps the type scope of an observed query read in its component: %s', (read) => {
	const source = `import { selection$, request$ } from './model';
export function QueryInput(props: { domain: string }) @{
  const selection = selection$.get();
  const active = selection?.id === props.domain;
  @try {
    const value = ${read};
    <input data-domain={props.domain} disabled={!active} defaultValue={value} />;
  } @pending { <span>Loading</span>; }
}`;
	const result = compile(source, '/src/query-input.tsrx', {
		mode: 'client',
		hmr: false,
		output: 'ts',
	});
	expect(result.diagnostics).toEqual([]);
	expect(result.code).toContain('octane/internal/hydration-query');
	expect(
		typecheck({
			'query-input.ts': result.code,
			'model.ts': `export const selection$ = { get: (): { id: string } | undefined => undefined };
export const request$ = { get: (): unknown => '' };`,
		}),
	).toEqual([]);
});

const COMPONENTS = {
	empty: `export function App() @{ <p>ready</p> }`,
	annotated: `export interface Props { label: string }
		export function format(__s: string): string { return __s.toUpperCase(); }
		export function App(props: Props) @{
			const label = [props.label].map((__s: string) => format(__s))[0];
			<p>{label as string}</p>
		}`,
	generic: `export function App<T extends { label: string }>(props: { value: T }) @{
		<p>{props.value.label as string}</p>
	}
	export function Defaulted<T = string, U = T>(props: { value: U; show: boolean }) @{
		<section>@if (props.show) {
			const value: U = props.value;
			<p>{String(value)}</p>
		}</section>
	}
	export function Scoped<T = string>(props: { value: T; show: boolean }) @{
		type Box<U> = { external: T; own: U };
		type Own<T> = { value: T };
		<section>@if (props.show) {
			const box: Box<number> = { external: props.value, own: 1 };
			const own: Own<number> = { value: box.own };
			<p>{String(box.external) + own.value}</p>
		}</section>
	}`,
	contextual: `interface Props { label: string }
		export const App: (props: Props) => unknown = props => @{ <p>{props.label as string}</p> };`,
	asserted: `interface Props { label: string }
		export const App = (props => @{ <p>{props.label as string}</p> }) as ((props: Props) => unknown);`,
	satisfies: `interface Props { label: string }
		export const App = (props => @{ <p>{props.label as string}</p> }) satisfies ((props: Props) => unknown);`,
	wrappedDefault: `interface Props { label: string }
		export default ((props) => @{ <p title={props.label} /> }) satisfies ((props: Props) => unknown);`,
	returned: `export interface Props { label: string }
		export function App(props: Props) { return <p>{props.label as string}</p>; }`,
	nativeReads: `import { use } from 'octane'; import 'octane/signals';
		export function App(props: { load: () => Promise<string> }) @{
			const value = use(props.load());
			<p>{value as string}</p>
		}`,
};

const IMPORTS = `import { App as Empty } from './empty';
import { App as Annotated } from './annotated';
import { App as Generic, Defaulted, Scoped } from './generic';
import { App as Contextual } from './contextual';
import { App as Asserted } from './asserted';
import { App as Satisfied } from './satisfies';
import Default from './wrappedDefault';
import { App as Returned } from './returned';
const Specialized = Generic<{ label: string; count: number }>;`;

for (const parserName of ['native', 'javascript']) {
	for (const mode of ['client', 'server'] as const) {
		describe(`web TypeScript output with the ${parserName} parser in ${mode} mode`, () => {
			it('keeps empty type imports erased while preserving side-effect imports', () => {
				parser.javascript = parserName === 'javascript';
				const source = `// Keep this augmentation type-only.
import type {} from './augmentation' with { 'resolution-mode': 'import' };
import './startup';
export function App() @{ <p>ready</p> }`;
				const result = compile(source, '/src/empty-import.tsrx', {
					mode,
					hmr: false,
					output: 'ts',
				});
				expect(result.diagnostics).toEqual([]);
				const parsed = ts.createSourceFile(
					'empty-import.ts',
					result.code,
					ts.ScriptTarget.Latest,
					true,
				);
				const imports = parsed.statements.filter(ts.isImportDeclaration);
				const augmentation = imports.find(
					(node) => node.moduleSpecifier.getText(parsed) === "'./augmentation'",
				);
				expect(augmentation?.importClause?.isTypeOnly).toBe(true);
				expect(
					augmentation?.attributes?.elements.map(({ name, value }) => [
						name.getText(parsed),
						value.getText(parsed),
					]),
				).toEqual([["'resolution-mode'", "'import'"]]);
				expect(result.code).toContain('// Keep this augmentation type-only.');
				const outputLines = result.code.split('\n');
				const importLine = outputLines.findIndex((line) => line.includes("'./augmentation'"));
				const mappings = decodeMappings(result.map.mappings)[importLine];
				expect(mappings).toContainEqual([outputLines[importLine].indexOf('import type'), 0, 1, 0]);
				expect(mappings).toContainEqual([
					outputLines[importLine].indexOf("'./augmentation'"),
					0,
					1,
					source.split('\n')[1].indexOf("'./augmentation'"),
				]);
				const emitted = ts.transpileModule(result.code, {
					compilerOptions: { module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true },
				}).outputText;
				expect(emitted).not.toContain('./augmentation');
				expect(emitted).toContain('./startup');
				const runtime = compile(source, '/src/empty-import.tsrx', {
					mode,
					hmr: false,
					output: 'js',
				});
				expect(runtime.code).not.toContain('./augmentation');
				expect(runtime.code).toContain('./startup');
			});

			it('keeps the existing Fragment lowering for type-only Octane imports', () => {
				parser.javascript = parserName === 'javascript';
				const cases = [
					["import type { Fragment } from 'octane';", 'Fragment'],
					["import { type Fragment } from 'octane';", 'Fragment'],
					["import type { Fragment as Group } from 'octane';", 'Group'],
					["import type * as Native from 'octane';", 'Native.Fragment'],
				];
				const files: Record<string, string> = {};
				for (const [index, [declaration, tag]] of cases.entries()) {
					const result = compile(
						`${declaration} export function App() @{
							<main><${tag}><p>fragment child</p></${tag}></main>
						}`,
						`/src/type-fragment-${index}.tsrx`,
						{ mode, hmr: false, output: 'ts' },
					);
					expect(result.diagnostics).toEqual([]);
					files[`type-fragment-${index}.ts`] = result.code;
				}
				expect(typecheck(files)).toEqual([]);
			});

			it('typechecks hooks whose callbacks run only in the browser', () => {
				parser.javascript = parserName === 'javascript';
				const result = compile(
					`import {
						useEffect,
						useEffectEvent,
						useImperativeHandle,
						useInsertionEffect,
						useLayoutEffect,
						useLayoutSnapshot,
						useRef,
						useTrackedLayoutSnapshot,
					} from 'octane';
					export function App(props: { label: string }) @{
						const handle = useRef<{ focus(): void } | null>(null);
						const onReady = useEffectEvent((value: string) => console.log(value));
						useEffect(() => onReady(props.label));
						useLayoutEffect(() => () => console.log('cleanup'), [props.label]);
						useInsertionEffect(() => {});
						useImperativeHandle(handle, () => ({ focus() {} }));
						const width: number = useLayoutSnapshot(() => 1, { initial: 0 });
						const height: number = useTrackedLayoutSnapshot(() => 1, { initial: 0 }, [props.label]);
						<p>{\`\${width}x\${height}\`}</p>
					}`,
					'/src/browser-callbacks.tsrx',
					{ mode, hmr: false, output: 'ts' },
				);
				expect(result.diagnostics).toEqual([]);
				expect(typecheck({ 'browser-callbacks.ts': result.code })).toEqual([]);
			});

			it('preserves a local value beside erased Fragment import metadata', () => {
				parser.javascript = parserName === 'javascript';
				const result = compile(
					`import type { Fragment } from 'octane';
					function Fragment() @{ <strong>local view</strong> }
					export function App() @{ <main><Fragment><p>ignored child</p></Fragment></main> }`,
					'/src/local-fragment.tsrx',
					{ mode, hmr: false, output: 'ts' },
				);
				const emitted = ts.transpileModule(result.code, {
					compilerOptions: { module: ts.ModuleKind.ESNext },
				}).outputText;
				expect(emitted).toContain('Fragment,');
			});

			it('preserves inline import types and their resolution mode', () => {
				parser.javascript = parserName === 'javascript';
				const source = `export type Entry = import('./peer').Entry<string>;
					export type Factory = typeof import('./peer').make<number>;
					export type Required = import('dual', { with: { 'resolution-mode': 'require' } }).Flavor;
					export type Imported = import('dual', { with: { 'resolution-mode': 'import' } }).Flavor;
					export function App({ entry }: { entry: Entry }) @{ <p>{entry.label as string}</p> }`;
				const result = compile(source, '/src/entry.tsrx', { mode, hmr: false, output: 'ts' });
				expect(result.lang).toBe('ts');
				expect(result.diagnostics).toEqual([]);
				expect(result.map.sourcesContent).toEqual([source]);
				const output = ts.createSourceFile('entry.ts', result.code, ts.ScriptTarget.Latest, true);
				const importModes = output.statements.flatMap((statement) => {
					if (!ts.isTypeAliasDeclaration(statement) || !ts.isImportTypeNode(statement.type))
						return [];
					return (
						statement.type.attributes?.elements.map(({ value }) => value.getText(output)) ?? []
					);
				});
				expect(importModes.map((value) => value.slice(1, -1))).toEqual(['require', 'import']);
				expect(
					typecheck({
						'entry.ts': result.code,
						'peer.ts':
							'export type Entry<T> = { label: T }; export function make<T>(value: T) { return value; }',
						'dual.d.ts': "declare module 'dual' { export type Flavor = string; }",
						'consumer.ts': `import type { Entry, Factory } from './entry';
							const entry: Entry = { label: 'ready' };
							const make: Factory = (value) => value + 1;
							// @ts-expect-error The imported entry retained its string argument.
							const invalid: Entry = { label: 42 };
							// @ts-expect-error The type query retained its number argument.
							make(entry.label);`,
					}),
				).toEqual([]);
				const runtime = compile(source, '/src/entry.tsrx', { mode, hmr: false });
				expect(runtime.diagnostics).toEqual([]);
				expect(runtime.code).not.toContain('./peer');
				expect(runtime.code).not.toContain('dual');
			});

			it('emits valid TypeScript for destructured keyed rows', () => {
				parser.javascript = parserName === 'javascript';
				const result = compile(
					`export function App(props: { rows: [number, string][]; prefix: string }) @{
						<main>
							<ul>@for (const [id, label] of props.rows; key id) {
								<li>{label}</li>
							}</ul>
							<ul>@for (const [id, label] of props.rows; index position; key props.prefix + id + position) {
								<li>{label}</li>
							}</ul>
						</main>
					}`,
					'/src/keyed-rows.tsrx',
					{ mode, hmr: false, output: 'ts' },
				);
				expect(result.diagnostics).toEqual([]);
				const emitted = ts.transpileModule(result.code, {
					fileName: 'keyed-rows.ts',
					compilerOptions: { module: ts.ModuleKind.ESNext },
					reportDiagnostics: true,
				});
				expect(emitted.diagnostics).toEqual([]);
			});

			it('keeps generic class members in their enclosing type scope', () => {
				parser.javascript = parserName === 'javascript';
				const result = compile(
					`export class Selection<T> {
						constructor(readonly current: T) {}
					}
					export const Cursor = class<T> extends Selection<T> {
						read(): T { return this.current; }
					};`,
					'/src/selection.ts',
					{ mode, hmr: false, output: 'ts' },
				);
				expect(
					typecheck({
						'selection.ts': result.code,
						'consumer.ts': `import { Cursor } from './selection';
							const cursor = new Cursor(42);
							cursor.read().toFixed();
							// @ts-expect-error The inferred entry is a number.
							cursor.read().toUpperCase();`,
					}),
				).toEqual([]);
			});

			if (mode === 'server') {
				it('typechecks nullable memo output in ordinary server components', () => {
					parser.javascript = parserName === 'javascript';
					const result = compile(
						`import { memo } from 'octane';
							type Props = { shown: boolean };
							const Panel = memo(function Panel({ shown }: Props) @{
								if (!shown) return null;
								<output>ready</output>
							});
							const Marker = memo(function Marker({ shown }: Props) @{
								if (!shown) return null;
								<circle r="12" />
							});
							export type PanelResult = ReturnType<typeof Panel.type>;
							export type MarkerResult = ReturnType<typeof Marker.type>;
							export function App(props: Props) @{
								<main>
									<Panel shown={props.shown} />
									<Panel key="spread" {...props} />
									<svg><Marker shown={props.shown} /></svg>
								</main>
							}`,
						'/src/nullable-memo.tsrx',
						{ mode, strong: true, hmr: false, output: 'ts' },
					);
					expect(result.diagnostics).toEqual([]);
					expect(
						typecheck({
							'nullable-memo.ts': result.code,
							'compiled-only.ts': `import { ssrComponent, ssrHtml } from 'octane/internal/server';
								import type { SSRScope } from 'octane/internal/server';
								import type { PanelResult } from './nullable-memo';
								declare const scope: SSRScope;
								declare const checked: true | undefined;
								const hidden: PanelResult = null;
								const nullable = (_props: { shown: boolean }, _scope: SSRScope): string | null => hidden;
								const compiled = () => ssrHtml('ready');
								ssrComponent(scope, nullable, { shown: false }, false, undefined, undefined, undefined, undefined, undefined);
								ssrComponent(scope, compiled, {}, false, undefined, undefined, undefined, undefined, checked);
								// @ts-expect-error The compiled-only path does not accept null.
								ssrComponent(scope, nullable, { shown: false }, false, undefined, undefined, undefined, undefined, true);
								// @ts-expect-error A flag that may be true still needs compiled output.
								ssrComponent(scope, nullable, { shown: false }, false, undefined, undefined, undefined, undefined, checked);`,
						}),
					).toEqual([]);
				});
			}

			it('preserves authored component props and generic declarations for TypeScript consumers', () => {
				parser.javascript = parserName === 'javascript';
				const files: Record<string, string> = {};
				for (const [name, source] of Object.entries(COMPONENTS)) {
					const result = compile(source, `/src/${name}.tsrx`, { mode, hmr: false, output: 'ts' });
					expect(result.lang).toBe('ts');
					expect(result.diagnostics).toEqual([]);
					files[`${name}.ts`] = result.code;
				}
				files['good.ts'] = `${IMPORTS}
					Empty();
					const a: Parameters<typeof Annotated>[0] = { label: 'ok' };
					const b: Parameters<typeof Specialized>[0] = { value: { label: 'ok', count: 1 } };
					const defaults: Parameters<typeof Defaulted<string>>[0] = { value: 'ok', show: true };
					const scoped: Parameters<typeof Scoped<string>>[0] = { value: 'ok', show: true };
					const c: Parameters<typeof Contextual>[0] = { label: 'ok' };
					const d: Parameters<typeof Asserted>[0] = { label: 'ok' };
					const e: Parameters<typeof Satisfied>[0] = { label: 'ok' };
					const f: Parameters<typeof Returned>[0] = { label: 'ok' };
					const g: Parameters<typeof Default>[0] = { label: 'ok' };`;
				files['bad.ts'] = `${IMPORTS}
					const a: Parameters<typeof Annotated>[0] = {};
					const b: Parameters<typeof Specialized>[0] = { value: { label: 'ok' } };
					const c: Parameters<typeof Contextual>[0] = {};
					const d: Parameters<typeof Asserted>[0] = {};
					const e: Parameters<typeof Satisfied>[0] = {};
					const f: Parameters<typeof Returned>[0] = {};
					const g: Parameters<typeof Default>[0] = {};`;
				const diagnostics = typecheck(files);
				expect(diagnostics.filter((diagnostic) => diagnostic.file !== 'bad.ts')).toEqual([]);
				expect(diagnostics).toHaveLength(7);
				for (const diagnostic of diagnostics) {
					expect(diagnostic.code).toBe(2741);
					expect(diagnostic.message).toMatch(/Property '(label|count)' is missing/);
				}
			});

			it('preserves local types in capture-free hook callbacks moved out of their component', () => {
				parser.javascript = parserName === 'javascript';
				const source = `import { useMemo as useCached, useSyncExternalStore } from 'octane';
					export function App() @{
						interface Base { label: string }
						interface Value extends Base {}
						type Label = string;
						type Listener = () => void;
						const value = useCached((() => {
							const current: Value = { label: 'ready' };
							return current;
						}) satisfies (() => Value));
						const external = useSyncExternalStore(
							(notify: Listener) => () => {},
							(): Label => 'external',
							(): Label => 'server',
						);
						const inferred = useSyncExternalStore(
							notify => () => {},
							() => 'inferred',
							() => 'server',
						);
						<p>{value.label + external + inferred}</p>
					}`;
				const result = compile(source, '/src/callback-types.tsrx', {
					mode,
					dev: false,
					hmr: false,
					output: 'ts',
				});
				expect(
					typecheck({
						'callbacks.ts': result.code,
						'consumer.ts': `import { App } from './callbacks'; App();`,
					}),
				).toEqual([]);
			});

			it('typechecks a state value captured by output after an early return', () => {
				parser.javascript = parserName === 'javascript';
				vi.stubEnv('OCTANE_COMPILE_FROZEN_AST', '1');
				vi.stubEnv('OCTANE_COMPILE_ASSERT_LOC', '1');
				const source = `import { useState } from 'octane';
					export function App({ hide }: { hide: boolean }) @{
						if (hide) return null;
						const [count] = useState(1);
						<output>{count as number}</output>
					}`;
				const { code } = compile(source, '/src/App.tsrx', { mode, output: 'ts' });
				expect(typecheck({ 'app.ts': code })).toEqual([]);
			});

			it('preserves the no-initializer overload for typed state and its updater', () => {
				parser.javascript = parserName === 'javascript';
				const source = `import { useState } from 'octane';
					import * as Octane from 'octane';
					export function App<T>() @{
						const [direct] = useState<number>();
						const [state, setState, read] = Octane.useState<string>();
						const [fn] = useState<(value: number) => number>();
						const [Ctor] = useState<new () => { value: string }>();
						const [conditional] = useState<T extends string ? 'yes' : 'no'>();
						const result: number | undefined = fn?.(1);
						const created: string | undefined = Ctor === undefined ? undefined : new Ctor().value;
						const variant: 'yes' | 'no' | undefined = conditional;
						const own: number | undefined = direct;
						const getState: () => string | undefined = read;
						const update = () => setState(previous => previous === undefined ? 'next' : undefined);
						<button onClick={update}>
							{[own, state, getState(), result, created, variant].map(String).join(':')}
						</button>
					}`;
				const result = compile(source, '/src/App.tsrx', { mode, output: 'ts' });
				expect(typecheck({ 'app.ts': result.code })).toEqual([]);
			});

			it('emits valid typed hook and control-flow code with scoped type aliases', () => {
				parser.javascript = parserName === 'javascript';
				vi.stubEnv('OCTANE_COMPILE_FROZEN_AST', '1');
				vi.stubEnv('OCTANE_COMPILE_ASSERT_LOC', '1');
				const source = `import { useState, useMemo, useCallback, useLayoutEffect, useLazyRef as useCell } from 'octane';
					import * as Octane from 'octane';
					export interface Props<T> { items: T[]; visible: boolean; prefix: string; report: (value: string) => void }
					export function App<T extends { id: string; label: string }>(props: Props<T>) @{
						type Label = string;
						type Prefix = typeof props.prefix;
						type Item = T;
						type Key = string;
						const first = useCell(() => props.prefix);
						const second = Octane.useLazyRef<string>(() => props.prefix);
						const [count, setCount, getCount] = useState<number | null>(null);
						const suffix = useMemo<Label>(() => first.current + second.current + (count ?? 0));
						const click = useCallback(() => setCount((getCount() ?? 0) + 1));
						useLayoutEffect(() => { props.report(suffix); });
						<section>
							@if (props.visible) {
								const prefix: Prefix = props.prefix;
								const labels = props.items.map(item => item.label).join(',');
								const namedLabels = props.items.map(__s => __s.label).join(',');
								<ul title={prefix + labels + namedLabels}>@for (const item of props.items; key item.id as Key) {
									type ItemLabel = Label;
									const selected: Item = item;
									const read = (__s: T): ItemLabel => __s.label;
									const label: ItemLabel = read(selected);
									<li><button onClick={click}>{label + suffix}</button></li>
								}</ul>
							} @else { <p>hidden</p> }
						</section>
					}
					export function First(props: { show: boolean }) @{
						type Value = string;
						<section>@if (props.show) {
							const value: Value = 'first';
							<p>{value as string}</p>
						}</section>
					}
					export function Second(props: { show: boolean }) @{
						type Value = number;
						<section>@if (props.show) {
							const value: Value = 2;
							<p>{String(value)}</p>
							}</section>
					}
					export function Boundary(props: { read: () => string }) @{
						type Failure = { message: string };
						@try { <p>{props.read() as string}</p> }
						@catch (error: unknown) {
							const failure = error as Failure;
							<p>{failure.message as string}</p>
						}
					}`;
				const result = compile(source, '/src/control.tsrx', { mode, hmr: false, output: 'ts' });
				const catchMisuse = compile(
					`export function App() @{
					@try { <p>ready</p> }
					@catch (error: unknown) { const message: string = error; <p>{message}</p> }
				}`,
					'/src/catch-misuse.tsrx',
					{ mode, hmr: false, output: 'ts' },
				);
				const lazyRefMisuse = compile(
					`import { useLazyRef } from 'octane';
					 export function App() @{ const ref = useLazyRef<string>(() => 123); <p>{ref.current}</p> }`,
					'/src/lazy-ref-misuse.tsrx',
					{ mode, hmr: false, output: 'ts' },
				);
				const moduleQuery = compile(
					`const label = 'allowed' as const;
					export function App(props: { show: boolean }) @{
						type Label = typeof label;
						@if (props.show) { const value: Label = 'wrong'; <p>{value}</p> }
					}`,
					'/src/module-query.tsrx',
					{ mode, hmr: false, output: 'ts' },
				);
				const queryDiagnostics = typecheck({ 'module-query.ts': moduleQuery.code });
				expect(queryDiagnostics).toEqual([
					{
						file: 'module-query.ts',
						code: 2322,
						message: `Type '"wrong"' is not assignable to type '"allowed"'.`,
					},
				]);
				const catchDiagnostics = typecheck({
					'catch-misuse.ts': catchMisuse.code,
					'lazy-ref-misuse.ts': lazyRefMisuse.code,
				});
				expect(catchDiagnostics).toEqual([
					{
						file: 'catch-misuse.ts',
						code: 2322,
						message: "Type 'unknown' is not assignable to type 'string'.",
					},
					{
						file: 'lazy-ref-misuse.ts',
						code: 2322,
						message: "Type 'number' is not assignable to type 'string'.",
					},
				]);
				expect(
					typecheck({
						'control.ts': result.code,
						'consumer.ts': `import { App } from './control'; const props: Parameters<typeof App>[0] = { items: [{ id: 'a', label: 'A' }], visible: true, prefix: ':', report(value) { value.toUpperCase(); } };`,
					}),
				).toEqual([]);
			});

			it('preserves declaration comments and authored type-expression source locations', () => {
				parser.javascript = parserName === 'javascript';
				const annotation = '/** Public view props.\n * Keep  two spaces.\n */';
				const componentAnnotation = '/** Public component */';
				const source = `import { useState } from 'octane';
${annotation}
export interface ViewProps { initial: string }
type StateValue = string | null;
${componentAnnotation}
export function App(props: ViewProps) @{
	const [value] = useState<StateValue>(props.initial);
	<p>{value as string}</p>
}`;
				const result = compile(source, '/src/view.tsrx', { mode, hmr: false, output: 'ts' });
				const parsed = ts.createSourceFile('view.ts', result.code, ts.ScriptTarget.Latest, true);
				const declaration = parsed.statements.find(ts.isInterfaceDeclaration)!;
				expect(
					(ts.getLeadingCommentRanges(result.code, declaration.pos) ?? []).map(({ pos, end }) =>
						result.code.slice(pos, end),
					),
				).toEqual([annotation]);
				const component = parsed.statements.find(
					(node) =>
						(ts.isFunctionDeclaration(node) && node.name?.text === 'App') ||
						(ts.isVariableStatement(node) &&
							node.declarationList.declarations.some(
								(declaration) =>
									ts.isIdentifier(declaration.name) && declaration.name.text === 'App',
							)),
				)!;
				expect(
					(ts.getLeadingCommentRanges(result.code, component.pos) ?? []).map(({ pos, end }) =>
						result.code.slice(pos, end),
					),
				).toEqual([componentAnnotation]);
				expect(result.code.split(componentAnnotation)).toHaveLength(2);
				expect(result.map.sourcesContent).toEqual([source]);
				const position = (text: string, token: string, last = false) => {
					const offset = last ? text.lastIndexOf(token) : text.indexOf(token);
					expect(offset).toBeGreaterThanOrEqual(0);
					const before = text.slice(0, offset);
					return [before.split('\n').length - 1, offset - before.lastIndexOf('\n') - 1];
				};
				for (const [token, last] of [
					['ViewProps', false],
					['StateValue', true],
					['value as string', false],
				] as const) {
					const [line, column] = position(result.code, token, last);
					const [authoredLine, authoredColumn] = position(source, token, last);
					expect(decodeMappings(result.map.mappings)[line]).toContainEqual([
						column,
						0,
						authoredLine,
						authoredColumn,
					]);
				}
			});

			it('keeps default JavaScript output identical to explicitly requested JavaScript', () => {
				parser.javascript = parserName === 'javascript';
				const source = COMPONENTS.annotated;
				const options = { mode, hmr: false };
				expect(compile(source, '/src/App.tsrx', { ...options, output: 'js' })).toEqual(
					compile(source, '/src/App.tsrx', options),
				);
			});
		});
	}
}
