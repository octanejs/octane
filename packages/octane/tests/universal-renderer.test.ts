import { describe, expect, it, vi } from 'vitest';
import { builders as b, parseModule } from '@tsrx/core';
import { print as esrapPrint } from 'esrap';
import esrapTsx from 'esrap/languages/tsx';
import ts from 'typescript';
import { compile } from '../src/compiler/compile.js';
import { lowerUniversalRendererRegionAst } from '../src/compiler/compile-universal.js';
import { normalizeRendererConfig } from '../src/compiler/renderers.js';
import * as NativeUniversalRuntime from '../src/universal-native.js';
import * as UniversalRuntime from '../src/universal.js';
import { act } from '../src/index.js';
import {
	createObjectContainer,
	createObjectDriver,
	createPortal,
	createUniversalRoot,
	defineUniversalComponent,
	universalFor,
	universalKey,
	universalList,
	universalPlan,
	universalProps,
	universalTry,
	universalValue,
	use,
	useContext as useUniversalContext,
	useEffect as useUniversalEffect,
	useInsertionEffect as useUniversalInsertionEffect,
	useLayoutEffect as useUniversalLayoutEffect,
	useState as useUniversalState,
} from '../src/universal.js';
import { mount } from './_helpers.js';
import { UniversalBoundaryFixture, UniversalTheme } from './_fixtures/universal-boundary.tsrx';
import { CompiledUniversalScene } from './_fixtures/compiled-universal.object.tsrx';
import { UniversalPropScene } from './_fixtures/universal-jsx-prop.object.tsrx';
import { ModuleJsxScene } from './_fixtures/universal-module-jsx.object.tsrx';
import { inspectProfileOutput } from './_profile-output.js';

const renderer = {
	id: 'object',
	module: 'octane/universal',
	target: 'universal',
	text: 'host',
} as const;

const validationRenderer = {
	...renderer,
	validation: {
		textHosts: ['raw-text'],
		textParents: ['text'],
		forbiddenGlobals: ['document', 'window'],
		forbiddenImports: ['browser-only', 'react-dom'],
		hostProps: {
			'*': ['data-*', 'id'],
			text: ['value'],
			view: ['bind*'],
		},
	},
} as const;

function lowerUniversalRendererRegion(
	regionSource: string,
	filename: string,
	ownerRenderer: any,
	childRenderer: any,
	index: number,
	_kind: 'children' | 'expression' = 'children',
	options: Record<string, any> = {},
) {
	const wrapped = parseModule(`const __region = <>${regionSource}</>;`, filename);
	const regionExpression = wrapped.body[0]?.declarations?.[0]?.init;
	if (!regionExpression) throw new Error('test region did not parse');
	const authoredSource =
		typeof options.authoredSource === 'string' ? options.authoredSource : regionSource;
	const authoredAst = parseModule(authoredSource, filename);
	const componentStatements = (options.components ?? []).flatMap((component: any) => {
		if (component?.type) return [component];
		const start =
			component?.origins?.find?.((origin: number) => origin >= 0) ??
			authoredSource.indexOf(component.code);
		const authored = authoredAst.body.find(
			(statement: any) =>
				statement.start === start && statement.end === start + component.code.length,
		);
		return authored === undefined ? parseModule(component.code, filename).body : [authored];
	});
	const validationRanges = [
		{
			start: Math.max(0, authoredSource.indexOf(regionSource)),
			end: Math.max(0, authoredSource.indexOf(regionSource)) + regionSource.length,
		},
		...(options.components ?? []).map((component: any) => {
			const start =
				component?.origins?.find?.((origin: number) => origin >= 0) ??
				authoredSource.indexOf(component.code);
			return { start, end: start + component.code.length };
		}),
	].filter((range) => range.start >= 0);
	const lowered = lowerUniversalRendererRegionAst(
		regionExpression,
		filename,
		ownerRenderer,
		childRenderer,
		index,
		{
			...options,
			components: componentStatements,
			authoredAst,
			authoredSource,
			validationRanges,
		},
	);
	const prelude = esrapPrint(
		{
			type: 'Program',
			sourceType: 'module',
			body: [...lowered.statements],
		},
		esrapTsx(),
	).code;
	const expression = esrapPrint(b.stmt(lowered.expression), esrapTsx())
		.code.trim()
		.replace(/;$/, '');
	return { ...lowered, prelude, expression };
}

function lowerUniversalRendererAuthoredRanges(
	authoredSource: string,
	validationRanges: ReadonlyArray<{ start: unknown; end: unknown }>,
	validationExclusions: ReadonlyArray<{ start: unknown; end: unknown }> = [],
	authoredAst: any = parseModule(authoredSource, '/src/ValidationRanges.native.tsx'),
) {
	const wrapped = parseModule('const __region = <view />;', '/src/ValidationRanges.native.tsx');
	const regionExpression = wrapped.body[0]?.declarations?.[0]?.init;
	if (!regionExpression) throw new Error('test validation region did not parse');
	const lowered = lowerUniversalRendererRegionAst(
		regionExpression,
		'/src/ValidationRanges.native.tsx',
		'dom',
		validationRenderer,
		0,
		{
			authoredAst,
			authoredSource,
			hmr: false,
			validationExclusions,
			validationRanges,
		},
	);
	const code = esrapPrint(
		{
			type: 'Program',
			sourceType: 'module',
			body: [...lowered.statements, b.stmt(lowered.expression)],
		},
		esrapTsx(),
	).code;
	return { ...lowered, code };
}

const itemPlan = universalPlan('object', {
	kind: 'range',
	children: [
		{ kind: 'host', type: 'node', bindings: [['value', 0]] },
		{ kind: 'host', type: 'label', children: [{ kind: 'slot', slot: 1 }] },
	],
});

const scenePlan = universalPlan('object', {
	kind: 'host',
	type: 'scene',
	children: [{ kind: 'slot', slot: 0 }],
});

interface Item {
	id: string;
	value: number;
	label: string;
}

const Scene = defineUniversalComponent('object', (props: { items: Item[] }) =>
	universalValue(scenePlan, [
		universalList(props.items, (item) =>
			universalKey(item.id, universalValue(itemPlan, [item.value, item.label])),
		),
	]),
);

function objectRoot(compilerLeafProps = false) {
	const container = createObjectContainer();
	const driver = createObjectDriver();
	const root = createUniversalRoot(
		container,
		compilerLeafProps
			? {
					...driver,
					capabilities: { ...driver.capabilities, compilerLeafProps: true },
				}
			: driver,
	);
	return { container, root };
}

type HmrModule = Record<string, any>;
type HmrDispose = (data: Record<string, unknown>) => void;
type HmrAccept = (module: HmrModule | undefined) => void;

interface HmrContext {
	data: Record<string, unknown> | undefined;
	dispose(callback: HmrDispose): void;
	prune?(callback: HmrDispose): void;
	accept(callback?: HmrAccept): void;
	invalidate(): void;
}

function evaluateUniversalHmrModule(
	code: string,
	hot: HmrContext,
	modules: Record<string, unknown> = { 'octane/universal': UniversalRuntime },
): HmrModule {
	// Preserve ESM semantics: default-expression snapshots must remain
	// distinguishable from live export aliases after a hot handoff.
	const executable = ts.transpileModule(
		code.replaceAll('import.meta.webpackHot', '__hot').replaceAll('import.meta.hot', '__hot'),
		{ compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext } },
	).outputText;
	const exports: HmrModule = {};
	new Function('require', 'exports', '__hot', executable)(
		(request: string) => {
			if (request in modules) return modules[request];
			throw new Error(`Unexpected compiled module import: ${request}`);
		},
		exports,
		hot,
	);
	return exports;
}

function walkCompiledAst(root: unknown, visit: (node: any) => void): void {
	const seen = new WeakSet<object>();
	const walk = (node: any): void => {
		if (node === null || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) walk(child);
			return;
		}
		if (seen.has(node)) return;
		seen.add(node);
		visit(node);
		for (const [key, child] of Object.entries(node)) {
			if (key === 'loc' || key === 'metadata' || key === 'parent') continue;
			walk(child);
		}
	};
	walk(root);
}

function callsByImportedName(code: string, request: string): Map<string, any[]> {
	const ast = parseModule(code, '/dist/compiled.js');
	const imports = new Map<string, string>();
	for (const statement of ast.body as any[]) {
		if (statement.type !== 'ImportDeclaration' || statement.source?.value !== request) continue;
		for (const specifier of statement.specifiers ?? []) {
			if (specifier.type !== 'ImportSpecifier') continue;
			imports.set(specifier.local.name, specifier.imported.name ?? specifier.imported.value);
		}
	}
	const calls = new Map<string, any[]>();
	walkCompiledAst(ast, (node) => {
		if (node.type !== 'CallExpression' || node.callee?.type !== 'Identifier') return;
		const imported = imports.get(node.callee.name);
		if (imported === undefined) return;
		const entries = calls.get(imported);
		if (entries === undefined) calls.set(imported, [node]);
		else entries.push(node);
	});
	return calls;
}

function importedLocalName(
	code: string,
	request: string,
	importedName: string,
): string | undefined {
	const ast = parseModule(code, '/dist/compiled.js');
	for (const statement of ast.body as any[]) {
		if (statement.type !== 'ImportDeclaration' || statement.source?.value !== request) continue;
		for (const specifier of statement.specifiers ?? []) {
			if (specifier.type !== 'ImportSpecifier') continue;
			if ((specifier.imported.name ?? specifier.imported.value) === importedName) {
				return specifier.local.name;
			}
		}
	}
	return undefined;
}

function universalPropPrograms(code: string): any[] {
	return (callsByImportedName(code, 'octane/universal').get('universalProps') ?? [])
		.map((call) => call.arguments[0])
		.filter((argument) => argument?.type === 'ArrayExpression');
}

function hasUniversalPropEntry(
	code: string,
	operation: string,
	name: string,
	value: string,
): boolean {
	return universalPropPrograms(code).some((program) =>
		program.elements.some((entry: any) => {
			const elements = entry?.elements;
			if (operation === 'spread') {
				return (
					elements?.[0]?.value === operation &&
					elements?.[1]?.type === 'Identifier' &&
					elements[1].name === value
				);
			}
			const actual = elements?.[2];
			return (
				elements?.[0]?.value === operation &&
				elements?.[1]?.value === name &&
				(actual?.value === value || (actual?.type === 'Identifier' && actual.name === value))
			);
		}),
	);
}

function comparableCompiledAst(node: any): unknown {
	if (Array.isArray(node)) return node.map(comparableCompiledAst);
	if (node === null || typeof node !== 'object') return node;
	return Object.fromEntries(
		Object.entries(node)
			.filter(([key]) => !['start', 'end', 'loc', 'metadata', 'parent'].includes(key))
			.map(([key, value]) => [key, comparableCompiledAst(value)]),
	);
}

describe('universal scoped styles', () => {
	it.each(['vite', 'webpack'] as const)(
		'cleans sibling renderer regions with %s disposal',
		(hmr) => {
			const owned = new Map<string, readonly UniversalRuntime.UniversalStyleSheet[]>();
			const registerUniversalStyles = UniversalRuntime.createUniversalStyleRegistry(
				(id, sheets) => {
					if (sheets.length) owned.set(id, sheets);
					else owned.delete(id);
				},
			);
			const lowered = [0, 1].map((index) => {
				const child = `function Child${index}() @{ const theme = <style>.row { color: red }</style>; <view class={theme.row} /> }`;
				return lowerUniversalRendererRegion(
					`<Child${index} />`,
					'/src/Regions.tsrx',
					'dom',
					{ ...renderer, capabilities: ['scoped-styles'] },
					index,
					'children',
					{ hmr, authoredSource: child, components: [{ code: child }] },
				);
			});
			let disposals: HmrDispose[] = [];
			let prune: HmrDispose = () => {};
			const data = {};
			const hot: HmrContext = {
				data,
				dispose(fn) {
					if (hmr === 'vite') disposals = [fn];
					else disposals.push(fn);
				},
				prune(fn) {
					prune = fn;
				},
				accept() {},
				invalidate() {},
			};
			evaluateUniversalHmrModule(lowered.map((region) => region.prelude).join('\n'), hot, {
				'octane/universal': { ...UniversalRuntime, registerUniversalStyles },
			});
			expect(owned.size).toBe(2);
			expect([...owned.values()].flat().every((sheet) => sheet.css.includes('red'))).toBe(true);
			if (hmr === 'vite') {
				prune(data);
				expect(owned.size).toBe(0);
			}
			for (const dispose of disposals) dispose(data);
			expect(owned.size).toBe(0);
		},
	);

	it.each(['vite', 'webpack'] as const)('cleans CSS after failed %s evaluation', (hmr) => {
		const owned = new Map<string, readonly UniversalRuntime.UniversalStyleSheet[]>();
		let failHost = true;
		const registerUniversalStyles = UniversalRuntime.createUniversalStyleRegistry((id, sheets) => {
			if (failHost) throw new Error('host registration failed');
			if (sheets.length) owned.set(id, sheets);
			else owned.delete(id);
		});
		let disposals: HmrDispose[] = [];
		const data = {};
		const hot: HmrContext = {
			data,
			dispose(fn) {
				disposals.push(fn);
			},
			accept() {},
			invalidate() {},
		};
		const code = compile(
			`export const theme = <style>view { color: red }</style>;
			throw new Error('authored evaluation failed');`,
			'/src/Failed.object.tsrx',
			{
				renderer: { ...renderer, capabilities: ['scoped-styles'] },
				hmr,
			},
		).code;
		const evaluate = () =>
			evaluateUniversalHmrModule(code, hot, {
				'octane/universal': { ...UniversalRuntime, registerUniversalStyles },
			});
		expect(evaluate).toThrow('host registration failed');
		for (const dispose of disposals) dispose(data);
		expect(owned.size).toBe(0);
		disposals = [];
		failHost = false;
		expect(evaluate).toThrow('authored evaluation failed');
		expect(owned.size).toBe(1);
		for (const dispose of disposals) dispose(data);
		expect(owned.size).toBe(0);
	});

	it('applies imported themes with CSS owned by their declaring module', () => {
		const owned = new Map<string, readonly UniversalRuntime.UniversalStyleSheet[]>();
		const registerUniversalStyles = UniversalRuntime.createUniversalStyleRegistry((id, sheets) => {
			owned.set(id, sheets);
		});
		const modules: Record<string, unknown> = {
			'octane/universal': { ...UniversalRuntime, registerUniversalStyles },
		};
		const hot = { data: {}, dispose() {}, accept() {}, invalidate() {} };
		const options = { renderer: { ...renderer, capabilities: ['scoped-styles'] }, hmr: false };
		const theme = evaluateUniversalHmrModule(
			compile(
				'export const theme = <style>.row { color: purple }</style>;',
				'/src/theme.object.tsrx',
				options,
			).code,
			hot,
			modules,
		);
		modules['./theme.object.tsrx'] = theme;
		const module = evaluateUniversalHmrModule(
			compile(
				`import { theme } from './theme.object.tsrx';
			export function Scene() @{ <><style apply={theme}/><view class="row" /></> }`,
				'/src/Imported.object.tsrx',
				options,
			).code,
			hot,
			modules,
		);
		const container = createObjectContainer('object');
		const root = createUniversalRoot(container, createObjectDriver('object'));
		root.render(module.Scene, {});
		expect(container.children[0].props.class).toContain(theme.theme.$class);
		expect([...owned.keys()]).toEqual(['/src/theme.object.tsrx']);
		root.unmount();
	});
	it('preserves theme maps, apply chains, nested scope boundaries, and lexical CSS order', () => {
		let sheets: readonly UniversalRuntime.UniversalStyleSheet[] = [];
		const registerUniversalStyles = UniversalRuntime.createUniversalStyleRegistry((_id, next) => {
			sheets = next;
		});
		const source = `
			export const theme = <style>.unused { color: purple }</style>;
			export const bundle = <style apply={theme} />;
			export function Scene() @{
				<view id="container"><style apply={bundle}>view { color: red }</style>
					<view id="sibling" class={theme.unused} />
					<view id="nested"><style>view { color: green }</style><view id="leaf" /></view>
				</view>
			}`;
		const module = evaluateUniversalHmrModule(
			compile(source, '/src/Themes.object.tsrx', {
				renderer: { ...renderer, capabilities: ['scoped-styles'] },
				hmr: false,
			}).code,
			{ data: {}, dispose() {}, accept() {}, invalidate() {} },
			{
				'octane/universal': { ...UniversalRuntime, registerUniversalStyles },
			},
		);
		expect(sheets.map((sheet) => sheet.css)).toEqual([
			expect.stringContaining('purple'),
			expect.stringContaining('red'),
			expect.stringContaining('green'),
		]);
		expect(module.bundle.$class).toBe(module.theme.$class);
		const container = createObjectContainer('object');
		const root = createUniversalRoot(container, createObjectDriver('object'));
		root.render(module.Scene, {});
		const outer = container.children[0];
		expect(outer.props.class).toBeUndefined();
		expect(outer.children[0].props.class).toContain(module.theme.$class);
		expect(outer.children[0].props.class).toContain(module.theme.unused);
		expect(outer.children[0].props.class).toContain(sheets[1].id);
		expect(outer.children[1].props.class).not.toContain(sheets[2].id);
		expect(outer.children[1].children[0].props.class).toContain(`${sheets[1].id} ${sheets[2].id}`);
		root.unmount();
	});
	it.each([false, 'vite', 'webpack'] as const)(
		'registers module CSS and cleans up HMR (%s)',
		(hmr) => {
			const owned = new Map<string, readonly { id: string; css: string }[]>();
			const registerUniversalStyles = UniversalRuntime.createUniversalStyleRegistry(
				(id, sheets) => {
					if (sheets.length) owned.set(id, sheets);
					else owned.delete(id);
				},
			);
			let disposals: ((data: Record<string, unknown>) => void)[] = [];
			const data = {};
			const hot = {
				data,
				dispose(fn: (data: Record<string, unknown>) => void) {
					if (hmr === 'webpack') disposals.push(fn);
					else disposals = [fn];
				},
				accept() {},
				invalidate() {},
			};
			const evaluate = (style: string | null, prefix = '', additionalBlock = '') =>
				evaluateUniversalHmrModule(
					compile(
						`${prefix}
			export function Scene({ active }) @{
				<>${style === null ? '' : `<style>${style}</style>`}${additionalBlock}<view className={['row', active && 'active']} /></>
			}`,
						'/src/Scoped.object.tsrx',
						{
							renderer: { ...renderer, capabilities: ['scoped-styles', 'class-name-alias'] },
							hmr,
						},
					).code,
					hot,
					{ 'octane/universal': { ...UniversalRuntime, registerUniversalStyles } },
				);
			const module = evaluate(
				'.row { color: red } absent { color: blue }',
				'',
				'<style>.active { opacity: 0.5 }</style>',
			);
			expect([...owned.values()][0][0].css).toContain('opacity');
			const sheets = [...owned.values()][0];
			expect(sheets).toHaveLength(1);
			expect(sheets[0].css).toContain('red');
			expect(sheets[0].css).toContain('(unused)');
			const container = createObjectContainer('object');
			const root = createUniversalRoot(container, createObjectDriver('object'));
			root.render(module.Scene, { active: true });
			expect(container.children[0].props.class).toContain(sheets[0].id);
			expect(container.children[0].props.class).toContain('row active');
			root.render(module.Scene, { active: false });
			expect([...owned.values()][0]).toBe(sheets);
			const secondRoot = createUniversalRoot(
				createObjectContainer('object'),
				createObjectDriver('object'),
			);
			secondRoot.render(module.Scene, { active: true });
			expect([...owned.values()][0]).toBe(sheets);
			secondRoot.unmount();
			root.unmount();
			expect(owned.size).toBe(1);
			if (hmr) {
				for (const dispose of disposals) dispose(data);
				expect(owned.size).toBe(0);
				disposals = [];
				evaluate('.row { color: green }', '// move scope\n');
				expect([...owned.values()][0][0].id).not.toBe(sheets[0].id);
				expect([...owned.values()][0][0].css).toContain('green');
				expect([...owned.values()][0][0].css).not.toContain('opacity');
				for (const dispose of disposals) dispose(data);
				disposals = [];
				evaluate(null);
				expect(owned.size).toBe(0);
			}
		},
	);
});

describe('universal compiler target', () => {
	it('leaves the DOM compiler byte-identical when renderer selection stays DOM', () => {
		const source =
			'export function Card({title}) @{ <article><h1>{title as string}</h1></article> }';
		const legacy = compile(source, '/src/Card.tsrx', { hmr: false });
		const explicitDom = compile(source, '/src/Card.tsrx', {
			hmr: false,
			renderer: { id: 'dom', module: 'octane', target: 'dom' },
		});

		expect(explicitDom).toEqual(legacy);
	});

	it('leaves universal output byte-identical when renderer validation is absent', () => {
		const source = 'export function Scene() @{ <view id="root" /> }';
		const baseline = compile(source, '/src/Scene.object.tsrx', { hmr: false, renderer });
		const optionalValidation = compile(source, '/src/Scene.object.tsrx', {
			hmr: false,
			renderer: { ...renderer, validation: undefined },
		});

		expect(optionalValidation).toEqual(baseline);
	});

	it('lowers static class arrays and literal children out of the slot array', () => {
		// `['row', on && 'danger']` composes clsx-style to a string, so when every
		// element is statically string-or-falsy the compiler emits the composed
		// string expression: the slot value becomes a primitive (stable across
		// renders on transported roots) instead of a fresh array per render.
		// All-literal arrays and string-literal children leave the slot array
		// entirely and ride the frozen plan.
		const source =
			"export function Row({ selected }) @{ <view class={['row', selected && 'danger']}><text class={['col', 'label']}>{'x'}</text></view> }";
		const compiled = compile(source, '/src/Row.object.tsrx', { hmr: false, renderer });
		const values = callsByImportedName(compiled.code, 'octane/universal').get('universalValue');
		expect(values).toHaveLength(1);
		const elements = values![0].arguments[1].elements;
		expect(elements).toHaveLength(1);
		expect(elements[0].type).toBe('BinaryExpression');
		expect(compiled.code).toContain('"kind": "text", "value": "x"');
		expect(compiled.code).toContain('"class": "col label"');

		// Values outside the static string-or-falsy shape keep the authored
		// array and the runtime's general composition.
		const dynamic = compile(
			"export function Row({ extra }) @{ <view class={['row', extra]} /> }",
			'/src/Row.object.tsrx',
			{ hmr: false, renderer },
		);
		const dynamicValues = callsByImportedName(dynamic.code, 'octane/universal').get(
			'universalValue',
		);
		expect(dynamicValues![0].arguments[1].elements[0].type).toBe('ArrayExpression');
	});

	it('carries frozen runtime/thread metadata without changing emitted code by default', () => {
		const source = 'export function Scene() @{ <view id="root" /> }';
		const baseline = compile(source, '/src/Scene.object.tsrx', { hmr: false, renderer });
		const background = compile(source, '/src/Scene.object.tsrx', {
			hmr: false,
			renderer,
			universalRuntime: { runtime: 'object', thread: 'background' },
		});
		const mainThread = compile(source, '/src/Scene.object.tsrx', {
			hmr: false,
			renderer,
			universalRuntime: { runtime: 'object', thread: 'main-thread' },
		});

		expect(background.code).toBe(baseline.code);
		expect(mainThread.code).toBe(baseline.code);
		expect(background.universalRuntime).toEqual({
			runtime: 'object',
			thread: 'background',
		});
		expect(mainThread.universalRuntime).toEqual({
			runtime: 'object',
			thread: 'main-thread',
		});
		expect(Object.isFrozen(background.universalRuntime)).toBe(true);
		expect(() =>
			compile(source, '/src/Scene.object.tsrx', {
				hmr: false,
				renderer,
				universalRuntime: { runtime: 'lynx', thread: 'background' },
			}),
		).toThrow(/universalRuntime\.runtime "lynx" does not match renderer "object"/);
		expect(() =>
			compile(source, '/src/Scene.object.tsrx', {
				mode: 'server',
				renderer,
				universalRuntime: { runtime: 'object', thread: 'background' },
			}),
		).toThrow(/universalRuntime is available only in client mode/);
	});

	it('lowers thread directives with deterministic identities, captures, and per-layer import DCE', () => {
		const source = `
import { mainDependency } from './main-only.js';
import { backgroundDependency } from './background-only.js';

export function Scene({ prefix }) @{
  const suffix = '!';
  const onTap = (value) => {
    'main thread';
    return mainDependency(prefix, value, suffix);
  };
  const onBackground = function (value) {
    'background only';
    return backgroundDependency(value, prefix);
  };
  <view main-thread:bindtap={onTap} bindtap={onBackground} />
}`;
		const threadRenderer = {
			...renderer,
			capabilities: ['thread-functions'],
		} as const;
		const mainThread = compile(source, '/src/ThreadFunctions.object.tsrx', {
			hmr: false,
			renderer: threadRenderer,
			universalRuntime: { runtime: 'object', thread: 'main-thread' },
		});
		const background = compile(source, '/src/ThreadFunctions.object.tsrx', {
			hmr: false,
			renderer: threadRenderer,
			universalRuntime: { runtime: 'object', thread: 'background' },
		});

		expect(mainThread.code).toContain("from './main-only.js'");
		expect(mainThread.code).not.toContain("from './background-only.js'");
		expect(background.code).not.toContain("from './main-only.js'");
		expect(background.code).toContain("from './background-only.js'");
		const mainCalls = callsByImportedName(mainThread.code, 'octane/universal');
		const backgroundCalls = callsByImportedName(background.code, 'octane/universal');
		const mainRegistrations = mainCalls.get('registerThreadFunction') ?? [];
		const backgroundRegistrations = backgroundCalls.get('registerThreadFunction') ?? [];
		expect(mainRegistrations).toHaveLength(1);
		expect(backgroundRegistrations).toHaveLength(1);
		expect(mainRegistrations[0].arguments[0].value).toBe('main-thread');
		expect(backgroundRegistrations[0].arguments[0].value).toBe('background');

		const mainBindings = mainCalls.get('bindThreadFunction') ?? [];
		const backgroundBindings = backgroundCalls.get('bindThreadFunction') ?? [];
		expect(mainBindings).toHaveLength(2);
		expect(backgroundBindings).toHaveLength(2);
		expect(mainBindings.map((call) => call.arguments[1].value)).toEqual(
			backgroundBindings.map((call) => call.arguments[1].value),
		);
		expect(mainBindings[0].arguments[2].body.elements.map((node: any) => node.name)).toEqual([
			'prefix',
			'suffix',
		]);
		expect(mainBindings[1].arguments[2].body.elements.map((node: any) => node.name)).toEqual([
			'prefix',
		]);
		const plan = mainCalls.get('universalPlan')?.[0]?.arguments[1];
		expect(plan.properties).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					key: expect.objectContaining({ value: 'bindings' }),
					value: expect.objectContaining({
						elements: expect.arrayContaining([
							expect.objectContaining({
								elements: [
									expect.objectContaining({ value: 'main-thread:bindtap' }),
									expect.anything(),
								],
							}),
						]),
					}),
				}),
			]),
		);
	});

	it('preserves thread function declarations through attach/invoke wrappers', () => {
		const source = `
export function onTap(value) {
  'main thread';
  return value + 1;
}`;
		const result = compile(source, '/src/DeclaredThreadFunction.object.ts', {
			hmr: false,
			renderer: { ...renderer, capabilities: ['thread-functions'] },
			universalRuntime: { runtime: 'object', thread: 'main-thread' },
		});
		const calls = callsByImportedName(result.code, 'octane/universal');
		const registration = calls.get('registerThreadFunction')?.[0];
		const attachment = calls.get('attachThreadFunction')?.[0];
		const invocation = calls.get('invokeThreadFunction')?.[0];

		expect(registration).toBeDefined();
		expect(attachment).toBeDefined();
		expect(invocation).toBeDefined();
		expect(attachment.arguments[2].value).toBe(registration.arguments[1].value);
		expect(result.code).toContain('export function onTap');
		expect(result.code).not.toContain("'main thread'");
	});

	it('supports thread declarations inside TSRX shorthand component blocks', () => {
		const source = `export function Scene() @{
  function onTap() {
    'main thread';
    return 1;
  }
  <view main-thread:bindtap={onTap} />
}`;
		expect(() =>
			compile(source, '/src/ShorthandThreadFunction.object.tsrx', {
				hmr: false,
				renderer: { ...renderer, capabilities: ['thread-functions'] },
				universalRuntime: { runtime: 'object', thread: 'main-thread' },
			}),
		).not.toThrow();
	});

	it('attaches thread declarations before nested component setup transformations', () => {
		const source = `export function Scene() @{
  function Helper() @{ <view /> }
  function onTap() {
    'main thread';
    return 1;
  }
  <view main-thread:bindtap={onTap}><Helper /></view>
}`;
		const result = compile(source, '/src/NestedComponentThreadFunction.object.tsrx', {
			hmr: false,
			renderer: { ...renderer, capabilities: ['thread-functions'] },
			universalRuntime: { runtime: 'object', thread: 'main-thread' },
		});
		const calls = callsByImportedName(result.code, 'octane/universal');
		const attachLocal = importedLocalName(result.code, 'octane/universal', 'attachThreadFunction');

		expect(calls.get('attachThreadFunction')).toHaveLength(2);
		expect(attachLocal).toBeDefined();
		expect(result.code.indexOf(`${attachLocal}(onTap`)).toBeLessThan(
			result.code.indexOf('const Helper'),
		);
	});

	it('routes thread-function helpers through a renderer-owned cold module', () => {
		const result = compile(
			`export const onTap = () => { 'main thread'; return 1; };`,
			'/src/ColdThreadFunction.object.ts',
			{
				hmr: false,
				renderer: {
					...renderer,
					capabilities: ['thread-functions'],
					threadFunctionsModule: 'octane/universal/thread-functions',
				},
				universalRuntime: { runtime: 'object', thread: 'main-thread' },
			},
		);

		expect(
			callsByImportedName(result.code, 'octane/universal/thread-functions').get(
				'registerThreadFunction',
			),
		).toHaveLength(1);
		expect(result.code).not.toMatch(
			/import\s*\{[^}]*registerThreadFunction[^}]*\}\s*from\s*["']octane\/universal["']/,
		);
	});

	it('registers active thread implementations before authored calls and defers captures', () => {
		const source = `
export const immediate = () => {
  'main thread';
  return 3;
};
export const immediateValue = immediate();
export const hoistedValue = hoisted();
export function hoisted() {
  'main thread';
  return 4;
}
export function declared() {
  'main thread';
  return 5;
}
export const declaredValue = declared();
export let forwardValue = 0;
{
  const readLater = () => {
    'main thread';
    return later;
  };
  const later = 7;
  forwardValue = readLater();
}
export function setupCapturedDeclaration() {
  const call = () => {
    'main thread';
    return later();
  };
  const value = call();
  function later() {
    'main thread';
    return 9;
  }
  return value;
}
export const capturedDeclarationValue = setupCapturedDeclaration();`;
		const result = compile(source, '/src/ExecutableThreadFunctions.object.ts', {
			hmr: false,
			renderer: { ...renderer, capabilities: ['thread-functions'] },
			universalRuntime: { runtime: 'object', thread: 'main-thread' },
		});
		const executable = result.code
			.replace(
				/import\s*\{([^}]*)\}\s*from\s*["']octane\/universal["'];/,
				(_statement, specifiers: string) =>
					`const { ${specifiers.replace(/\s+as\s+/g, ': ')} } = runtime;`,
			)
			.replace(/\bexport\s+(const|let|var|function|class)\s+/g, '$1 ');
		const definitions = new Map<string, (...args: any[]) => unknown>();
		const runtime = {
			registerThreadFunction(
				_kind: string,
				id: string,
				implementation: (...args: any[]) => unknown,
			) {
				definitions.set(id, implementation);
			},
			bindThreadFunction(_kind: string, id: string, readCaptures: () => readonly unknown[]) {
				return function (this: unknown, ...args: unknown[]) {
					const implementation = definitions.get(id);
					if (implementation === undefined) throw new Error(`missing registration ${id}`);
					return implementation(readCaptures(), this, args);
				};
			},
			attachThreadFunction(
				fn: (...args: unknown[]) => unknown,
				_kind: string,
				id: string,
				readCaptures: () => readonly unknown[],
			) {
				Object.assign(fn, { __thread: { id, readCaptures } });
			},
			invokeThreadFunction(
				fn: ((...args: unknown[]) => unknown) & {
					__thread?: { id: string; readCaptures: () => readonly unknown[] };
				},
				receiver: unknown,
				args: readonly unknown[],
			) {
				const thread = fn.__thread!;
				const implementation = definitions.get(thread.id);
				if (implementation === undefined) throw new Error(`missing registration ${thread.id}`);
				return implementation(thread.readCaptures(), receiver, args);
			},
		};
		const values = new Function(
			'runtime',
			`${executable}\nreturn { immediateValue, hoistedValue, declaredValue, forwardValue, capturedDeclarationValue };`,
		)(runtime);

		expect(values).toEqual({
			immediateValue: 3,
			hoistedValue: 4,
			declaredValue: 5,
			forwardValue: 7,
			capturedDeclarationValue: 9,
		});
	});

	it('keeps thread site identities stable across body-only edits', () => {
		const compileSite = (body: string) =>
			compile(
				`export const value = () => { 'main thread'; return ${body}; };`,
				'/src/ReloadableThreadFunction.object.ts',
				{
					hmr: false,
					renderer: { ...renderer, capabilities: ['thread-functions'] },
					universalRuntime: { runtime: 'object', thread: 'main-thread' },
				},
			);
		const first = callsByImportedName(compileSite('1').code, 'octane/universal');
		const second = callsByImportedName(compileSite('200').code, 'octane/universal');

		expect(first.get('registerThreadFunction')?.[0].arguments[1].value).toBe(
			second.get('registerThreadFunction')?.[0].arguments[1].value,
		);
	});

	it.each([
		['Vite', true, 'import.meta.hot.dispose'],
		['webpack', 'webpack', '__octaneWebpackHot.dispose'],
	] as const)(
		'unregisters every active-layer thread site on %s disposal without requiring a component',
		(_label, hmr, disposeCall) => {
			const source = `
export const first = () => { 'main thread'; return 1; };
export const second = () => { 'main thread'; return 2; };
export const background = () => { 'background only'; return 3; };`;
			const result = compile(source, '/src/ThreadOnly.object.ts', {
				hmr,
				renderer: { ...renderer, capabilities: ['thread-functions'] },
				universalRuntime: { runtime: 'object', thread: 'main-thread' },
			});
			const calls = callsByImportedName(result.code, 'octane/universal');
			const registrations = calls.get('registerThreadFunction') ?? [];
			const unregistrations = calls.get('unregisterThreadFunction') ?? [];

			expect(registrations).toHaveLength(2);
			expect(unregistrations).toHaveLength(2);
			expect(unregistrations.map((call) => call.arguments[0].value)).toEqual([
				'main-thread',
				'main-thread',
			]);
			expect(unregistrations.map((call) => call.arguments[1].value)).toEqual(
				registrations.map((call) => call.arguments[1].value),
			);
			expect(result.code).toContain(disposeCall);
			expect(result.code.indexOf(disposeCall)).toBeLessThan(registrations[0].start);
			expect(result.code).not.toContain('hot.accept');
		},
	);

	it('keeps thread cleanup machinery out of non-HMR output', () => {
		const result = compile(
			`export const active = () => { 'main thread'; return 1; };`,
			'/src/ProductionThread.object.ts',
			{
				hmr: false,
				renderer: { ...renderer, capabilities: ['thread-functions'] },
				universalRuntime: { runtime: 'object', thread: 'main-thread' },
			},
		);

		expect(result.code).not.toContain('unregisterThreadFunction');
		expect(result.code).not.toContain('import.meta.hot');
		expect(result.code).not.toContain('import.meta.webpackHot');
	});

	it('supports hoisted declaration references and export specifiers', () => {
		const source = `
export { onTap };
export const invokeLater = () => onTap(1);
function onTap(value) {
  'main thread';
  return value + 1;
}`;
		expect(() =>
			compile(source, '/src/HoistedThreadFunction.object.ts', {
				hmr: false,
				renderer: { ...renderer, capabilities: ['thread-functions'] },
				universalRuntime: { runtime: 'object', thread: 'main-thread' },
			}),
		).not.toThrow();
	});

	it('lowers thread captures in renderer-owned regions for both runtime layers', () => {
		const threadRenderer = {
			...renderer,
			capabilities: ['thread-functions'],
		} as const;
		const region = `<view main-thread:bindtap={(value) => {
  'main thread';
  return outside + value;
}} />`;
		const mainThread = lowerUniversalRendererRegion(
			region,
			'/src/ThreadRegion.object.tsrx',
			threadRenderer,
			threadRenderer,
			0,
			'children',
			{
				hmr: false,
				universalRuntime: { runtime: 'object', thread: 'main-thread' },
			},
		);
		const background = lowerUniversalRendererRegion(
			region,
			'/src/ThreadRegion.object.tsrx',
			threadRenderer,
			threadRenderer,
			0,
			'children',
			{
				hmr: false,
				universalRuntime: { runtime: 'object', thread: 'background' },
			},
		);
		const mainCalls = callsByImportedName(mainThread.prelude, 'octane/universal');
		const backgroundCalls = callsByImportedName(background.prelude, 'octane/universal');
		const mainBinding = mainCalls.get('bindThreadFunction')?.[0];
		const backgroundBinding = backgroundCalls.get('bindThreadFunction')?.[0];

		expect(mainBinding.arguments[1].value).toBe(backgroundBinding.arguments[1].value);
		expect(mainBinding.arguments[2].body.elements.map((node: any) => node.name)).toEqual([
			'outside',
		]);
		expect(mainCalls.get('registerThreadFunction')).toHaveLength(1);
		expect(backgroundCalls.get('registerThreadFunction')).toBeUndefined();
		expect(mainThread.expression).toContain('captures: [outside]');
	});

	it('keeps realm globals out of renderer-region and thread capture payloads', () => {
		const threadRenderer = {
			...renderer,
			capabilities: ['thread-functions'],
		} as const;
		const region = `<view main-thread:bindtap={() => {
  'main thread';
  return Math.max(1, 2) + Number.NaN;
}} />`;
		const lowered = lowerUniversalRendererRegion(
			region,
			'/src/GlobalThreadRegion.object.tsrx',
			threadRenderer,
			threadRenderer,
			0,
			'children',
			{
				hmr: false,
				universalRuntime: { runtime: 'object', thread: 'main-thread' },
			},
		);
		const calls = callsByImportedName(lowered.prelude, 'octane/universal');
		const binding = calls.get('bindThreadFunction')?.[0];

		expect(binding.arguments[2].body.elements).toEqual([]);
		expect(lowered.expression).not.toMatch(/captures:\s*\[(?:Math|Number)/);
	});

	it('keeps inline thread bindings local while retaining true outer captures', () => {
		const threadRenderer = {
			...renderer,
			capabilities: ['thread-functions'],
		} as const;
		const region = `<view main-thread:bindtap={() => {
  'main thread';
  const base = 1;
  let total = base;
  {
    const blockValue = 2;
    total += blockValue;
  }
  try {
    throw 3;
  } catch (caught) {
    total += caught;
  }
  for (let index = 0; index < 2; index++) total += index;
  function readTotal() {
    return total;
  }
  class Box {
    value = base;
  }
  return readTotal() + new Box().value + outside;
}} />`;
		const authoredSource = `function Owner() { const outside = 4; return ${region}; }`;
		const regionStart = authoredSource.indexOf(region);
		const regionOrigins = Int32Array.from(
			{ length: region.length },
			(_value, index) => regionStart + index,
		);
		const lowered = lowerUniversalRendererRegion(
			region,
			'/src/LocalThreadBindings.object.tsrx',
			'dom',
			threadRenderer,
			0,
			'children',
			{
				authoredSource,
				hmr: false,
				regionOrigins,
				universalRuntime: { runtime: 'object', thread: 'main-thread' },
			},
		);
		const executable = lowered.prelude
			.replace(
				/import\s*\{([^}]*)\}\s*from\s*["']octane\/universal["'];/,
				(_statement, specifiers: string) =>
					`const { ${specifiers.replace(/\s+as\s+/g, ': ')} } = runtime;`,
			)
			.replace(/\bexport\s+(const|let|var|function|class)\s+/g, '$1 ');
		const definitions = new Map<string, (...args: any[]) => unknown>();
		const runtime = {
			...UniversalRuntime,
			registerThreadFunction(
				_kind: string,
				id: string,
				implementation: (...args: any[]) => unknown,
			) {
				definitions.set(id, implementation);
			},
			bindThreadFunction(_kind: string, id: string, readCaptures: () => readonly unknown[]) {
				return function (this: unknown, ...args: unknown[]) {
					const implementation = definitions.get(id);
					if (implementation === undefined) throw new Error(`missing registration ${id}`);
					return implementation(readCaptures(), this, args);
				};
			},
		};
		const regionValue = new Function(
			'runtime',
			'outside',
			`${executable}\nreturn (${lowered.expression});`,
		)(runtime, 4) as any;

		expect(UniversalRuntime.isRendererRegion(regionValue)).toBe(true);
		expect(regionValue.props).toEqual({ captures: [4] });
		const rendered = regionValue.component(regionValue.props);
		expect(rendered.values[0]()).toBe(12);
	});

	it('keeps thread syntax inert when the renderer does not advertise the capability', () => {
		const source = `export const onTap = (value) => {
  'main thread';
  return value + 1;
};`;
		const baseline = compile(source, '/src/InertThreadFunction.object.ts', {
			hmr: false,
			renderer,
		});
		const mainThread = compile(source, '/src/InertThreadFunction.object.ts', {
			hmr: false,
			renderer,
			universalRuntime: { runtime: 'object', thread: 'main-thread' },
		});

		expect(mainThread.code).toBe(baseline.code);
		expect(importedLocalName(mainThread.code, 'octane/universal', 'bindThreadFunction')).toBe(
			undefined,
		);
	});

	it('validates thread directives and reports the authored source location', () => {
		const threadRenderer = { ...renderer, capabilities: ['thread-functions'] } as const;
		const compileThreadSource = (source: string) =>
			compile(source, '/src/InvalidThreadFunction.object.ts', {
				hmr: false,
				renderer: threadRenderer,
				universalRuntime: { runtime: 'object', thread: 'main-thread' },
			});

		expect(() =>
			compile(`export const value = () => { 'use strict'; 'main thread'; };`, '/src/Late.ts', {
				hmr: false,
				renderer: threadRenderer,
				universalRuntime: { runtime: 'object', thread: 'main-thread' },
			}),
		).toThrow(/"main thread" must be the first statement.*Late\.ts:1:43/);
		expect(() =>
			compileThreadSource(`export const value = async () => { 'main thread'; };`),
		).toThrow(/main-thread functions cannot be async.*InvalidThreadFunction\.object\.ts:1:35/);
		const asyncBackground = compile(
			`export const value = async () => { 'background only'; return await Promise.resolve(1); };`,
			'/src/AsyncBackgroundThreadFunction.object.ts',
			{
				hmr: false,
				renderer: threadRenderer,
				universalRuntime: { runtime: 'object', thread: 'background' },
			},
		);
		expect(asyncBackground.code).toContain('return (async () =>');
		expect(() =>
			compileThreadSource(`export const value = function* () { 'background only'; };`),
		).toThrow(/thread functions cannot be generator.*InvalidThreadFunction\.object\.ts:1:36/);
		expect(() =>
			compileThreadSource(`export const value = () => { 'main thread'; return this.x; };`),
		).toThrow(/cannot reference this or super.*InvalidThreadFunction\.object\.ts:1:51/);
		expect(() =>
			compileThreadSource(
				`import { useState } from 'octane'; export const value = () => { 'main thread'; return useState(0); };`,
			),
		).toThrow(/thread functions cannot call hooks.*InvalidThreadFunction\.object\.ts:1:86/);
		expect(() =>
			compileThreadSource(`const value = () => { 'main thread'; return <view />; };`),
		).toThrow(/thread functions cannot contain JSX.*InvalidThreadFunction\.object\.ts:1:44/);
		expect(() =>
			compileThreadSource(`const value = () => { 'main thread'; return eval('1'); };`),
		).toThrow(/thread functions cannot call direct eval.*InvalidThreadFunction\.object\.ts:1:44/);
		expect(() =>
			compile(`export const value = () => { 'main thread'; };`, '/src/MissingLayer.ts', {
				hmr: false,
				renderer: threadRenderer,
			}),
		).toThrow(/thread directives require universalRuntime\.thread.*MissingLayer\.ts:1:29/);
	});

	it('permits forbidden dependencies only when opposite-layer thread code is erased', () => {
		const threadValidationRenderer = {
			...validationRenderer,
			capabilities: ['thread-functions'],
			validation: {
				...validationRenderer.validation,
				hostProps: {
					...validationRenderer.validation.hostProps,
					view: ['bind*', 'main-thread:*'],
				},
			},
		} as const;
		const erasedSource = `import { read } from 'browser-only';
export const readOnMain = () => {
  'main thread';
  return read(document.title);
};`;
		const background = compile(erasedSource, '/src/ErasedThreadImport.object.ts', {
			hmr: false,
			renderer: threadValidationRenderer,
			universalRuntime: { runtime: 'object', thread: 'background' },
		});

		expect(background.code).not.toContain('browser-only');
		expect(background.code).not.toContain('document.title');
		expect(() =>
			compile(erasedSource, '/src/ActiveThreadImport.object.ts', {
				hmr: false,
				renderer: threadValidationRenderer,
				universalRuntime: { runtime: 'object', thread: 'main-thread' },
			}),
		).toThrow(/forbids static import "browser-only".*ActiveThreadImport\.object\.ts:1:21/);
		expect(() =>
			compile(`import 'browser-only';`, '/src/SideEffectThreadImport.object.ts', {
				hmr: false,
				renderer: threadValidationRenderer,
				universalRuntime: { runtime: 'object', thread: 'background' },
			}),
		).toThrow(/forbids static import "browser-only"/);
	});

	it('keeps imports shared by erased thread code and active JSX components', () => {
		const source = `import { Widget } from 'widgets';
export const onTap = () => { 'main thread'; return Widget.version; };
export function Scene() @{ <Widget /> }`;
		const background = compile(source, '/src/SharedThreadImport.object.tsrx', {
			hmr: false,
			renderer: { ...renderer, capabilities: ['thread-functions'] },
			universalRuntime: { runtime: 'object', thread: 'background' },
		});
		const ast = parseModule(background.code, '/dist/SharedThreadImport.js');
		const widgetImport = (ast.body as any[]).find(
			(node) => node.type === 'ImportDeclaration' && node.source?.value === 'widgets',
		);

		expect(widgetImport?.specifiers.map((specifier: any) => specifier.local.name)).toEqual([
			'Widget',
		]);

		const hostNameCollision = compile(
			`import { view } from 'browser-only';
export const onTap = () => { 'main thread'; return view(); };
export function Scene() @{ <view /> }`,
			'/src/HostNameThreadImport.object.tsrx',
			{
				hmr: false,
				renderer: { ...validationRenderer, capabilities: ['thread-functions'] },
				universalRuntime: { runtime: 'object', thread: 'background' },
			},
		);
		expect(hostNameCollision.code).not.toContain('browser-only');
	});

	it.each([
		['TypeScript import-equals', `import dependency = require('browser-only');`, null],
		['CommonJS require', `const dependency = require('browser-only'), retained = 1;`, 'retained'],
		[
			'CommonJS module.require',
			`const dependency = module.require('browser-only'), retained = 1;`,
			'retained',
		],
	])(
		'erases an opposite-layer %s binding but keeps active and shared bindings',
		(_name, declaration, retained) => {
			const threadRenderer = {
				...validationRenderer,
				capabilities: ['thread-functions'],
			} as const;
			const threadOnly = `${declaration}
export const run = () => { 'main thread'; return dependency(); };`;
			const shared = `${declaration}
export const shared = dependency;
export const run = () => { 'main thread'; return dependency(); };`;
			const compileLayer = (source: string, thread: 'background' | 'main-thread') =>
				compile(source, '/src/StaticThreadBinding.object.ts', {
					hmr: false,
					renderer: threadRenderer,
					universalRuntime: { runtime: 'object', thread },
				});

			const oppositeLayer = compileLayer(threadOnly, 'background');
			expect(oppositeLayer.code).not.toContain('browser-only');
			if (retained !== null) expect(oppositeLayer.code).toContain(retained);
			expect(() => compileLayer(threadOnly, 'main-thread')).toThrow(
				/forbids static (?:CommonJS require |import )?"browser-only"/,
			);
			expect(() => compileLayer(shared, 'background')).toThrow(
				/forbids static (?:CommonJS require |import )?"browser-only"/,
			);
		},
	);

	it('applies renderer-region import policy after opposite-layer thread DCE', () => {
		const threadValidationRenderer = {
			...validationRenderer,
			capabilities: ['thread-functions'],
			validation: {
				...validationRenderer.validation,
				hostProps: {
					...validationRenderer.validation.hostProps,
					view: ['bind*', 'main-thread:*'],
				},
			},
		} as const;
		const region = `<view main-thread:bindtap={() => {
  'background only';
  return platformApi();
}} />`;
		const authoredSource = `import { platformApi } from 'browser-only';\nconst node = ${region};`;
		const regionStart = authoredSource.indexOf(region);
		const regionOrigins = new Int32Array(region.length);
		for (let index = 0; index < region.length; index++) regionOrigins[index] = regionStart + index;
		const lower = (thread: 'background' | 'main-thread') =>
			lowerUniversalRendererRegion(
				region,
				'/src/ThreadImportRegion.object.tsrx',
				threadValidationRenderer,
				threadValidationRenderer,
				0,
				'children',
				{
					authoredSource,
					hmr: false,
					regionOrigins,
					universalRuntime: { runtime: 'object', thread },
				},
			);

		expect(() => lower('main-thread')).not.toThrow();
		expect(() => lower('background')).toThrow(/forbids static import "browser-only"/);
	});

	it('validates remapped erased thread ranges in authored order', () => {
		const threadValidationRenderer = {
			...renderer,
			capabilities: ['thread-functions'],
			validation: {
				forbiddenGlobals: ['document'],
				hostProps: { '*': ['main-thread:*'] },
			},
		} as const;
		const region = `<view main-thread:bindtap={() => { 'main thread'; return document.title; }} />`;
		const component = `export const later = () => { 'main thread'; return document.title; };`;
		const authoredSource = `const node = ${region};\n${component}`;
		const mapped = (code: string, start: number) => {
			const origins = new Int32Array(code.length);
			for (let index = 0; index < code.length; index++) origins[index] = start + index;
			return { code, origins };
		};
		const lower = (thread: 'background' | 'main-thread') =>
			lowerUniversalRendererRegion(
				region,
				'/src/RemappedThreadRanges.object.tsrx',
				threadValidationRenderer,
				threadValidationRenderer,
				0,
				'children',
				{
					authoredSource,
					components: [mapped(component, authoredSource.indexOf(component))],
					hmr: false,
					regionOrigins: mapped(region, authoredSource.indexOf(region)).origins,
					universalRuntime: { runtime: 'object', thread },
				},
			);

		expect(() => lower('background')).not.toThrow();
		expect(() => lower('main-thread')).toThrow(/forbids unbound global "document"/);
	});

	it('erases background callbacks from opted-in main-thread first-screen output', () => {
		const source = `
import {
  useEffect as usePassive,
  useEffectEvent,
  useImperativeHandle,
  useInsertionEffect,
  useLayoutEffect,
  useState,
} from 'octane';

function preserveLocalUseEffect(useEffect) {
  useEffect(() => console.log('non-runtime-use-effect-callback'));
}

export function Scene({ id, ref }) @{
  const [count] = useState(0);
  usePassive(() => console.log('passive-main-thread-capture', id), [id]);
  useLayoutEffect(() => console.log('layout-main-thread-capture', id));
  useInsertionEffect(() => console.log('insertion-main-thread-capture', id), null);
  const update = useEffectEvent(() => console.log('effect-event-main-thread-capture', id));
  useImperativeHandle(ref, () => ({ id }), [id]);

  <>
    <view id={id} bindtap={() => console.log('event-main-thread-capture', count)} ref={ref} onUpdate={update} catchtap={null} />
    <view key="ordered" bindlongpress={() => console.log('ordered-main-thread-capture', count)} ref={ref} />
  </>
}`;
		const firstScreenRenderer = {
			...renderer,
			capabilities: ['main-thread-render-only'],
			firstScreenEvents: ['bind*', 'catch*', 'onUpdate'],
		} as const;
		const baseline = compile(source, '/src/FirstScreen.object.tsrx', {
			hmr: false,
			renderer: firstScreenRenderer,
		});
		const background = compile(source, '/src/FirstScreen.object.tsrx', {
			hmr: false,
			renderer: firstScreenRenderer,
			universalRuntime: { runtime: 'object', thread: 'background' },
		});
		const mainThread = compile(source, '/src/FirstScreen.object.tsrx', {
			hmr: false,
			renderer: firstScreenRenderer,
			universalRuntime: { runtime: 'object', thread: 'main-thread' },
		});

		// The capability is inert outside the main-thread specialization.
		expect(background.code).toBe(baseline.code);
		expect(() => parseModule(mainThread.code, '/dist/FirstScreen.js')).not.toThrow();
		expect(mainThread.code).toContain('non-runtime-use-effect-callback');
		for (const marker of [
			'passive-main-thread-capture',
			'layout-main-thread-capture',
			'insertion-main-thread-capture',
			'effect-event-main-thread-capture',
			'event-main-thread-capture',
			'ordered-main-thread-capture',
		]) {
			expect(baseline.code).toContain(marker);
			expect(mainThread.code).not.toContain(marker);
		}

		const baselineCalls = callsByImportedName(baseline.code, 'octane/universal');
		const mainCalls = callsByImportedName(mainThread.code, 'octane/universal');
		const baselinePlan = baselineCalls.get('universalPlan')?.[0];
		const mainPlan = mainCalls.get('universalPlan')?.[0];
		expect(comparableCompiledAst(mainPlan?.arguments[1])).toEqual(
			comparableCompiledAst(baselinePlan?.arguments[1]),
		);
		expect(mainCalls.get('hookSlots')?.[0]?.arguments[0]?.value).toBe(
			baselineCalls.get('hookSlots')?.[0]?.arguments[0]?.value,
		);

		for (const hook of [
			'useEffect',
			'useEffectEvent',
			'useImperativeHandle',
			'useInsertionEffect',
			'useLayoutEffect',
		]) {
			const call = mainCalls.get(hook)?.[0];
			expect(call, `expected ${hook} to retain its compiler-owned slot`).toBeDefined();
			expect(call.arguments.at(-1)?.type).toBe('Identifier');
			expect(call.arguments.slice(0, -1)).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ type: 'Identifier', name: 'undefined' }),
				]),
			);
		}

		const mainValues = mainCalls.get('universalValue') ?? [];
		const baselineValues = baselineCalls.get('universalValue') ?? [];
		const firstScreenEvent = importedLocalName(
			mainThread.code,
			'octane/universal',
			'firstScreenEvent',
		);
		expect(firstScreenEvent).toBeDefined();
		expect(
			importedLocalName(baseline.code, 'octane/universal', 'firstScreenEvent'),
		).toBeUndefined();
		expect(mainValues).toHaveLength(baselineValues.length);
		expect(mainValues[0].arguments[1].elements.map((element: any) => element.type)).toEqual([
			'Identifier',
			'Identifier',
			'Identifier',
			'ConditionalExpression',
			'Literal',
			'CallExpression',
		]);
		expect(mainValues[0].arguments[1].elements[1].name).toBe(firstScreenEvent);
		expect(mainValues[0].arguments[1].elements[2].name).toBe('undefined');
		expect(mainValues[0].arguments[1].elements[3]).toMatchObject({
			type: 'ConditionalExpression',
			consequent: { type: 'Identifier', name: 'undefined' },
			alternate: { type: 'Identifier', name: firstScreenEvent },
		});
		expect(mainValues[0].arguments[1].elements[4].value).toBeNull();
		const orderedEntries = mainCalls.get('universalProps')?.[0]?.arguments[0]?.elements;
		expect(orderedEntries.at(-2).elements[2]).toMatchObject({
			type: 'Identifier',
			name: firstScreenEvent,
		});
		expect(orderedEntries.at(-1).elements[2]).toMatchObject({
			type: 'Identifier',
			name: 'undefined',
		});
	});

	it('preserves nullish optional event reads while erasing inline callback bodies', () => {
		const source = `
import { runBackgroundOnly } from './background-only.js';

export function Scene({ onTap, handlers }) @{
  <view
    bindtap={onTap}
    catchtap={handlers.catchtap}
    bindlongpress={() => runBackgroundOnly('optional-event-inline-capture')}
  />
}`;
		const firstScreenRenderer = {
			...renderer,
			capabilities: ['main-thread-render-only'],
			firstScreenEvents: ['bind*', 'catch*'],
		} as const;
		const mainThread = compile(source, '/src/OptionalEvents.object.tsrx', {
			hmr: false,
			renderer: firstScreenRenderer,
			universalRuntime: { runtime: 'object', thread: 'main-thread' },
		});

		expect(() => parseModule(mainThread.code, '/dist/OptionalEvents.js')).not.toThrow();
		expect(mainThread.code).not.toContain('optional-event-inline-capture');
		const calls = callsByImportedName(mainThread.code, 'octane/universal');
		const values = calls.get('universalValue')?.[0]?.arguments[1]?.elements;
		const firstScreenEvent = importedLocalName(
			mainThread.code,
			'octane/universal',
			'firstScreenEvent',
		);
		expect(firstScreenEvent).toBeDefined();
		expect(values).toHaveLength(3);
		for (const optional of values.slice(0, 2)) {
			expect(optional).toMatchObject({
				type: 'ConditionalExpression',
				test: {
					type: 'BinaryExpression',
					operator: '==',
					right: { type: 'Literal', value: null },
				},
				consequent: { type: 'Identifier', name: 'undefined' },
				alternate: { type: 'Identifier', name: firstScreenEvent },
			});
		}
		expect(values[0].test.left).toMatchObject({ type: 'Identifier', name: 'onTap' });
		expect(values[1].test.left).toMatchObject({
			type: 'MemberExpression',
			property: { type: 'Identifier', name: 'catchtap' },
		});
		expect(values[2]).toMatchObject({ type: 'Identifier', name: firstScreenEvent });
	});

	it('rejects host spreads only in the main-thread render-only specialization', () => {
		const source = `
export function Scene({ hostProps }) @{
  <view {...hostProps} />
}`;
		const firstScreenRenderer = {
			...renderer,
			capabilities: ['main-thread-render-only'],
			firstScreenEvents: ['bind*', 'catch*'],
		} as const;

		expect(() =>
			compile(source, '/src/SpreadEvents.object.tsrx', {
				hmr: false,
				renderer: firstScreenRenderer,
			}),
		).not.toThrow();
		expect(() =>
			compile(source, '/src/SpreadEvents.object.tsrx', {
				hmr: false,
				renderer: firstScreenRenderer,
				universalRuntime: { runtime: 'object', thread: 'background' },
			}),
		).not.toThrow();
		expect(() =>
			compile(source, '/src/SpreadEvents.object.tsrx', {
				hmr: false,
				renderer: firstScreenRenderer,
				universalRuntime: { runtime: 'object', thread: 'main-thread' },
			}),
		).toThrow(/main-thread render-only host spreads.*statically named.*expand the spread/);
	});

	it('accepts allowed hosts and props while respecting lexical bindings and property keys', () => {
		const source = `
import { document as importedDocument } from './environment';
export function Scene({ window, rest }) @{
  const document = window;
  const names = { document: importedDocument, window: 'local' };
  <>
    <view id={names.document} data-state={names.window} bindtap={() => document} {...rest} />
    <view key="stable" children={null} />
    <text value={document}>Hello</text>
  </>
}`;

		expect(() =>
			compile(source, '/src/Scene.native.tsrx', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).not.toThrow();
	});

	it('rejects forbidden static module requests and subpaths but not prefix lookalikes', () => {
		const allowed = `
import value from 'browser-only-extra';
export function Scene() @{ <view id={value} /> }
`;
		expect(() =>
			compile(allowed, '/src/Allowed.native.tsrx', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).not.toThrow();
		const reexport = `
export { window as safe } from 'allowed';
export function Scene() @{ <view id="safe" /> }
`;
		expect(() =>
			compile(reexport, '/src/Reexport.native.tsrx', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).not.toThrow();

		const forbidden = `export { value } from 'browser-only/subpath';`;
		expect(() =>
			compile(forbidden, '/src/Import.native.tsrx', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).toThrow(
			'Octane universal compiler: renderer "object" forbids static import "browser-only/subpath" (matched "browser-only"). at /src/Import.native.tsrx:1:22',
		);

		expect(() =>
			compile(`import value = require('browser-only/subpath');`, '/src/ImportEquals.native.ts', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).toThrow(/forbids static import "browser-only\/subpath".*ImportEquals\.native\.ts:1:23/);

		expect(() =>
			compile(`export const runtime = import('browser-only/lazy');`, '/src/Dynamic.native.ts', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).toThrow(/forbids static import "browser-only\/lazy".*Dynamic\.native\.ts:1:30/);

		const commonJs = `export function loadRuntime() {
  return require('react-dom/client');
}`;
		expect(() =>
			compile(commonJs, '/src/CommonJs.native.ts', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).toThrow(
			/forbids static CommonJS require "react-dom\/client" \(matched "react-dom"\).*CommonJs\.native\.ts:2:17/,
		);

		const moduleRequire = `export function loadRuntime() {
  return module.require('browser-only/subpath');
}`;
		expect(() =>
			compile(moduleRequire, '/src/ModuleRequire.native.ts', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).toThrow(
			/forbids static CommonJS require "browser-only\/subpath".*ModuleRequire\.native\.ts:2:24/,
		);

		const allowedCommonJs = `export function loadRuntime(require, module, request) {
  return [
    require('react-dom/client'),
    module.require('browser-only/subpath'),
    globalThis.require(request),
  ];
}
export const lookalike = require('react-dom-extra');
export const dynamic = require(request);`;
		expect(() =>
			compile(allowedCommonJs, '/src/AllowedCommonJs.native.ts', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).not.toThrow();
	});

	it('rejects unbound forbidden globals without treating property names as references', () => {
		const propertyNames = `
export function Scene() @{
  const names = { document: 'document', window: 'window' };
  <view id={names.document} />
}`;
		expect(() =>
			compile(propertyNames, '/src/Properties.native.tsrx', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).not.toThrow();

		const forbidden = `export function Scene() @{
  <view id={document.title} />
}`;
		expect(() =>
			compile(forbidden, '/src/Global.native.tsrx', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).toThrow(
			'Octane universal compiler: renderer "object" forbids unbound global "document". at /src/Global.native.tsrx:2:12',
		);

		const globalObject = `export function Scene() @{
  <view id={globalThis.document.title} />
}`;
		expect(() =>
			compile(globalObject, '/src/GlobalObject.native.tsrx', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).toThrow(/forbids unbound global "document".*GlobalObject\.native\.tsrx:2:23/);

		const shadowedGlobalObject = `export function Scene(globalThis) @{
  <view id={globalThis.document.title} />
}`;
		expect(() =>
			compile(shadowedGlobalObject, '/src/ShadowedGlobalObject.native.tsrx', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).not.toThrow();

		const bodyShadow = `export function Scene(value = document) @{
  const document = null;
  <view id={value} />
}`;
		expect(() =>
			compile(bodyShadow, '/src/Default.native.tsrx', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).toThrow(/forbids unbound global "document".*Default\.native\.tsrx:1:30/);

		// Inside an enum, a member's name is in scope for the later initializers.
		const enumMember = `enum Target {
  document = 1,
  next = document + 1,
}
export function Scene() @{
  <view id={String(Target.next) as string} />
}`;
		expect(() =>
			compile(enumMember, '/src/EnumMember.native.tsrx', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).not.toThrow();
		const enumGlobal = `enum Target {
  first = 1,
  next = document.title.length,
}
export function Scene() @{
  <view id={String(Target.next) as string} />
}`;
		expect(() =>
			compile(enumGlobal, '/src/EnumGlobal.native.tsrx', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).toThrow(/forbids unbound global "document".*EnumGlobal\.native\.tsrx:3:9/);

		expect(() =>
			compile(`import value = window.module;`, '/src/Qualified.native.ts', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).toThrow(/forbids unbound global "window".*Qualified\.native\.ts:1:15/);

		const ambient = `declare const document: any;
export function Scene() @{ <view id={document.title} /> }`;
		expect(() =>
			compile(ambient, '/src/Ambient.native.tsrx', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).toThrow(/forbids unbound global "document".*Ambient\.native\.tsrx:2:37/);

		const enumMembers = `enum Environment {
  document = 1,
  copy = document,
}
export function Scene() @{ <view id={Environment.copy} /> }`;
		expect(() =>
			compile(enumMembers, '/src/Enum.native.tsrx', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).not.toThrow();
	});

	it('rejects text parents and statically named host props at authored locations', () => {
		const text = `export function Scene() @{
  <view>Hello</view>
}`;
		expect(() =>
			compile(text, '/src/Text.native.tsrx', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).toThrow(
			'Octane universal compiler: renderer "object" does not allow authored JSX text under <view>. at /src/Text.native.tsrx:2:8',
		);

		const dynamicText = `export function Scene({ value }) @{
  <view>{value as string}</view>
}`;
		expect(() =>
			compile(dynamicText, '/src/DynamicText.native.tsrx', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).toThrow(
			'Octane universal compiler: renderer "object" does not allow authored primitive text under <view>. at /src/DynamicText.native.tsrx:2:9',
		);

		expect(() =>
			compile(
				'export function Scene() @{ <view><raw-text text="invalid" /></view> }',
				'/src/RawText.native.tsrx',
				{ hmr: false, renderer: validationRenderer },
			),
		).toThrow(/does not allow <raw-text> under <view>.*RawText\.native\.tsrx:1:/);
		expect(() =>
			compile(
				'export function Scene() @{ <text><raw-text text="valid" /></text> }',
				'/src/RawTextValid.native.tsrx',
				{ hmr: false, renderer: validationRenderer },
			),
		).not.toThrow();

		const componentChildren = `
function Label({ children }) @{ <text>{children}</text> }
export function Scene() @{ <view><Label>Hello</Label></view> }
`;
		expect(() =>
			compile(componentChildren, '/src/ComponentChildren.native.tsrx', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).not.toThrow();

		const prop = `export function Scene() @{
  <view onClick={() => undefined} />
}`;
		expect(() =>
			compile(prop, '/src/Prop.native.tsrx', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).toThrow(
			'Octane universal compiler: renderer "object" does not allow static attribute "onClick" on <view>. at /src/Prop.native.tsrx:2:8',
		);

		const nestedText = `
function Frame({ content }) @{ <text>{content}</text> }
export function Scene() @{ <Frame content=<view>Invalid</view> /> }
`;
		expect(() =>
			compile(nestedText, '/src/NestedText.native.tsrx', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).toThrow(/does not allow authored JSX text under <view>.*NestedText\.native\.tsrx:3:48/);

		const nestedProp = `
function Frame({ content }) @{ <text>{content}</text> }
export function Scene() @{ <Frame content={<view onClick={() => undefined} />} /> }
`;
		expect(() =>
			compile(nestedProp, '/src/NestedProp.native.tsrx', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).toThrow(/does not allow static attribute "onClick" on <view>.*NestedProp\.native\.tsrx:3:49/);

		const hostChildrenAttribute = 'export function Scene() @{ <view children={<>Invalid</>} /> }';
		expect(() =>
			compile(hostChildrenAttribute, '/src/HostChildren.native.tsrx', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).toThrow(/does not allow authored JSX text under <view>.*HostChildren\.native\.tsrx/);

		const componentPropBoundary = `
function Frame({ content }) @{ <text>{content}</text> }
export function Scene() @{ <view><Frame content={<>Allowed</>} /></view> }
`;
		expect(() =>
			compile(componentPropBoundary, '/src/ComponentProp.native.tsrx', {
				hmr: false,
				renderer: validationRenderer,
			}),
		).not.toThrow();
	});

	it('applies validation to lowered renderer regions with authored locations', () => {
		const region = `
  <view>Invalid</view>`;
		expect(() =>
			lowerUniversalRendererRegion(
				region,
				'/src/Boundary.native.tsrx',
				'dom',
				validationRenderer,
				0,
				'children',
				{ authoredSource: region },
			),
		).toThrow(
			'Octane universal compiler: renderer "object" does not allow authored JSX text under <view>. at /src/Boundary.native.tsrx:2:8',
		);

		const lowered = lowerUniversalRendererRegion(
			'<view />',
			'/src/Boundary.native.tsrx',
			'dom',
			validationRenderer,
			1,
			'children',
			{ universalRuntime: { runtime: 'object', thread: 'background' } },
		);
		expect(lowered.metadata.universalRuntime).toEqual({
			runtime: 'object',
			thread: 'background',
		});
		expect(Object.isFrozen(lowered.metadata.universalRuntime)).toBe(true);
	});

	it('preserves exact authored validation range containment', () => {
		const authoredSource = 'const selected = <view onClick={() => undefined} />;';
		const authoredAst = parseModule(authoredSource, '/src/ValidationRanges.native.tsx');
		const statement: any = authoredAst.body[0];
		const attribute = statement.declarations[0].init.openingElement.attributes[0];
		const selectedAttribute = { start: attribute.start, end: attribute.end };
		const selectedElement = {
			start: statement.declarations[0].init.start,
			end: statement.declarations[0].init.end,
		};
		const expected =
			'Octane universal compiler: renderer "object" does not allow static attribute "onClick" on <view>. at /src/ValidationRanges.native.tsx:1:23';
		const validate =
			(
				ranges: ReadonlyArray<{ start: unknown; end: unknown }>,
				exclusions: ReadonlyArray<{ start: unknown; end: unknown }> = [],
				ast: any = authoredAst,
			) =>
			() =>
				lowerUniversalRendererAuthoredRanges(authoredSource, ranges, exclusions, ast);

		for (const ranges of [
			[selectedAttribute, selectedElement],
			[selectedElement, selectedAttribute],
		]) {
			expect(validate(ranges)).toThrow(expected);
		}

		expect(validate([selectedElement], [selectedAttribute])).not.toThrow();

		const split = attribute.start + Math.floor((attribute.end - attribute.start) / 2);
		expect(
			validate([
				{ start: attribute.start, end: split },
				{ start: split, end: attribute.end },
			]),
		).not.toThrow();

		expect(
			validate([
				selectedAttribute,
				{ start: attribute.start, end: attribute.start },
				selectedAttribute,
			]),
		).toThrow(expected);
		expect(validate([{ start: attribute.start, end: attribute.start }])).not.toThrow();

		expect(
			validate([
				{ start: '0', end: authoredSource.length },
				{ start: attribute.end, end: attribute.start },
				{ start: Number.NaN, end: Number.NaN },
			]),
		).not.toThrow();

		const locationlessAst: any = structuredClone(authoredAst);
		const locationlessAttribute =
			locationlessAst.body[0].declarations[0].init.openingElement.attributes[0];
		delete locationlessAttribute.start;
		delete locationlessAttribute.end;
		delete locationlessAttribute.loc;
		expect(validate([{ start: 0, end: authoredSource.length }], [], locationlessAst)).not.toThrow();

		const importSource = "import runtime from 'browser-only';";
		const importAst = parseModule(importSource, '/src/ValidationRanges.native.tsx');
		const sourceLiteral: any = importAst.body[0]?.source;
		expect(() =>
			lowerUniversalRendererAuthoredRanges(
				importSource,
				[{ start: sourceLiteral.start, end: sourceLiteral.end }],
				[],
				importAst,
			),
		).not.toThrow();
	});

	it('keeps validation-free lowered output independent of authored range order', () => {
		const authoredSource = 'const selected = <view id="safe" />;';
		const authoredAst = parseModule(authoredSource, '/src/ValidationRanges.native.tsx');
		const statement: any = authoredAst.body[0];
		const element = statement.declarations[0].init;
		const ranges = [
			{ start: statement.start, end: statement.end },
			{ start: element.start, end: element.end },
		];
		const lowered = [ranges, ranges.toReversed()].map((orderedRanges) =>
			lowerUniversalRendererAuthoredRanges(authoredSource, orderedRanges, [], authoredAst),
		);

		expect(lowered[0].code).toBe(lowered[1].code);
		expect(lowered[0].metadata).toEqual(lowered[1].metadata);
	});

	it('keeps owning and lowered renderer validation scoped to their authored regions', () => {
		const config = normalizeRendererConfig({
			registry: {
				inner: {
					module: '@renderers/inner',
					text: 'host',
					validation: {
						forbiddenGlobals: ['document'],
						forbiddenImports: ['browser-only'],
						forbiddenModuleBlocks: ['server'],
						textParents: ['view'],
					},
				},
				outer: {
					module: '@renderers/outer',
					text: 'host',
					validation: { textParents: ['label'] },
				},
			},
			boundaries: {
				'@scene/bridge': {
					Native: {
						ownerRenderer: 'outer',
						childRenderer: 'inner',
						prop: 'children',
					},
				},
			},
		});
		const options = {
			hmr: false,
			renderer: { id: 'outer', ...config.registry.outer },
			rendererBoundaries: config.boundaries,
			rendererRegistry: config.registry,
		};
		const valid = `
import { Native } from '@scene/bridge';
export function Scene({ document }) @{
  <group><Native><view id={document.value}>Inner</view></Native></group>
}`;
		expect(() => compile(valid, '/src/Scoped.native.tsrx', options)).not.toThrow();

		const invalid = `
import { Native } from '@scene/bridge';
export function Scene() @{
  <group>Outer<Native><view>Inner</view></Native></group>
}`;
		expect(() => compile(invalid, '/src/Scoped.native.tsrx', options)).toThrow(
			'Octane universal compiler: renderer "outer" does not allow authored JSX text under <group>. at /src/Scoped.native.tsrx:4:9',
		);

		const forbiddenImport = `
import { Native } from '@scene/bridge';
import runtime from 'browser-only/subpath';
export function Scene() @{
  <group><Native><view id={runtime.value}>Inner</view></Native></group>
}`;
		expect(() => compile(forbiddenImport, '/src/ScopedImport.native.tsrx', options)).toThrow(
			/forbids static import "browser-only\/subpath".*ScopedImport\.native\.tsrx:3:20/,
		);

		const forbiddenRequire = `
import { Native } from '@scene/bridge';
const runtime = require('browser-only/subpath');
export function Scene() @{
  <group><Native><view id={runtime.value}>Inner</view></Native></group>
}`;
		expect(() => compile(forbiddenRequire, '/src/ScopedRequire.native.tsrx', options)).toThrow(
			/forbids static CommonJS require "browser-only\/subpath".*ScopedRequire\.native\.tsrx:3:/,
		);

		const ownerOnlyImport = `
import { Native } from '@scene/bridge';
import runtime from 'browser-only/owner';
export function Scene() @{
  <group id={runtime.value}><Native><view>Inner</view></Native></group>
}`;
		expect(() => compile(ownerOnlyImport, '/src/OwnerImport.native.tsrx', options)).not.toThrow();

		// A module block belongs to the file's owner, not to a lowered region.
		const ownerModuleBlock = `
module server { export function load() { return 1; } }
import { Native } from '@scene/bridge';
export function Scene() @{ <group><Native><view>Inner</view></Native></group> }`;
		expect(() => compile(ownerModuleBlock, '/src/OwnerBlock.native.tsrx', options)).not.toThrow();
		expect(() =>
			compile(ownerModuleBlock, '/src/OwnerForbidsBlock.native.tsrx', {
				...options,
				renderer: {
					...options.renderer,
					validation: { ...options.renderer.validation, forbiddenModuleBlocks: ['server'] },
				},
			}),
		).toThrow(
			/renderer "outer" forbids `module server` blocks.*OwnerForbidsBlock\.native\.tsrx:2:/,
		);

		const childLocalForbidden = `
import { Native } from '@scene/bridge';
function Child() @{ <view id={document.title}>Inner</view> }
export function Scene() @{ <group><Native><Child /></Native></group> }
`;
		expect(() => compile(childLocalForbidden, '/src/ChildGlobal.native.tsrx', options)).toThrow(
			/renderer "inner" forbids unbound global "document".*ChildGlobal\.native\.tsrx:3:/,
		);

		const outerStrictConfig = normalizeRendererConfig({
			registry: {
				inner: {
					module: '@renderers/inner',
					text: 'host',
					validation: {
						hostProps: { view: ['id', 'onTap'] },
						textParents: ['view'],
					},
				},
				outer: {
					module: '@renderers/outer',
					text: 'host',
					validation: {
						forbiddenGlobals: ['document'],
						forbiddenImports: ['browser-only'],
						hostProps: { view: ['id'] },
						textParents: ['label'],
					},
				},
			},
			boundaries: {
				'@scene/bridge': {
					Native: {
						ownerRenderer: 'outer',
						childRenderer: 'inner',
						prop: 'children',
					},
				},
			},
		});
		const outerStrictOptions = {
			hmr: false,
			renderer: { id: 'outer', ...outerStrictConfig.registry.outer },
			rendererBoundaries: outerStrictConfig.boundaries,
			rendererRegistry: outerStrictConfig.registry,
		};
		const childOnly = `
import { Native } from '@scene/bridge';
import runtime from 'browser-only/child';
function Child() @{ <view onTap={runtime.tap}>{document.title}</view> }
export function Scene() @{ <label><Native><Child /></Native></label> }
`;
		expect(() =>
			compile(childOnly, '/src/ChildOnly.native.tsrx', outerStrictOptions),
		).not.toThrow();

		const sharedChild = `
import { Native } from '@scene/bridge';
function Child() @{ <view id={document.title} /> }
export function Scene() @{
  <label><Child /><Native><Child /></Native></label>
}`;
		expect(() => compile(sharedChild, '/src/SharedChild.native.tsrx', outerStrictOptions)).toThrow(
			/renderer "outer" forbids unbound global "document".*SharedChild\.native\.tsrx:3:/,
		);
	});

	it('walks deep local component graphs for child specialization and owner validation', () => {
		const localChain = (prefix: string) => {
			const components: string[] = [];
			for (let index = 0; index < 63; index++) {
				components.push(`function ${prefix}${index}() @{ <${prefix}${index + 1} /> }`);
			}
			components.push(`function ${prefix}63() @{ <view id={document.title} /> }`);
			return components.join('\n');
		};
		const config = normalizeRendererConfig({
			registry: {
				inner: {
					module: '@renderers/inner',
					text: 'host',
					validation: { forbiddenGlobals: ['document'] },
				},
				outer: {
					module: '@renderers/outer',
					text: 'host',
					validation: {},
				},
			},
			boundaries: {
				'@scene/bridge': {
					Native: {
						ownerRenderer: 'outer',
						childRenderer: 'inner',
						prop: 'children',
					},
				},
			},
		});
		const options = {
			hmr: false,
			renderer: { id: 'outer', ...config.registry.outer },
			rendererBoundaries: config.boundaries,
			rendererRegistry: config.registry,
		};
		const childOnly = `
import { Native } from '@scene/bridge';
${localChain('Child')}
export function Scene() @{ <Native><Child0 /></Native> }
`;
		expect(() => compile(childOnly, '/src/DeepChild.native.tsrx', options)).toThrow(
			/renderer "inner" forbids unbound global "document".*DeepChild\.native\.tsrx:/,
		);

		const ownerStrictConfig = normalizeRendererConfig({
			registry: {
				inner: {
					module: '@renderers/inner',
					text: 'host',
					validation: {},
				},
				outer: {
					module: '@renderers/outer',
					text: 'host',
					validation: { forbiddenGlobals: ['document'] },
				},
			},
			boundaries: config.boundaries,
		});
		const shared = `
import { Native } from '@scene/bridge';
${localChain('Shared')}
export function Scene() @{ <><Shared0 /><Native><Shared0 /></Native></> }
`;
		expect(() =>
			compile(shared, '/src/DeepShared.native.tsrx', {
				...options,
				renderer: { id: 'outer', ...ownerStrictConfig.registry.outer },
				rendererBoundaries: ownerStrictConfig.boundaries,
				rendererRegistry: ownerStrictConfig.registry,
			}),
		).toThrow(/renderer "outer" forbids unbound global "document".*DeepShared\.native\.tsrx:/);
	});

	it('emits a static host plan with dynamic values and keyed range lowering', () => {
		const source = `
			export function Scene({items, color}) @{
				<scene tone={color}>
					@for (const item of items; key item.id) {
						<><node value={item.value}/><label>{item.label as string}</label></>
					}
				</scene>
			}
		`;
		const output = compile(source, '/src/Scene.object.tsrx', { renderer }).code;

		expect(importedLocalName(output, 'octane/universal', 'universalPlan')).toBeDefined();
		expect(output).toContain('"kind": "host"');
		expect(output).toContain('"kind": "range"');
		expect(output).toContain('"bindings": [["tone", 0]]');
		expect(output).not.toContain('<scene');
	});

	it('infers omitted dependencies for hooks imported from the renderer runtime', () => {
		const source = `
			import { useMemo as memo } from 'octane/universal';
			function useComputed(factory, dependencies) {
				return memo(factory, dependencies);
			}
			export function Scene(props) @{
				const value = useComputed(() => props.value);
				<node value={value} />
			}
		`;
		const output = compile(source, '/src/Scene.object.tsrx', {
			renderer,
			hmr: false,
		}).code;

		expect(() => parseModule(output, '/dist/Scene.object.js')).not.toThrow();
		expect(output).toMatch(/memo\(factory, dependencies, [^)]+\)/);
		expect(output).toContain('() => props.value, [props.value]');
	});

	it('renders pure keyed host loops without per-item owners while preserving host identity', () => {
		const source = `
			export function Scene({items}) @{
				@for (const item of items; key item.id) {
					<node name={item.name} vector={[item.value, 0]} />
				}
			}
		`;
		let output = compile(source, '/src/PureList.object.tsrx', {
			renderer,
			hmr: false,
		}).code;
		expect(output).toMatch(/__octaneUniversalFor\(\s*items/);
		expect(output).toMatch(/,\s*null,\s*true,\s*true,\s*void 0,\s*\w+\s*\)/);
		const hmrOutput = compile(source, '/src/PureList.object.tsrx', {
			renderer,
			hmr: true,
		}).code;
		expect(hmrOutput).toMatch(/__octaneUniversalFor\(\s*items/);
		expect(hmrOutput).not.toMatch(/,\s*null,\s*true/);

		output = output.replace(
			/import\s*\{([^}]*)\}\s*from\s*["']octane\/universal["'];/g,
			(_match, specifiers: string) =>
				`const {${specifiers.replace(/\s+as\s+/g, ': ')}} = __universal;`,
		);
		output = output.replace('export const Scene =', 'const Scene =');
		const ownerlessCalls: unknown[] = [];
		const compactCalls: unknown[] = [];
		const runtime = {
			...UniversalRuntime,
			universalFor: (...args: unknown[]) => {
				ownerlessCalls.push(args[4]);
				compactCalls.push(args[5]);
				return (UniversalRuntime.universalFor as any)(...args);
			},
		};
		const PureList = new Function('__universal', `${output}\nreturn Scene;`)(runtime) as (
			props: unknown,
		) => unknown;
		const { container, root } = objectRoot(true);

		root.render(PureList as any, {
			items: [
				{ id: 'a', name: 'A', value: 1 },
				{ id: 'b', name: 'B', value: 2 },
			],
		});
		expect(ownerlessCalls).toEqual([true]);
		expect(compactCalls).toEqual([true]);
		const a = container.children[0];
		const b = container.children[1];

		root.render(PureList as any, {
			items: [
				{ id: 'a', name: 'Aye', value: 10 },
				{ id: 'b', name: 'Bee', value: 20 },
			],
		});
		expect(container.children).toEqual([a, b]);
		expect(container.children.map((child) => child.props.name)).toEqual(['Aye', 'Bee']);
		expect(container.children.map((child) => child.props.vector)).toEqual([
			[10, 0],
			[20, 0],
		]);

		root.render(PureList as any, {
			items: [
				{ id: 'b', name: 'Bee', value: 20 },
				{ id: 'a', name: 'Aye', value: 10 },
				{ id: 'c', name: 'See', value: 3 },
			],
		});
		expect(container.children.map((child) => child.props.name)).toEqual(['Bee', 'Aye', 'See']);
		expect(container.children[0]).toBe(b);
		expect(container.children[1]).toBe(a);
		expect(container.children.map((child) => child.props.vector)).toEqual([
			[20, 0],
			[10, 0],
			[3, 0],
		]);

		const committed = [...container.children];
		const commits = container.commits.length;
		expect(() =>
			root.render(PureList as any, {
				items: [
					{ id: 'same', name: 'first', value: 1 },
					{ id: 'same', name: 'second', value: 2 },
				],
			}),
		).toThrow(/Duplicate universal list key same/);
		expect(container.children).toEqual(committed);
		expect(container.commits).toHaveLength(commits);

		root.render(PureList as any, { items: [] });
		expect(container.children).toEqual([]);
		root.unmount();
	});

	it('renders unkeyed host loops keyed by position', () => {
		const source = `
			export function Scene({items}) @{
				@for (const item of items) {
					<node name={item.name} />
				}
			}
		`;
		let output = compile(source, '/src/UnkeyedList.object.tsrx', {
			renderer,
			hmr: false,
		}).code;
		expect(output).toMatch(/__octaneUniversalFor\(\s*items/);
		output = output.replace(
			/import\s*\{([^}]*)\}\s*from\s*["']octane\/universal["'];/g,
			(_match, specifiers: string) =>
				`const {${specifiers.replace(/\s+as\s+/g, ': ')}} = __universal;`,
		);
		output = output.replace('export const Scene =', 'const Scene =');
		const UnkeyedList = new Function('__universal', `${output}\nreturn Scene;`)(
			UniversalRuntime,
		) as (props: unknown) => unknown;
		const { container, root } = objectRoot(true);

		root.render(UnkeyedList as any, { items: [{ name: 'A' }, { name: 'B' }] });
		const a = container.children[0];
		const b = container.children[1];
		expect(container.children.map((child) => child.props.name)).toEqual(['A', 'B']);

		// Positional keys: a reorder re-props the records in place rather than
		// moving host identity with the item.
		root.render(UnkeyedList as any, { items: [{ name: 'B' }, { name: 'A' }] });
		expect(container.children).toEqual([a, b]);
		expect(container.children.map((child) => child.props.name)).toEqual(['B', 'A']);

		root.render(UnkeyedList as any, { items: [{ name: 'C' }] });
		expect(container.children).toEqual([a]);
		expect(container.children[0].props.name).toBe('C');

		root.render(UnkeyedList as any, { items: [] });
		expect(container.children).toEqual([]);
		root.unmount();
	});

	it('preserves keyed state reached through data property getters', () => {
		const source = `
			export function Scene({items}) @{
				@for (const item of items; key item.id) {
					<node name={item.name} />
				}
			}
		`;
		let output = compile(source, '/src/GetterStateList.object.tsrx', {
			renderer,
			hmr: false,
		}).code;
		output = output.replace(
			/import\s*\{([^}]*)\}\s*from\s*["']octane\/universal["'];/g,
			(_match, specifiers: string) =>
				`const {${specifiers.replace(/\s+as\s+/g, ': ')}} = __universal;`,
		);
		output = output.replace('export const Scene =', 'const Scene =');
		const GetterStateList = new Function('__universal', `${output}\nreturn Scene;`)(
			UniversalRuntime,
		) as (props: unknown) => unknown;
		const setters = new Map<string, (value: string) => void>();
		const item = (id: string, initial: string) => ({
			id,
			get name() {
				const [value, setValue] = UniversalRuntime.useState(initial, 'getter-state');
				setters.set(id, setValue);
				return value;
			},
		});
		const a = item('a', 'A');
		const b = item('b', 'B');
		const { container, root } = objectRoot(true);

		root.render(GetterStateList as any, { items: [a, b] });
		expect(container.children.map((child) => child.props.name)).toEqual(['A', 'B']);
		const [hostA, hostB] = container.children;

		UniversalRuntime.flushUniversalSync(() => setters.get('a')!('A2'));
		expect(container.children).toEqual([hostA, hostB]);
		expect(container.children.map((child) => child.props.name)).toEqual(['A2', 'B']);

		root.render(GetterStateList as any, { items: [b, a] });
		expect(container.children).toEqual([hostB, hostA]);
		expect(container.children.map((child) => child.props.name)).toEqual(['B', 'A2']);
		root.unmount();
	});

	it('elides proven intrinsic tree owners while retaining keyed getter hooks and event captures', () => {
		const source = `
			export function Scene({items, select}) @{
				@for (const item of items; key item.id) {
					<node id={item.id}>
						<leaf bindtap={() => select(item.id)}>{item.label as string}</leaf>
					</node>
				}
			}
		`;
		const supported = { ...renderer, capabilities: ['template-program-mount'] } as const;
		let output = compile(source, '/src/ProgramTree.object.tsrx', {
			renderer: supported,
			hmr: false,
		}).code;
		expect(output).toMatch(/,\s*null,\s*false,\s*false,\s*true\s*\)/);
		expect(
			compile(source, '/src/ProgramTree.object.tsrx', { renderer, hmr: false }).code,
		).not.toMatch(/,\s*null,\s*false,\s*false,\s*true\s*\)/);
		expect(
			compile(source, '/src/ProgramTree.object.tsrx', { renderer: supported, hmr: true }).code,
		).not.toMatch(/,\s*null,\s*false,\s*false,\s*true\s*\)/);

		output = output.replace(
			/import\s*\{([^}]*)\}\s*from\s*["']octane\/universal["'];/g,
			(_match, specifiers: string) =>
				`const {${specifiers.replace(/\s+as\s+/g, ': ')}} = __universal;`,
		);
		output = output.replace('export const Scene =', 'const Scene =');
		const ProgramTree = new Function('__universal', `${output}\nreturn Scene;`)(
			UniversalRuntime,
		) as (props: unknown) => unknown;
		const container = createObjectContainer();
		const base = createObjectDriver();
		const root = createUniversalRoot(container, {
			...base,
			templates: UniversalRuntime.universalHostTemplates,
			capabilities: { ...base.capabilities, templateProgramMount: true },
			events: {
				classify(name) {
					return name === 'bindtap'
						? { type: 'tap', priority: 'discrete' as const }
						: (base.events?.classify(name) ?? null);
				},
			},
		});
		const selected: string[] = [];
		let setLabel!: (value: string) => void;
		const first = { id: 'a', label: 'plain' };
		const second = {
			id: 'b',
			get label() {
				const [value, update] = UniversalRuntime.useState('hooked', 'program-getter');
				setLabel = update;
				return value;
			},
		};

		root.render(ProgramTree as any, {
			items: [first, second],
			select: (id: string) => selected.push(`first:${id}`),
		});
		const [plainHost, hookedHost] = container.children;
		expect(plainHost.children[0].children[0].props.value).toBe('plain');
		expect(hookedHost.children[0].children[0].props.value).toBe('hooked');
		container.dispatchEvent(hookedHost.children[0], 'tap', undefined);
		expect(selected).toEqual(['first:b']);

		UniversalRuntime.flushUniversalSync(() => setLabel('updated'));
		expect(container.children).toEqual([plainHost, hookedHost]);
		expect(hookedHost.children[0].children[0].props.value).toBe('updated');

		root.render(ProgramTree as any, {
			items: [second, first],
			select: (id: string) => selected.push(`second:${id}`),
		});
		expect(container.children).toEqual([hookedHost, plainHost]);
		container.dispatchEvent(plainHost.children[0], 'tap', undefined);
		expect(selected).toEqual(['first:b', 'second:a']);
		root.unmount();
	});

	it('classifies each stable leaf once when one retained host must be recreated', () => {
		const container = createObjectContainer();
		const classified: string[] = [];
		const driver = {
			...createObjectDriver(),
			updates: {
				classify(
					_type: string,
					_previous: Readonly<Record<string, unknown>>,
					next: Readonly<Record<string, unknown>>,
				) {
					const name = next.name as string;
					classified.push(name);
					return name === 'b' ? ('recreate' as const) : ('update' as const);
				},
			},
		};
		const root = createUniversalRoot(container, driver);
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'node',
			bindings: [
				['name', 0],
				['value', 1],
			],
		});
		const Scene = defineUniversalComponent('object', (props: { values: readonly number[] }) =>
			universalList(['a', 'b'], (name, index) =>
				universalKey(name, universalValue(plan, [name, props.values[index]])),
			),
		);

		root.render(Scene, { values: [1, 2] });
		const [a, b] = container.children;
		const commits = container.commits.length;
		const aborted = root.prepare(Scene, { values: [3, 4] });
		expect(aborted.status).toBe('prepared');
		aborted.abort();
		expect(container.children).toEqual([a, b]);
		expect(container.children.map((child) => child.props.value)).toEqual([1, 2]);
		expect(container.commits).toHaveLength(commits);

		classified.length = 0;
		root.render(Scene, { values: [3, 4] });

		expect(classified).toEqual(['a', 'b']);
		expect(container.children[0]).toBe(a);
		expect(container.children[1]).not.toBe(b);
		expect(container.children.map((child) => child.props.value)).toEqual([3, 4]);
		root.unmount();
	});

	it('publishes the retried result of a lazy keyed row that updates during render', () => {
		const { container, root } = objectRoot(true);
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'retried-row',
			bindings: [['value', 0]],
		});
		const Scene = defineUniversalComponent('object', ({ ids }: { ids: string[] }) =>
			universalFor(
				ids,
				(id) => id,
				(id) => {
					const [value, setValue] = useUniversalState(0, 'value');
					if (value === 0) setValue(1);
					return universalValue(plan, [`${id}:${value}`]);
				},
				null,
				true,
				true,
			),
		);
		try {
			root.render(Scene, { ids: ['a', 'b'] });
			const original = [...container.children];
			expect(original.map((child) => child.props['value'])).toEqual(['a:1', 'b:1']);
			root.render(Scene, { ids: ['b', 'a'] });
			expect(container.children).toEqual([original[1], original[0]]);
		} finally {
			root.unmount();
		}
	});

	it('preserves nested leaves across ordinary, compact, aborted, and empty renders', () => {
		const container = createObjectContainer();
		const baseDriver = createObjectDriver();
		const root = createUniversalRoot(container, {
			...baseDriver,
			capabilities: { ...baseDriver.capabilities, compilerLeafProps: true },
		});
		const leafPlan = universalPlan('object', {
			kind: 'host',
			type: 'node',
			bindings: [['value', 0]],
		});
		const parentPlan = universalPlan('object', {
			kind: 'host',
			type: 'scene',
			children: [{ kind: 'slot', slot: 0 }],
		});
		const Scene = defineUniversalComponent(
			'object',
			(props: { values: readonly number[]; compact: boolean }) =>
				universalValue(parentPlan, [
					props.compact
						? universalFor(
								props.values,
								(_value, index) => index,
								(value) => universalValue(leafPlan, [value]),
								null,
								true,
								true,
							)
						: props.values.map((value, index) =>
								universalKey(index, universalValue(leafPlan, [value])),
							),
				]),
		);

		root.render(Scene, { values: [1, 2], compact: true });
		const parent = container.children[0];
		const leaves = [...parent.children];
		root.render(Scene, { values: [3, 4], compact: false });
		expect(container.children[0]).toBe(parent);
		expect(parent.children).toEqual(leaves);
		expect(parent.children.map((child) => child.props.value)).toEqual([3, 4]);

		root.prepare(Scene, { values: [5, 6], compact: true }).abort();
		expect(parent.children).toEqual(leaves);
		expect(parent.children.map((child) => child.props.value)).toEqual([3, 4]);
		root.render(Scene, { values: [7, 8], compact: false });
		root.render(Scene, { values: [9, 10], compact: true });
		expect(parent.children).toEqual(leaves);
		expect(parent.children.map((child) => child.props.value)).toEqual([9, 10]);

		root.render(Scene, { values: [], compact: true });
		expect(container.children[0]).toBe(parent);
		expect(parent.children).toEqual([]);
		root.render(Scene, { values: [11, 12], compact: true });
		expect(container.children[0]).toBe(parent);
		expect(parent.children.map((child) => child.props.value)).toEqual([11, 12]);
		root.unmount();
	});

	it('preserves compact leaf updates owned by a child component', () => {
		const container = createObjectContainer();
		const baseDriver = createObjectDriver();
		const root = createUniversalRoot(container, {
			...baseDriver,
			capabilities: { ...baseDriver.capabilities, compilerLeafProps: true },
		});
		const leafPlan = universalPlan('object', {
			kind: 'host',
			type: 'node',
			bindings: [['value', 0]],
		});
		let update!: (value: number[]) => void;
		const Child = defineUniversalComponent('object', () => {
			const [values, setValues] = useUniversalState([1, 2], 'compact-values');
			update = setValues;
			return universalFor(
				values,
				(_value, index) => index,
				(value) => universalValue(leafPlan, [value]),
				null,
				true,
				true,
			);
		});
		const Scene = defineUniversalComponent('object', () =>
			UniversalRuntime.universalComponent('object', Child, {}),
		);
		root.render(Scene, undefined);
		const leaves = [...container.children];
		UniversalRuntime.flushUniversalSync(() => update([3, 4]));
		expect(container.children).toEqual(leaves);
		expect(container.children.map((child) => child.props.value)).toEqual([3, 4]);
		UniversalRuntime.flushUniversalSync(() => update([]));
		expect(container.children).toEqual([]);
		UniversalRuntime.flushUniversalSync(() => update([5]));
		expect(container.children.map((child) => child.props.value)).toEqual([5]);
		root.unmount();
	});

	it('classifies each compact retained leaf once when one host must be recreated', () => {
		const container = createObjectContainer();
		const classified: string[] = [];
		let rejectPreparation = false;
		const baseDriver = createObjectDriver();
		const driver = {
			...baseDriver,
			capabilities: { ...baseDriver.capabilities, compilerLeafProps: true },
			updates: {
				classify(
					_type: string,
					_previous: Readonly<Record<string, unknown>>,
					next: Readonly<Record<string, unknown>>,
				) {
					const name = next.name as string;
					classified.push(name);
					return name === 'b' ? ('recreate' as const) : ('update' as const);
				},
			},
			prepareBatch(
				target: Parameters<typeof baseDriver.prepareBatch>[0],
				batch: Parameters<typeof baseDriver.prepareBatch>[1],
				context: Parameters<typeof baseDriver.prepareBatch>[2],
			) {
				if (rejectPreparation) throw new Error('compact preparation rejected');
				return baseDriver.prepareBatch(target, batch, context);
			},
		};
		const root = createUniversalRoot(container, driver);
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'node',
			bindings: [
				['name', 0],
				['value', 1],
			],
		});
		const Scene = defineUniversalComponent('object', (props: { values: readonly number[] }) =>
			universalFor(
				['a', 'b'],
				(name) => name,
				(name, index) => universalValue(plan, [name, props.values[index]]),
				null,
				true,
				true,
			),
		);

		root.render(Scene, { values: [1, 2] });
		const [a, b] = container.children;
		const commits = container.commits.length;
		const aborted = root.prepare(Scene, { values: [3, 4] });
		expect(aborted.status).toBe('prepared');
		aborted.abort();
		expect(container.children).toEqual([a, b]);
		expect(container.children.map((child) => child.props.value)).toEqual([1, 2]);
		expect(container.commits).toHaveLength(commits);

		rejectPreparation = true;
		expect(() => root.render(Scene, { values: [3, 4] })).toThrow('compact preparation rejected');
		expect(container.children).toEqual([a, b]);
		expect(container.children.map((child) => child.props.value)).toEqual([1, 2]);
		expect(container.commits).toHaveLength(commits);

		rejectPreparation = false;
		classified.length = 0;
		root.render(Scene, { values: [3, 4] });

		expect(classified).toEqual(['a', 'b']);
		expect(container.children[0]).toBe(a);
		expect(container.children[1]).not.toBe(b);
		expect(container.children.map((child) => child.props.value)).toEqual([3, 4]);
		root.unmount();
	});

	it('commits frozen updates for only the changed leaves of a compact list', () => {
		const container = createObjectContainer();
		const baseDriver = createObjectDriver();
		const root = createUniversalRoot(container, {
			...baseDriver,
			capabilities: { ...baseDriver.capabilities, compilerLeafProps: true },
		});
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'node',
			bindings: [
				['name', 0],
				['value', 1],
			],
		});
		const Scene = defineUniversalComponent('object', (props: { values: readonly number[] }) =>
			universalFor(
				['a', 'b', 'c'],
				(name) => name,
				(name, index) => universalValue(plan, [name, props.values[index]]),
				null,
				true,
				true,
			),
		);

		root.render(Scene, { values: [1, 2, 3] });
		const [a, b, c] = container.children;
		const commits = container.commits.length;
		root.render(Scene, { values: [1, 20, 30] });

		expect(container.commits).toHaveLength(commits + 1);
		const batch = container.commits[commits];
		expect(batch.commands).toEqual([
			{ op: 'update', id: b.id, props: { name: 'b', value: 20 } },
			{ op: 'update', id: c.id, props: { name: 'c', value: 30 } },
		]);
		expect(Object.isFrozen(batch)).toBe(true);
		expect(Object.isFrozen(batch.commands)).toBe(true);
		for (const command of batch.commands) {
			expect(Object.isFrozen(command)).toBe(true);
			if (command.op === 'update') expect(Object.isFrozen(command.props)).toBe(true);
		}
		expect(container.children[0]).toBe(a);
		expect(container.children[1]).toBe(b);
		expect(container.children[2]).toBe(c);
		expect(container.children.map((child) => child.props.value)).toEqual([1, 20, 30]);
		root.unmount();
	});

	it('replaces keyed hosts whose type or children a compact leaf no longer matches', () => {
		const container = createObjectContainer();
		const baseDriver = createObjectDriver();
		const root = createUniversalRoot(container, {
			...baseDriver,
			capabilities: { ...baseDriver.capabilities, compilerLeafProps: true },
		});
		const parent = universalPlan('object', {
			kind: 'host',
			type: 'node',
			bindings: [['value', 0]],
			children: [{ kind: 'host', type: 'child' }],
		});
		const node = universalPlan('object', { kind: 'host', type: 'node', bindings: [['value', 0]] });
		const other = universalPlan('object', {
			kind: 'host',
			type: 'other',
			bindings: [['value', 0]],
		});
		const Scene = defineUniversalComponent(
			'object',
			(props: { plan: typeof node; compact: boolean; value: number }) =>
				props.compact
					? universalFor(
							['a', 'b'],
							(name) => name,
							() => universalValue(props.plan, [props.value]),
							null,
							true,
							true,
						)
					: universalList(['a', 'b'], (name) =>
							universalKey(name, universalValue(props.plan, [props.value])),
						),
		);
		const hosts = () =>
			container.children.map((child) => [child.type, child.props.value, child.children.length]);

		root.render(Scene, { plan: parent, compact: false, value: 1 });
		expect(hosts()).toEqual([
			['node', 1, 1],
			['node', 1, 1],
		]);
		root.render(Scene, { plan: node, compact: true, value: 2 });
		expect(hosts()).toEqual([
			['node', 2, 0],
			['node', 2, 0],
		]);
		root.render(Scene, { plan: other, compact: true, value: 3 });
		expect(hosts()).toEqual([
			['other', 3, 0],
			['other', 3, 0],
		]);
		root.unmount();
	});

	it('preserves lazy keyed-loop evaluation when eliding item owners', () => {
		const source = `
			export function Scene({items}) @{
				@for (const item of items; key item.id) {
					<node name={item.name} />
				}
			}
		`;
		let output = compile(source, '/src/LazyPureList.object.tsrx', {
			renderer,
			hmr: false,
		}).code;
		expect(output).toMatch(/,\s*null,\s*true,\s*true,\s*void 0,\s*\w+\s*\)/);
		output = output.replace(
			/import\s*\{([^}]*)\}\s*from\s*["']octane\/universal["'];/g,
			(_match, specifiers: string) =>
				`const {${specifiers.replace(/\s+as\s+/g, ': ')}} = __universal;`,
		);
		output = output.replace('export const Scene =', 'const Scene =');

		const timing: string[] = [];
		const runtime = {
			...UniversalRuntime,
			universalFor: (...args: unknown[]) => {
				timing.push('descriptor:start');
				const descriptor = (UniversalRuntime.universalFor as any)(...args);
				timing.push('descriptor:end');
				return descriptor;
			},
		};
		const LazyPureList = new Function('__universal', `${output}\nreturn Scene;`)(runtime) as (
			props: unknown,
		) => unknown;
		const items = {
			*[Symbol.iterator]() {
				timing.push('iterate');
				yield {
					get id() {
						timing.push('key:a');
						return 'a';
					},
					get name() {
						timing.push('prop:a');
						return 'A';
					},
				};
				yield {
					get id() {
						timing.push('key:b');
						return 'b';
					},
					get name() {
						timing.push('prop:b');
						return 'B';
					},
				};
			},
		};
		const props = {
			get items() {
				timing.push('source');
				return items;
			},
		};
		const { container, root } = objectRoot();

		root.render(LazyPureList as any, props);

		expect(timing).toEqual([
			'source',
			'descriptor:start',
			'descriptor:end',
			'iterate',
			'key:a',
			'prop:a',
			'key:b',
			'prop:b',
		]);
		expect(container.children.map((child) => child.props.name)).toEqual(['A', 'B']);
		root.unmount();
	});

	it('keeps scoped keyed loops when item ownership may be observable', () => {
		const cases = [
			{
				label: 'item setup and hooks',
				source: `import { useState } from 'octane';
					export function Scene({items}) @{
						@for (const item of items; key item.id) {
							const [value] = useState(item.value);
							<node value={value} />
						}
					}`,
			},
			{
				label: 'component children',
				source: `function Child({value}) @{ <node value={value} /> }
					export function Scene({items}) @{
						@for (const item of items; key item.id) { <Child value={item.value} /> }
					}`,
			},
			{
				label: 'refs',
				source: `export function Scene({items, hostRef}) @{
						@for (const item of items; key item.id) { <node ref={hostRef} /> }
					}`,
			},
			{
				label: 'events',
				source: `export function Scene({items, select}) @{
						@for (const item of items; key item.id) { <node onClick={() => select(item.id)} /> }
					}`,
			},
			{
				label: 'local callbacks',
				source: `export function Scene({items, attach}) @{
						@for (const item of items; key item.id) { <node attach={attach} /> }
					}`,
			},
			{
				label: 'spreads',
				source: `export function Scene({items, host}) @{
						@for (const item of items; key item.id) { <node {...host} /> }
					}`,
			},
			{
				label: 'host children',
				source: `export function Scene({items}) @{
						@for (const item of items; key item.id) { <node><leaf /></node> }
					}`,
			},
			{
				label: 'impure props',
				source: `export function Scene({items, read}) @{
						@for (const item of items; key item.id) { <node value={read(item)} /> }
					}`,
			},
		];

		for (const example of cases) {
			const output = compile(example.source, `/src/${example.label}.object.tsrx`, {
				renderer,
				hmr: false,
			}).code;
			expect(output, example.label).toContain('__octaneUniversalFor(');
			expect(output, example.label).not.toMatch(/,\s*null,\s*true\s*\)/);
		}
	});

	it('lowers nested components, dynamic JSX values, and ordered spreads without a DOM deopt', () => {
		const source = `
			import { Imported as Alias } from './Imported.object.tsrx';
			const Library = { Child: Alias };
			const Local = ({value, children}) => <node value={value}>{children}</node>;
			export function Scene({Current, before, after, ok}) {
				if (!ok) return null;
				return <scene {...before} tone="warm" {...after} tone="final">
					<Local value={1}><leaf /></Local>
					<Alias value={2} />
					<Library.Child value={3} />
					<{Current} value={4} />
					{ok ? <active /> : <inactive />}
				</scene>;
			}
		`;
		const output = compile(source, '/src/Scene.object.tsrx', {
			renderer,
			hmr: false,
		});

		expect(output.code).toContain('universalComponent as __octaneUniversalComponent');
		expect(output.code).toContain('universalProps as __octaneUniversalProps');
		expect(hasUniversalPropEntry(output.code, 'spread', '', 'before')).toBe(true);
		expect(hasUniversalPropEntry(output.code, 'set', 'tone', 'warm')).toBe(true);
		expect(hasUniversalPropEntry(output.code, 'spread', '', 'after')).toBe(true);
		expect(hasUniversalPropEntry(output.code, 'set', 'tone', 'final')).toBe(true);
		const componentCalls =
			callsByImportedName(output.code, 'octane/universal').get('universalComponent') ?? [];
		expect(
			componentCalls.some(
				(call) =>
					call.arguments[1]?.type === 'MemberExpression' &&
					call.arguments[1].object?.name === 'Library' &&
					call.arguments[1].property?.name === 'Child',
			),
		).toBe(true);
		expect(
			componentCalls.some(
				(call) => call.arguments[1]?.type === 'Identifier' && call.arguments[1].name === 'Current',
			),
		).toBe(true);
		expect(output.code).not.toMatch(/<[A-Za-z{]/);
		expect(output.map.sourcesContent).toEqual([source]);
		expect(output.map.sources).toEqual(['Scene.object.tsrx']);
	});

	it('capability-gates className aliasing to renderer host props', () => {
		const source = `
			function Child({ className }) { return <leaf received={className} />; }
			export function Scene({ middle, last }) {
				return <scene>
					<node className="first" {...middle} class="after" className={last} />
					<Child className="component-value" />
				</scene>;
			}
		`;
		const ordinary = compile(source, '/src/ClassAliases.object.tsrx', {
			renderer,
			hmr: false,
		}).code;
		const aliased = compile(source, '/src/ClassAliases.object.tsrx', {
			renderer: { ...renderer, capabilities: ['class-name-alias'] },
			hmr: false,
		}).code;

		expect(hasUniversalPropEntry(ordinary, 'set', 'className', 'first')).toBe(true);
		expect(hasUniversalPropEntry(ordinary, 'set', 'class', 'after')).toBe(true);
		expect(
			(callsByImportedName(ordinary, 'octane/universal').get('universalProps') ?? []).some(
				(call) => call.arguments[2]?.value === true,
			),
		).toBe(false);
		expect(hasUniversalPropEntry(aliased, 'set', 'class', 'first')).toBe(true);
		expect(hasUniversalPropEntry(aliased, 'spread', '', 'middle')).toBe(true);
		expect(hasUniversalPropEntry(aliased, 'set', 'class', 'last')).toBe(true);
		expect(
			(callsByImportedName(aliased, 'octane/universal').get('universalProps') ?? []).some(
				(call) => call.arguments[2]?.value === true,
			),
		).toBe(true);
		expect(hasUniversalPropEntry(aliased, 'set', 'className', 'component-value')).toBe(true);
	});

	it('copies __proto__ as own prop data without polluting universal props', () => {
		const marker = Symbol('spread-marker');
		const spread = JSON.parse(
			'{"className":"spread-class","__proto__":{"id":"forged","class":"owned"}}',
		) as Record<PropertyKey, unknown>;
		Object.defineProperty(spread, marker, {
			enumerable: true,
			value: 'symbol-value',
		});

		for (const canonicalizeHostClass of [false, true]) {
			const props = universalProps(
				[
					['set', 'before', 1],
					['spread', spread],
					['set', 'after', 2],
				],
				undefined,
				canonicalizeHostClass,
			).props as Readonly<Record<PropertyKey, unknown>>;

			expect(Object.getPrototypeOf(props)).toBe(Object.prototype);
			expect(Object.prototype.hasOwnProperty.call(props, '__proto__')).toBe(true);
			expect(props.__proto__).toEqual({ id: 'forged', class: 'owned' });
			expect(props.id).toBeUndefined();
			expect(props[marker]).toBe('symbol-value');
			if (canonicalizeHostClass) {
				expect(props.class).toBe('spread-class');
				expect(Object.prototype.hasOwnProperty.call(props, 'className')).toBe(false);
			} else {
				expect(props.className).toBe('spread-class');
			}
		}

		const direct = universalProps([['set', '__proto__', { direct: true }]]).props as Readonly<
			Record<string, unknown>
		>;
		expect(Object.getPrototypeOf(direct)).toBe(Object.prototype);
		expect(direct.__proto__).toEqual({ direct: true });
	});

	it('lowers every universal directive and preserves explicit host keys in the prop program', () => {
		const source = `
			export function Scene({items, mode, host}) @{
				<scene key={mode} {...host}>
					@if (mode === 'if') { <yes /> } @else { <no /> }
					@switch (mode) {
						@case 'one': { <one /> }
						@default: { <other /> }
					}
					@for (const item of items; key item.id) {
						<node key={item.id} value={item.value} />
					} @empty { <empty /> }
					@try { <ready /> } @pending { <pending /> } @catch (error) {
						<failed error={error} />
					}
				</scene>
			}
		`;
		const output = compile(source, '/src/Directives.object.tsrx', {
			renderer,
			hmr: false,
		}).code;

		expect(output).toContain('universalIf as __octaneUniversalIf');
		expect(output).toContain('universalSwitch as __octaneUniversalSwitch');
		expect(output).toContain('universalFor as __octaneUniversalFor');
		expect(output).toContain('universalTry as __octaneUniversalTry');
		expect(hasUniversalPropEntry(output, 'set', 'key', 'mode')).toBe(true);
		expect(hasUniversalPropEntry(output, 'spread', '', 'host')).toBe(true);
		expect(output).toContain('(item, __octaneUniversalIndex) => item.id');
		expect(output).not.toContain('"key":');
	});

	it.each([
		['a', 'a'],
		['b', 'b'],
		['c', 'c'],
		['z', 'fallback'],
	] as const)('renders the %s arm of an @if/@else if/@else chain', (mode, expected) => {
		// An `@else if` arm parses to an IfStatement alternate, not a
		// JSXIfExpression. The else thunk must return the chained universalIf
		// value; dropping it renders an empty range for every arm but the first.
		const source = `
			export function Scene({mode}) @{
				<scene>
					@if (mode === 'a') { <leaf value="a" /> }
					@else if (mode === 'b') { <leaf value="b" /> }
					@else if (mode === 'c') { <leaf value="c" /> }
					@else { <leaf value="fallback" /> }
				</scene>
			}
		`;
		const module = evaluateUniversalHmrModule(
			compile(source, '/src/ElseIf.object.tsrx', { renderer, hmr: false }).code,
			{ data: {}, dispose() {}, accept() {}, invalidate() {} },
		);
		const { root, container } = objectRoot();
		try {
			root.render(module.Scene, { mode });
			expect(container.children[0].children.map((child) => child.props.value)).toEqual([expected]);
		} finally {
			root.unmount();
		}
	});

	it.each([
		['x', 'p', 'x'],
		['y', 'p', 'y-p'],
		['y', 'q', 'y-q'],
		['y', 'z', null],
		['w', 'p', 'fallback'],
	] as const)(
		'renders the %s/%s arm of an @else if chain nested in an @else if arm',
		(outer, inner, expected) => {
			const source = `
				export function Scene({outer, inner}) @{
					<scene>
						@if (outer === 'x') { <leaf value="x" /> }
						@else if (outer === 'y') {
							@if (inner === 'p') { <leaf value="y-p" /> }
							@else if (inner === 'q') { <leaf value="y-q" /> }
						}
						@else { <leaf value="fallback" /> }
					</scene>
				}
			`;
			const module = evaluateUniversalHmrModule(
				compile(source, '/src/NestedElseIf.object.tsrx', { renderer, hmr: false }).code,
				{ data: {}, dispose() {}, accept() {}, invalidate() {} },
			);
			const { root, container } = objectRoot();
			try {
				root.render(module.Scene, { outer, inner });
				const values = container.children[0].children.map((child) => child.props.value);
				expect(values).toEqual(expected === null ? [] : [expected]);
			} finally {
				root.unmount();
			}
		},
	);

	it('keeps HMR, profiling, and parallel-use planning on universal components', () => {
		const source = `
			import { use } from 'octane';
			export function Scene({loadA, loadB}) {
				const a = use(loadA());
				const b = use(loadB());
				return <scene a={a} b={b} />;
			}
		`;
		const output = compile(source, '/src/Profiled.object.tsrx', {
			renderer,
			hmr: true,
			profile: true,
		}).code;

		expect(output).toContain('hmrUniversalComponent as __octaneUniversalHmr');
		expect(output).toContain('UNIVERSAL_HMR as __octaneUniversalHmrSymbol');
		expect(output).toContain('__profileComponent as __octaneProfileComponent');
		expect(output).toContain('useBatch as _$useBatch');
		expect(output).toContain('_$useBatch([__pu$0, __pu$1])');
		expect(output).toContain('_$markWarm(');
		expect(output).toContain('import.meta.hot.accept');
		expect(inspectProfileOutput(output).hooks.map(({ metadata }) => metadata)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					componentId: '/src/Profiled.object.tsrx#Scene@3:10',
					line: 4,
					column: 14,
				}),
				expect.objectContaining({
					componentId: '/src/Profiled.object.tsrx#Scene@3:10',
					line: 5,
					column: 14,
				}),
			]),
		);
	});

	it.each([
		['Vite shorthand', 'vite', 'tsrx', undefined],
		['Vite JSX', true, 'tsx', undefined],
		['webpack shorthand', 'webpack', 'tsrx', undefined],
		['webpack JSX', 'webpack', 'tsx', undefined],
		['Vite addition of constructor', 'vite', 'tsrx', 'constructor'],
		['Vite addition of __proto__', 'vite', 'tsrx', '__proto__'],
		['Vite addition of toString', 'vite', 'tsrx', 'toString'],
	] as const)(
		'refreshes mounted and newly imported universal components across repeated %s updates',
		async (_label, hmr, extension, addedExport) => {
			const hotData: Record<string, unknown> = {};
			let dispose: HmrDispose[] = [];
			let accept: HmrAccept[] = [];
			const invalidate = vi.fn();
			const evaluate = (
				version: number,
				data: Record<string, unknown> | undefined,
				defaultName = 'Default',
			) => {
				const component = (name: string) => {
					const output = `<scene version={${version}} count={count} increment={() => setCount(count + 1)} />`;
					const setup = 'const [count, setCount] = useState(0);';
					return extension === 'tsrx'
						? `function ${name}() @{ ${setup} ${output} }`
						: `function ${name}() { ${setup} return ${output}; }`;
				};
				const added =
					version > 1 && addedExport !== undefined ? `\nexport ${component(addedExport)}` : '';
				const source = `import { useState } from 'octane';\nexport ${component('Named')}\nexport default ${component(defaultName)}${added}`;
				const output = compile(source, `/src/HotData.object.${extension}`, { renderer, hmr }).code;
				const hot = {
					data,
					dispose(callback: HmrDispose) {
						// Vite replaces a module's dispose handler; webpack accumulates them.
						if (hmr === 'webpack') dispose.push(callback);
						else dispose = [callback];
					},
					accept(callback: HmrAccept = () => {}) {
						accept.push(callback);
					},
					invalidate,
				};
				return evaluateUniversalHmrModule(output, hot);
			};
			const update = async (version: number, defaultName = 'Default') => {
				const previousAccept = accept;
				const data = hmr === 'webpack' ? {} : hotData;
				for (const callback of dispose) callback(data);
				dispose = [];
				accept = [];
				const next = evaluate(version, data, defaultName);
				if (hmr !== 'webpack') {
					for (const callback of previousAccept) callback(next);
				}
				await Promise.resolve();
				return next;
			};
			const first = evaluate(1, hmr === 'webpack' ? undefined : hotData);
			const mounted = ['Named', 'default'].map((name) => {
				const result = objectRoot();
				result.root.render(first[name], undefined);
				return result;
			});
			const laterExports = [
				'Named',
				'default',
				...(addedExport === undefined ? [] : [addedExport]),
			];
			const later = laterExports.map(() => objectRoot());
			try {
				for (const { container } of mounted) {
					expect(container.children[0].props).toMatchObject({ version: 1, count: 0 });
					(container.children[0].props.increment as () => void)();
				}
				await Promise.resolve();
				const second = await update(2);
				for (const { container } of mounted) {
					expect(container.children[0].props).toMatchObject({ version: 2, count: 1 });
				}
				for (const [index, name] of laterExports.entries()) {
					later[index].root.render(second[name], undefined);
					expect(later[index].container.children[0].props).toMatchObject({ version: 2, count: 0 });
				}
				await update(3);
				for (const { container } of mounted) {
					expect(container.children[0].props).toMatchObject({ version: 3, count: 1 });
					(container.children[0].props.increment as () => void)();
				}
				for (const { container } of later) {
					expect(container.children[0].props).toMatchObject({ version: 3, count: 0 });
				}
				await Promise.resolve();
				for (const { container } of mounted) {
					expect(container.children[0].props.count).toBe(2);
				}
				await update(4, 'RenamedDefault');
				for (const { container } of [...mounted, ...later]) {
					expect(container.children[0].props.version).toBe(4);
				}
				for (const { root } of [...mounted, ...later]) root.unmount();
				await update(5, 'RenamedDefault');
				for (const { container } of [...mounted, ...later]) expect(container.children).toEqual([]);
				expect(invalidate).not.toHaveBeenCalled();
			} finally {
				for (const { root } of [...mounted, ...later]) root.unmount();
			}
		},
	);

	it.each([
		['Named', 'export default function Default() @{ <scene version={2} /> }'],
		['default', 'export function Named() @{ <scene version={2} /> }'],
	] as const)(
		'invalidates a Vite update that removes the %s universal export',
		(exportName, source) => {
			let accept: HmrAccept[] = [];
			const hot: HmrContext = {
				data: {},
				dispose() {},
				accept(callback = () => {}) {
					accept.push(callback);
				},
				invalidate: vi.fn(),
			};
			const evaluate = (source: string) =>
				evaluateUniversalHmrModule(
					compile(source, '/src/RemovedBoundary.object.tsrx', { renderer, hmr: true }).code,
					hot,
				);
			const first = evaluate(`
export function Named() @{ <scene version={1} /> }
export default function Default() @{ <scene version={1} /> }`);
			const { root, container } = objectRoot();
			root.render(first[exportName], undefined);
			try {
				expect(container.children[0].props.version).toBe(1);
				const previousAccept = accept;
				accept = [];
				const next = evaluate(source);
				for (const callback of previousAccept) callback(next);
				expect(hot.invalidate).toHaveBeenCalled();
			} finally {
				root.unmount();
			}
		},
	);

	// Importers keep the bindings of the evaluation they linked against, so a
	// value exported beside hot-updated components must propagate the update.
	// The region case clones a local hook into a generated export, which is
	// neither a value importers read nor stable across evaluations.
	it.each(['universal', 'dom'] as const)(
		'propagates an update to the importers of a value exported beside %s-owned components',
		async (owner) => {
			const bridge = '@test/hmr-value-bridge';
			const config = normalizeRendererConfig({
				registry: { object: { module: 'octane/universal', text: 'host' } },
				boundaries: {
					[bridge]: {
						Canvas: { ownerRenderer: 'dom', childRenderer: 'object', prop: 'children' },
					},
				},
			});
			const domRuntime = await import('../src/index.js');
			const internalClient = await import('../src/internal/client.js');
			const modules =
				owner === 'universal'
					? undefined
					: {
							octane: domRuntime,
							'octane/internal/client': internalClient,
							'octane/universal': UniversalRuntime,
							[bridge]: { Canvas: UniversalRuntime.createUniversalHostBoundary('object') },
						};
			const evaluate = (
				label: string,
				exported: boolean,
				hmr: 'vite' | 'webpack',
				hot: HmrContext,
			) => {
				const value = `${exported ? 'export ' : ''}const label = '${label}';`;
				const output =
					owner === 'universal'
						? compile(
								`interface Props { label: string }\nexport { Props };\n${value}\nexport function Scene() @{ <scene label={label} /> }`,
								'/src/Values.object.tsrx',
								{ renderer, hmr },
							).code
						: compile(
								`import { Canvas } from '${bridge}';\n${value}\nfunction useLabel() { return label; }\nfunction Scene() @{ <scene label={useLabel()} /> }\nexport function App() @{ <main><Canvas><Scene /></Canvas></main> }`,
								'/src/Values.tsrx',
								{ hmr, rendererBoundaries: config.boundaries, rendererRegistry: config.registry },
							).code;
				return evaluateUniversalHmrModule(output, hot, modules);
			};

			// Vite hands the previous evaluation's callbacks the next namespace.
			let accept: HmrAccept[] = [];
			const vite: HmrContext = {
				data: {},
				dispose() {},
				accept(callback = () => {}) {
					accept.push(callback);
				},
				invalidate: vi.fn(),
			};
			const update = (label: string) => {
				const previousAccept = accept;
				accept = [];
				const next = evaluate(label, true, 'vite', vite);
				for (const callback of previousAccept) callback(next);
			};
			update('v1');
			update('v1');
			expect(vite.invalidate).not.toHaveBeenCalled();
			update('v2');
			expect(vite.invalidate).toHaveBeenCalled();

			// A webpack replacement cannot see what its importers last read.
			const accepts = (exported: boolean) => {
				let accepted = false;
				evaluate('v1', exported, 'webpack', {
					data: undefined,
					dispose() {},
					accept() {
						accepted = true;
					},
					invalidate: vi.fn(),
				});
				return accepted;
			};
			expect(accepts(true)).toBe(false);
			expect(accepts(false)).toBe(true);
		},
	);

	// `export default (function Counter() @{…})` binds `Counter` only inside the
	// component, so the rest of the module may bind or read `Counter` on its own.
	// The component still renders itself by that name and hot-updates as
	// `default`, and module code keeps seeing what it saw before compilation.
	it.each([
		['a module binding of its name', false, `const Counter = 'module binding';`, 'module binding'],
		['a module binding of its name', 'vite', `const Counter = 'module binding';`, 'module binding'],
		[
			'a module binding of its name',
			'webpack',
			`const Counter = 'module binding';`,
			'module binding',
		],
		['an unbound module read of its name', false, '', 'undefined'],
		['an unbound module read of its name', 'vite', '', 'undefined'],
	] as const)(
		'keeps a named default component expression apart from %s (hmr: %s)',
		async (_label, hmr, prelude, outer) => {
			const source = (version: number) => `${prelude}
export const outer = () => (typeof Counter === 'string' ? Counter : typeof Counter);
export default (function Counter({ depth }) @{
	<node depth={depth} version={${version}}>
		@if (depth > 0) {
			<Counter depth={depth - 1} />
		}
	</node>
})`;
			const hotData: Record<string, unknown> = {};
			let dispose: HmrDispose[] = [];
			let accept: HmrAccept[] = [];
			const evaluate = (version: number, data: Record<string, unknown> | undefined) =>
				evaluateUniversalHmrModule(
					compile(source(version), '/src/NamedDefault.object.tsrx', { renderer, hmr }).code,
					{
						data,
						dispose(callback) {
							dispose.push(callback);
						},
						accept(callback = () => {}) {
							accept.push(callback);
						},
						invalidate: vi.fn(),
					},
				);
			const levels = (container: ReturnType<typeof objectRoot>['container']) => {
				const output: unknown[][] = [];
				for (let node = container.children[0]; node; node = node.children[0]) {
					output.push([node.props.depth, node.props.version]);
				}
				return output;
			};
			const first = evaluate(1, hmr === 'webpack' ? undefined : hotData);
			expect(first.outer()).toBe(outer);
			const { root, container } = objectRoot();
			try {
				root.render(first.default, { depth: 2 });
				expect(levels(container)).toEqual([
					[2, 1],
					[1, 1],
					[0, 1],
				]);
				if (hmr === false) return;
				const data = hmr === 'webpack' ? {} : hotData;
				const previousAccept = accept;
				for (const callback of dispose) callback(data);
				dispose = [];
				accept = [];
				const next = evaluate(2, data);
				for (const callback of previousAccept) callback(next);
				await Promise.resolve();
				expect(next.outer()).toBe(outer);
				expect(levels(container)).toEqual([
					[2, 2],
					[1, 2],
					[0, 2],
				]);
			} finally {
				root.unmount();
			}
		},
	);

	it('keeps mounted universal output when Vite reports a failed module evaluation', () => {
		let accept: HmrAccept = () => {};
		const hot: HmrContext = {
			data: {},
			dispose() {},
			accept(callback = () => {}) {
				accept = callback;
			},
			invalidate: vi.fn(),
		};
		const module = evaluateUniversalHmrModule(
			compile(
				'export function Scene() @{ <scene version={1} /> }',
				'/src/FailedUpdate.object.tsrx',
				{
					renderer,
					hmr: true,
				},
			).code,
			hot,
		);
		const { root, container } = objectRoot();
		root.render(module.Scene, undefined);
		try {
			accept(undefined);
			expect(container.children[0].props.version).toBe(1);
			expect(hot.invalidate).not.toHaveBeenCalled();
		} finally {
			root.unmount();
		}
	});

	// The owner and both regions each emit HMR scaffolding into one module, and
	// the owner and first region each own a thread site. That gives webpack's
	// owner and first region a readiness flag each, and gives Vite's single
	// dispose handler two units' thread cleanup to run.
	it.each(['vite', 'webpack'] as const)(
		'preserves thread cleanup across %s edits to mixed renderer modules',
		async (hmr) => {
			const domRuntime = await import('../src/index.js');
			const internalClient = await import('../src/internal/client.js');
			const definitions = new Map<string, (...args: any[]) => unknown>();
			let failRegistration = false;
			const bridgeModule = '@test/hmr-renderer-bridge';
			const config = normalizeRendererConfig({
				registry: {
					object: {
						module: 'octane/universal',
						text: 'host',
						capabilities: ['thread-functions'],
					},
				},
				boundaries: {
					[bridgeModule]: {
						Canvas: { ownerRenderer: 'dom', childRenderer: 'object', prop: 'children' },
						Html: { ownerRenderer: 'object', childRenderer: 'dom', prop: 'children' },
					},
				},
			});
			const modules = {
				octane: domRuntime,
				'octane/internal/client': internalClient,
				'octane/universal': {
					...UniversalRuntime,
					registerThreadFunction(
						_kind: string,
						id: string,
						implementation: (...args: any[]) => unknown,
					) {
						definitions.set(id, implementation);
						if (failRegistration) throw new Error('module initialization failed');
					},
					unregisterThreadFunction(_kind: string, id: string) {
						definitions.delete(id);
					},
				},
				[bridgeModule]: {
					Canvas: UniversalRuntime.createUniversalHostBoundary('object'),
					Html: defineUniversalComponent('object', () => null),
				},
			};
			const data: Record<string, unknown> = {};
			let dispose: HmrDispose[] = [];
			let accept: HmrAccept[] = [];
			const hot: HmrContext = {
				data,
				// Vite keeps one dispose handler per module; webpack runs every one.
				dispose(callback) {
					dispose = hmr === 'vite' ? [callback] : [...dispose, callback];
				},
				accept(callback = () => {}) {
					accept.push(callback);
				},
				invalidate: vi.fn(),
			};
			const disposeModule = () => {
				for (const callback of dispose) callback(data);
				dispose = [];
			};
			const evaluate = (version: number, fail = false) => {
				failRegistration = fail;
				const source = `
import { Canvas, Html } from '${bridgeModule}';
export function App() @{
  <group main-thread:bindtap={() => { 'main thread'; return ${version}; }}>
    <Html>
      <main data-version={${version}}>
        <Canvas><scene main-thread:bindtap={() => { 'main thread'; return ${version}; }} /></Canvas>
        <Canvas><scene version={${version}} /></Canvas>
      </main>
    </Html>
  </group>
}`;
				const output = compile(source, '/src/MixedHmr.object.tsrx', {
					hmr,
					renderer: { ...renderer, capabilities: ['thread-functions'] },
					rendererBoundaries: config.boundaries,
					rendererRegistry: config.registry,
					universalRuntime: { runtime: 'object', thread: 'main-thread' },
				}).code;
				return evaluateUniversalHmrModule(output, hot, modules);
			};
			let previousAccept: HmrAccept[] = [];
			for (const version of [1, 2]) {
				accept = [];
				const module = evaluate(version);
				for (const callback of previousAccept) callback(module);
				expect(
					[...definitions.values()].map((implementation) => implementation([], undefined, [])),
				).toEqual([version, version]);
				disposeModule();
				expect(definitions.size).toBe(0);
				previousAccept = accept;
			}
			expect(() => evaluate(3, true)).toThrow('module initialization failed');
			expect(
				[...definitions.values()].map((implementation) => implementation([], undefined, [])),
			).toEqual([3]);
			disposeModule();
			expect(definitions.size).toBe(0);
		},
	);

	it('warms adjacent universal component trees from a parent with no use()', async () => {
		const source = `
			import { use } from 'octane';
			function LeftLeaf({load, token}) @{
				const value = use(load('left-leaf', token));
				<leaf value={value} />
			}
			function Left({load, token}) @{
				const value = use(load('left', token));
				<left value={value}><LeftLeaf load={load} token={token} /></left>
			}
			function RightLeaf({load, token}) @{
				const value = use(load('right-leaf', token));
				<leaf value={value} />
			}
			function Right({load, token}) @{
				const value = use(load('right', token));
				<right value={value}><RightLeaf load={load} token={token} /></right>
			}
			export function Scene({load, token}) @{
				<scene><Left load={load} token={token} /><Right load={load} token={token} /></scene>
			}
		`;
		let output = compile(source, '/src/Async.object.tsrx', {
			renderer,
			hmr: false,
		}).code;
		output = output.replace(
			/import\s*\{([^}]*)\}\s*from\s*["']octane\/universal["'];/g,
			(_match, specifiers: string) =>
				`const {${specifiers.replace(/\s+as\s+/g, ': ')}} = __universal;`,
		);
		output = output.replace('export const Scene =', 'const Scene =');
		const Scene = new Function('__universal', `${output}\nreturn Scene;`)(UniversalRuntime) as (
			props: unknown,
		) => unknown;

		const calls: string[] = [];
		const jobs = new Map<string, { promise: Promise<string>; resolve: (value: string) => void }>();
		const load = (resource: string, token: number) => {
			const key = `${resource}:${token}`;
			calls.push(key);
			let resolve!: (value: string) => void;
			const promise = new Promise<string>((done) => {
				resolve = done;
			});
			jobs.set(key, { promise, resolve });
			return promise;
		};
		const expected = ['left-leaf:0', 'left:0', 'right-leaf:0', 'right:0'];
		const { container, root } = objectRoot();
		const settleRound = async (keys: string[]) => {
			for (const key of keys) jobs.get(key)!.resolve(key);
			await Promise.all(keys.map((key) => jobs.get(key)!.promise));
			await Promise.resolve();
			await Promise.resolve();
		};

		const suspended = root.render(Scene as any, { load, token: 0 });
		expect(suspended.status).toBe('suspended');
		expect([...calls].sort()).toEqual(expected);

		await settleRound(expected);

		const scene = container.children[0];
		expect(scene.children.map((child) => [child.type, child.props.value])).toEqual([
			['left', 'left:0'],
			['right', 'right:0'],
		]);
		expect(scene.children.map((child) => child.children[0].props.value)).toEqual([
			'left-leaf:0',
			'right-leaf:0',
		]);
		expect([...calls].sort()).toEqual(expected);

		const tokenOne = ['left-leaf:1', 'left:1', 'right-leaf:1', 'right:1'];
		expect(root.render(Scene as any, { load, token: 1 }).status).toBe('suspended');
		expect(calls.slice(4).sort()).toEqual(tokenOne);
		await settleRound(tokenOne);

		expect(root.render(Scene as any, { load, token: 0 }).status).toBe('suspended');
		// A fresh render may return to old dependency values, but the previous
		// episode's consumed tombstones must not suppress adjacent warming.
		expect(calls.slice(8).sort()).toEqual(expected);
		await settleRound(expected);
		expect(calls).toHaveLength(12);
		root.unmount();
	});

	it('skips fulfilled siblings and warms repeated component occurrences independently', async () => {
		const source = `
			import { use } from 'octane';
			function Item({load, name, token}) @{
				const value = use(load(name, token));
				<item value={value} />
			}
			export function Scene({load, first, second, token}) @{
				<scene>
					<Item load={load} name={first} token={token} />
					<Item load={load} name={second} token={token} />
				</scene>
			}
		`;
		let output = compile(source, '/src/RepeatedAsync.object.tsrx', {
			renderer,
			hmr: false,
		}).code;
		output = output.replace(
			/import\s*\{([^}]*)\}\s*from\s*["']octane\/universal["'];/g,
			(_match, specifiers: string) =>
				`const {${specifiers.replace(/\s+as\s+/g, ': ')}} = __universal;`,
		);
		output = output.replace('export const Scene =', 'const Scene =');
		const Scene = new Function('__universal', `${output}\nreturn Scene;`)(UniversalRuntime) as (
			props: unknown,
		) => unknown;

		const calls: string[] = [];
		const jobs = new Map<
			string,
			Array<{ promise: Promise<string>; resolve: (v: string) => void }>
		>();
		const load = (name: string, token: number) => {
			const key = `${name}:${token}`;
			calls.push(key);
			if (key === 'stable:0') {
				return { status: 'fulfilled', value: 'STABLE', then() {} };
			}
			let resolve!: (value: string) => void;
			const promise = new Promise<string>((done) => {
				resolve = done;
			});
			const list = jobs.get(key);
			const job = { promise, resolve };
			if (list === undefined) jobs.set(key, [job]);
			else list.push(job);
			return promise;
		};
		const settle = async (key: string) => {
			const list = jobs.get(key)!;
			for (const job of list) job.resolve(key);
			await Promise.all(list.map((job) => job.promise));
			await Promise.resolve();
			await Promise.resolve();
		};
		const { container, root } = objectRoot();

		expect(
			root.render(Scene as any, {
				load,
				first: 'stable',
				second: 'changing',
				token: 0,
			}).status,
		).toBe('suspended');
		// The second item suspended after the stable item completed. Its ancestor
		// plan must not invoke the stable loader a second time.
		expect(calls).toEqual(['stable:0', 'changing:0']);
		await settle('changing:0');

		expect(
			root.render(Scene as any, {
				load,
				first: 'same',
				second: 'same',
				token: 1,
			}).status,
		).toBe('suspended');
		expect(calls.slice(2)).toEqual(['same:1', 'same:1']);
		await settle('same:1');
		expect(container.children[0].children.map((child) => child.props.value)).toEqual([
			'same:1',
			'same:1',
		]);
		expect(calls).toHaveLength(4);
		root.unmount();
	});

	it('preserves distinct results across more than 64 same-dependency component occurrences', async () => {
		const occurrenceCount = 65;
		const items = Array.from({ length: occurrenceCount }, () => '<Item load={load} />').join('');
		const source = `
			import { use } from 'octane';
			function Item({load}) @{
				const value = use(load('same'));
				<item value={value} />
			}
			export function Scene({load}) @{
				<scene>${items}</scene>
			}
		`;
		let output = compile(source, '/src/ManyRepeatedAsync.object.tsrx', {
			renderer,
			hmr: false,
		}).code;
		output = output.replace(
			/import\s*\{([^}]*)\}\s*from\s*["']octane\/universal["'];/g,
			(_match, specifiers: string) =>
				`const {${specifiers.replace(/\s+as\s+/g, ': ')}} = __universal;`,
		);
		output = output.replace('export const Scene =', 'const Scene =');
		const Scene = new Function('__universal', `${output}\nreturn Scene;`)(UniversalRuntime) as (
			props: unknown,
		) => unknown;

		const calls: string[] = [];
		const jobs: Array<{ promise: Promise<string>; resolve: (value: string) => void }> = [];
		const load = (key: string) => {
			calls.push(key);
			let resolve!: (value: string) => void;
			const promise = new Promise<string>((done) => {
				resolve = done;
			});
			jobs.push({ promise, resolve });
			return promise;
		};
		const expected = Array.from(
			{ length: occurrenceCount },
			(_, index) => `VALUE-${index.toString().padStart(3, '0')}`,
		);
		const { container, root } = objectRoot();

		expect(root.render(Scene as any, { load }).status).toBe('suspended');
		// All occurrences start in the first attempt, before any promise settles.
		expect(calls).toHaveLength(occurrenceCount);
		expect(calls.every((key) => key === 'same')).toBe(true);
		expect(jobs).toHaveLength(occurrenceCount);

		for (let index = occurrenceCount - 1; index >= 0; index--) {
			jobs[index].resolve(expected[index]);
		}
		await Promise.all(jobs.map((job) => job.promise));
		await Promise.resolve();
		await Promise.resolve();

		expect(container.children[0].children.map((child) => child.props.value)).toEqual(expected);
		expect(calls).toHaveLength(occurrenceCount);
		root.unmount();
	});

	it('preserves nested function hoisting and executes supported universal useId hooks', () => {
		const source = `import { useId } from 'octane';
			export function Parent({show}) {
				if (show) return <Child />;
				function Child() {
					const id = useId();
					return <node id={id} />;
				}
				return null;
			}`;
		let output = compile(source, '/src/Hoisted.object.tsrx', {
			renderer,
			hmr: false,
		}).code;
		output = output.replace(
			/import\s*\{([^}]*)\}\s*from\s*["']octane\/universal["'];/g,
			(_match, specifiers: string) =>
				`const {${specifiers.replace(/\s+as\s+/g, ': ')}} = __universal;`,
		);
		output = output.replace('export const Parent =', 'const Parent =');
		const Parent = new Function('__universal', `${output}\nreturn Parent;`)(
			UniversalRuntime,
		) as (props: { show: boolean }) => unknown;
		const { container, root } = objectRoot();

		root.render(Parent as any, { show: true });
		const node = container.children[0];
		const id = node.props.id;
		expect(id).toMatch(/^:octane-u[0-9a-z]+:$/);
		root.unmount();
	});

	it('reuses useId allocations after errored, suspended, and explicitly aborted drafts', () => {
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'node',
			bindings: [['id', 0]],
		});
		const never = new Promise<never>(() => {});
		for (const discard of ['error', 'suspend', 'abort'] as const) {
			const { container, root } = objectRoot();
			const observed: string[] = [];
			const Component = defineUniversalComponent(
				'object',
				(props: { mode: 'ready' | typeof discard }) => {
					const id = UniversalRuntime.useId('transactional-id');
					observed.push(id);
					if (props.mode === 'error') throw new Error('discard id draft');
					if (props.mode === 'suspend') use(never);
					return universalValue(plan, [id]);
				},
			);

			if (discard === 'error') {
				expect(() => root.render(Component, { mode: discard })).toThrow('discard id draft');
			} else if (discard === 'suspend') {
				expect(root.render(Component, { mode: discard }).status).toBe('suspended');
			} else {
				const prepared = root.prepare(Component, { mode: 'ready' });
				expect(prepared.status).toBe('prepared');
				prepared.abort();
			}

			const discardedId = observed[0];
			root.render(Component, { mode: 'ready' });
			expect(container.children[0].props.id).toBe(discardedId);
			expect(observed.at(-1)).toBe(discardedId);
			root.unmount();
		}
	});

	it('reclaims useId allocations from discarded try arms before committing a fallback', () => {
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'fallback',
			bindings: [['id', 0]],
		});
		const never = new Promise<never>(() => {});
		for (const discard of ['error', 'suspend'] as const) {
			const { container, root } = objectRoot();
			let discardedId!: string;
			const Component = defineUniversalComponent('object', () =>
				universalTry(
					() => {
						discardedId = UniversalRuntime.useId('discarded-arm-id');
						if (discard === 'error') throw new Error('discard try arm');
						use(never);
					},
					() => universalValue(plan, [UniversalRuntime.useId('committed-pending-id')]),
					() => universalValue(plan, [UniversalRuntime.useId('committed-catch-id')]),
				),
			);

			root.render(Component, undefined);
			expect(container.children[0].props.id).toBe(discardedId);
			root.unmount();
		}
	});

	it('retargets lazy to the universal runtime', () => {
		const result = compile(
			`import { lazy as defer } from 'octane';
			 export const Scene = defer(() => import('./Scene.object.tsrx'));`,
			'/src/Lazy.object.tsrx',
			{ hmr: false, renderer },
		);

		expect(importedLocalName(result.code, 'octane/universal', 'lazy')).toBe('defer');
		expect(importedLocalName(result.code, 'octane', 'lazy')).toBeUndefined();
	});

	it('loads a universal component transactionally once and caches it across roots', async () => {
		const eagerPlan = universalPlan('object', { kind: 'host', type: 'eager' });
		const lazyPlan = universalPlan('object', {
			kind: 'host',
			type: 'lazy-card',
			bindings: [['label', 0]],
		});
		let resolve!: (module: {
			default: ReturnType<typeof defineUniversalComponent<{ label: string }>>;
		}) => void;
		const modulePromise = new Promise<{
			default: ReturnType<typeof defineUniversalComponent<{ label: string }>>;
		}>((done) => {
			resolve = done;
		});
		let loads = 0;
		const Loaded = defineUniversalComponent('object', (props: { label: string }) =>
			universalValue(lazyPlan, [props.label]),
		);
		const Lazy = UniversalRuntime.lazy(() => {
			loads++;
			return modulePromise;
		});
		const Parent = defineUniversalComponent('object', () => [
			universalValue(eagerPlan, []),
			UniversalRuntime.universalComponent('object', Lazy, { label: 'ready' }),
		]);
		const first = objectRoot();

		expect(first.root.render(Parent, undefined).status).toBe('suspended');
		expect(first.container.children).toEqual([]);
		expect(loads).toBe(1);

		resolve({ default: Loaded });
		await modulePromise;
		await Promise.resolve();
		await Promise.resolve();
		expect(first.container.children.map((child) => child.type)).toEqual(['eager', 'lazy-card']);
		expect(first.container.children[1].props.label).toBe('ready');

		const second = objectRoot();
		expect(second.root.render(Parent, undefined).status).toBe('committed');
		expect(second.container.children[1].props.label).toBe('ready');
		expect(loads).toBe(1);
		first.root.unmount();
		second.root.unmount();
	});

	it('applies live lazy defaults without replacing null or mutating supplied props', async () => {
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'lazy-defaults',
			bindings: [
				['label', 0],
				['nullable', 1],
				['extra', 2],
			],
		});
		const Loaded = defineUniversalComponent(
			'object',
			(props: { label?: string; nullable?: string | null; extra?: string; revision: number }) =>
				universalValue(plan, [props.label, props.nullable, props.extra]),
		);
		const component = Loaded as typeof Loaded & {
			defaultProps: { label: string; nullable: string; extra: string };
		};
		component.defaultProps = { label: 'first', nullable: 'unused', extra: 'first extra' };
		const Lazy = UniversalRuntime.lazy(() => Promise.resolve({ default: component }));
		const Parent = defineUniversalComponent('object', (props: any) =>
			UniversalRuntime.universalComponent('object', Lazy, props),
		);
		const first = Object.freeze({ label: undefined, nullable: null, revision: 0 });
		const { container, root } = objectRoot();

		expect(root.render(Parent, first).status).toBe('suspended');
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();
		expect(container.children[0].props).toMatchObject({
			label: 'first',
			nullable: null,
			extra: 'first extra',
		});
		expect(first).toEqual({ label: undefined, nullable: null, revision: 0 });

		component.defaultProps = { label: 'second', nullable: 'still unused', extra: 'second extra' };
		const second = Object.freeze({ label: undefined, nullable: null, revision: 1 });
		root.render(Parent, second);
		expect(container.children[0].props).toMatchObject({
			label: 'second',
			nullable: null,
			extra: 'second extra',
		});
		expect(second).toEqual({ label: undefined, nullable: null, revision: 1 });
		root.unmount();
	});

	it('composes memo comparators with resolved universal lazy components', async () => {
		const loadedPlan = universalPlan('object', {
			kind: 'host',
			type: 'lazy-card',
			bindings: [['label', 0]],
		});
		const Loaded = defineUniversalComponent('object', (props: { label: string }) =>
			universalValue(loadedPlan, [props.label]),
		);
		const Lazy = UniversalRuntime.lazy(() => Promise.resolve({ default: Loaded }));
		const Stable = UniversalRuntime.memo(Lazy, () => true);
		const Parent = defineUniversalComponent('object', (props: { label: string }) =>
			UniversalRuntime.universalComponent('object', Stable, props),
		);
		const { container, root } = objectRoot();

		expect(Stable).not.toBe(Lazy);
		expect(root.render(Parent, { label: 'A' }).status).toBe('suspended');
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();
		expect(container.children[0].props.label).toBe('A');

		root.render(Parent, { label: 'B' });
		expect(container.children[0].props.label).toBe('A');
		root.unmount();
	});

	it('caches universal lazy rejection and routes it through catch boundaries', async () => {
		const pendingPlan = universalPlan('object', { kind: 'host', type: 'pending' });
		const catchPlan = universalPlan('object', {
			kind: 'host',
			type: 'caught',
			bindings: [['message', 0]],
		});
		let reject!: (error: Error) => void;
		const modulePromise = new Promise<never>((_resolve, fail) => {
			reject = fail;
		});
		let loads = 0;
		const Lazy = UniversalRuntime.lazy(() => {
			loads++;
			return modulePromise;
		});
		const Boundary = defineUniversalComponent('object', () =>
			universalTry(
				() => UniversalRuntime.universalComponent('object', Lazy),
				() => universalValue(pendingPlan, []),
				(error) => universalValue(catchPlan, [(error as Error).message]),
			),
		);
		const first = objectRoot();
		first.root.render(Boundary, undefined);
		expect(first.container.children[0].type).toBe('pending');

		reject(new Error('chunk failed'));
		await modulePromise.catch(() => undefined);
		await Promise.resolve();
		await Promise.resolve();
		expect(first.container.children[0]).toMatchObject({
			type: 'caught',
			props: { message: 'chunk failed' },
		});

		const second = objectRoot();
		second.root.render(Boundary, undefined);
		expect(second.container.children[0].type).toBe('caught');
		expect(loads).toBe(1);
		first.root.unmount();
		second.root.unmount();
	});

	it('starts independent universal lazy loaders in one warm stratum', async () => {
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'lazy-chunk',
			bindings: [['name', 0]],
		});
		const jobs = new Map<string, (component: unknown) => void>();
		const calls: string[] = [];
		const makeLazy = (name: string) =>
			UniversalRuntime.lazy(
				() =>
					new Promise<any>((resolve) => {
						calls.push(name);
						jobs.set(name, resolve);
					}),
			);
		const Left = makeLazy('left');
		const Right = makeLazy('right');
		const Parent = defineUniversalComponent('object', () => {
			UniversalRuntime.useBatch([], () => {
				UniversalRuntime.warmChild(Left, { name: 'left' });
				UniversalRuntime.warmChild(Right, { name: 'right' });
			});
			return [
				UniversalRuntime.universalComponent('object', Left, { name: 'left' }),
				UniversalRuntime.universalComponent('object', Right, { name: 'right' }),
			];
		});
		const { container, root } = objectRoot();

		expect(root.render(Parent, undefined).status).toBe('suspended');
		expect(calls).toEqual(['left', 'right']);
		expect(container.children).toEqual([]);

		for (const name of ['left', 'right']) {
			jobs.get(name)!(defineUniversalComponent('object', () => universalValue(plan, [name])));
		}
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();
		expect(container.children.map((child) => child.props.name)).toEqual(['left', 'right']);
		expect(calls).toEqual(['left', 'right']);
		root.unmount();
	});

	it('capability-gates universal server serialization', () => {
		expect(() =>
			compile('export function Scene() @{ <scene/> }', '/src/Scene.object.tsrx', {
				mode: 'server',
				renderer,
			}),
		).toThrow(/serialization\/hydration capability/);
		expect(() =>
			compile(
				'export function Scene() @{ <Activity mode="hidden"><node /></Activity> }',
				'/src/Scene.object.tsrx',
				{ renderer },
			),
		).toThrow(/Activity requires an explicit renderer visibility capability/);
	});

	it('renders JSX passed as a component prop through the object driver', () => {
		// `card={<UniversalPropCard/>}` is a renderable value in the universal
		// model, not a DOM descriptor: the universal module exports no
		// `createScopedValue`/`createElementFromConfig`, so a bundle-time import
		// of the descriptor runtime is the reported failure. The hole in
		// UniversalPropHost must mount the same content the callee authored.
		const { container, root } = objectRoot();

		root.render(UniversalPropScene, { title: 'first' });
		expect(container.children[0]).toMatchObject({ type: 'frame' });
		expect(container.children[0].children[0]).toMatchObject({ type: 'label' });
		expect(container.children[0].children[0].children[0].props.value).toBe('first');

		root.render(UniversalPropScene, { title: 'second' });
		expect(container.children[0].children[0].children[0].props.value).toBe('second');
	});

	it.each([
		['a registry callback', `export const tabs = [{ id: 'home', render: () => <view /> }];`, 0],
		['an object callback', 'export const screen = { render: () => <view /> };', 0],
		['a registration callback', `registerScreen('settings', () => <view />);`, 0],
		['a chained callback', 'defineRoute(options).screen((props) => <view />);', 0],
		['a module value', 'const el = <view />;', 0],
		[
			'a factory declaration',
			'function makeScreen() { function Screen() { return <view /> } return Screen; }',
			1,
		],
		[
			'a factory arrow',
			'const makeScreen = () => { const Screen = () => <view />; return Screen; };',
			1,
		],
		['a test callback', `it('screen', () => { function Screen() { return <view /> } });`, 1],
		['a multi-declarator component', 'const Home = () => <view />, x = 1;', 1],
		[
			'a multi-declarator named export',
			'export const Home = (props) => (props.ok ? <view /> : null), x = 1;',
			1,
		],
		[
			'a multi-declarator rendered binding',
			'const Home = (props) => (props.ok ? <view /> : null), x = 1;\nexport function App() { return <Home ok /> }',
			2,
		],
	])('lowers JSX in %s without a DOM fallback (#2213)', (_name, source, components) => {
		const output = compile(source, '/src/Placement.object.tsrx', { renderer, hmr: false });
		expect(output.code).not.toMatch(/<[A-Za-z{]/);
		expect(output.code).toContain('universalValue as __octaneUniversalValue');
		// Callbacks stay ordinary functions; declared components are branded.
		expect(
			(callsByImportedName(output.code, 'octane/universal').get('defineUniversalComponent') ?? [])
				.length,
		).toBe(components);
	});

	it('renders JSX authored outside a component through the object driver', async () => {
		// #2213: module values, registry and registration callbacks, a factory's
		// nested component, and a multi-declarator component all lower like JSX
		// inside a component instead of rejecting the module.
		const { container, root } = objectRoot();

		root.render(ModuleJsxScene, { tone: 'warm' });
		const scene = container.children[0];
		expect(scene.children.map((child) => child.type)).toEqual([
			'banner',
			'tab',
			'screen',
			'counter',
			'badge',
			'footer',
			'label',
		]);
		expect(scene.children[1].props).toMatchObject({ id: 'home', tone: 'warm' });
		expect(scene.children[3].props).toMatchObject({ label: 'module', count: 0 });
		expect(scene.children[4].props.tone).toBe('bright');
		expect(scene.children[6].children[0].props.value).toBe('end');

		scene.children[3].props.increment();
		await Promise.resolve();
		expect(scene.children[3].props.count).toBe(1);

		root.render(ModuleJsxScene, { tone: 'cool' });
		expect(scene.children[1].props.tone).toBe('cool');
		expect(scene.children[3].props.count).toBe(1);
		root.unmount();
		expect(container.children).toEqual([]);
	});

	it('executes a compiler-produced static plan through the object driver', () => {
		const { container, root } = objectRoot();
		const log: string[] = [];
		const refValues: unknown[] = [];
		const hostRef = (value: unknown) => refValues.push(value);

		root.render(CompiledUniversalScene, {
			tone: 'warm',
			value: 1,
			label: 'first',
			log: (entry: string) => log.push(entry),
			hostRef,
		});
		expect(container.children[0]).toMatchObject({
			type: 'scene',
			props: { tone: 'warm' },
		});
		expect(container.children[0].children.map((child) => child.type)).toEqual(['node', 'label']);
		expect(container.children[0].children[1].children[0].props.value).toBe('first');
		expect(refValues).toEqual([container.children[0]]);
		expect(log).toEqual(['layout:first']);

		root.render(CompiledUniversalScene, {
			tone: 'cool',
			value: 2,
			label: 'second',
			log: (entry: string) => log.push(entry),
			hostRef,
		});
		expect(container.children[0].props.tone).toBe('cool');
		expect(container.children[0].children[0].props.value).toBe(2);
		expect(log).toEqual(['layout:first', 'cleanup:first', 'layout:second']);
		expect(container.commits).toHaveLength(2);

		const scene = container.children[0];
		root.unmount();
		expect(log).toEqual(['layout:first', 'cleanup:first', 'layout:second', 'cleanup:second']);
		expect(refValues.at(-1)).toBe(null);
		expect(scene.children).toEqual([]);
	});
});

describe('universal logical topology and transactions', () => {
	it('invalidates memoized universal wrappers when their HMR implementation changes', async () => {
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'node',
			bindings: [['value', 0]],
		});
		const implementation = (value: string) =>
			defineUniversalComponent('object', () => universalValue(plan, [value]));
		const Hot = UniversalRuntime.hmrUniversalComponent('object', implementation('A'));
		const Stable = UniversalRuntime.memo(Hot);
		const { container, root } = objectRoot();

		root.render(Stable, undefined);
		(Hot as any)[UniversalRuntime.UNIVERSAL_HMR].update(implementation('B'));
		await Promise.resolve();
		await Promise.resolve();

		expect(container.children[0].props.value).toBe('B');
		root.unmount();
	});

	it('preserves nested owner, hook, and host identity across equivalent HMR plans', async () => {
		const { container, root } = objectRoot();
		const childPlan = universalPlan('object', {
			kind: 'host',
			type: 'node',
			bindings: [['count', 0]],
		});
		let setCount!: (value: number) => void;
		const Child = defineUniversalComponent('object', () => {
			const [count, update] = useUniversalState(1, 'hmr-child-state');
			setCount = update;
			return universalValue(childPlan, [count]);
		});
		const createImplementation = () => {
			const parentPlan = universalPlan('object', {
				kind: 'if',
				conditionSlot: 0,
				then: {
					kind: 'component',
					renderer: 'object',
					component: Child,
				},
			});
			return defineUniversalComponent('object', () => universalValue(parentPlan, [true]));
		};
		const Parent = UniversalRuntime.hmrUniversalComponent('object', createImplementation());

		root.render(Parent, undefined);
		const host = container.children[0];
		setCount(5);
		await Promise.resolve();
		expect(host.props.count).toBe(5);

		(Parent as any)[UniversalRuntime.UNIVERSAL_HMR].update(createImplementation());
		await Promise.resolve();
		expect(container.children[0]).toBe(host);
		expect(host.props.count).toBe(5);
		root.unmount();
	});

	it('creates, updates, moves, inserts, and removes keyed ranges while preserving survivors', () => {
		const { container, root } = objectRoot();
		root.render(Scene, {
			items: [
				{ id: 'a', value: 1, label: 'A' },
				{ id: 'b', value: 2, label: 'B' },
			],
		});
		const scene = container.children[0];
		const aNode = scene.children[0];
		const aLabel = scene.children[1];
		const bNode = scene.children[2];
		expect(scene.children.map((child) => child.type)).toEqual(['node', 'label', 'node', 'label']);
		expect(container.commits).toHaveLength(1);

		root.render(Scene, {
			items: [
				{ id: 'b', value: 20, label: 'Bee' },
				{ id: 'a', value: 10, label: 'Aye' },
				{ id: 'c', value: 3, label: 'C' },
			],
		});
		expect(scene.children[0]).toBe(bNode);
		expect(scene.children[2]).toBe(aNode);
		expect(scene.children[3]).toBe(aLabel);
		expect(scene.children[0].props.value).toBe(20);
		expect(scene.children[1].children[0].props.value).toBe('Bee');
		expect(container.commits[1].commands.some((command) => command.op === 'move')).toBe(true);
		expect(container.commits[1].commands.some((command) => command.op === 'insert')).toBe(true);

		root.render(Scene, { items: [{ id: 'c', value: 30, label: 'See' }] });
		expect(scene.children).toHaveLength(2);
		expect(scene.children[0].props.value).toBe(30);
		expect(container.commits[2].commands.some((command) => command.op === 'remove')).toBe(true);
		expect(container.commits[2].commands.some((command) => command.op === 'destroy')).toBe(true);
		expect(container.commits).toHaveLength(3);
	});

	it('publishes callback and object refs after the host batch and clears them on teardown', () => {
		const { container, root } = objectRoot();
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'node',
			bindings: [
				['value', 0],
				['ref', 1],
			],
			children: [{ kind: 'host', type: 'leaf', bindings: [['ref', 2]] }],
		});
		const events: unknown[] = [];
		const ref = vi.fn((value: unknown) => events.push(value));
		const objectRef: { current: unknown } = { current: null };
		const Component = defineUniversalComponent('object', (props: { value: number }) =>
			universalValue(plan, [props.value, ref, objectRef]),
		);

		root.render(Component, { value: 1 });
		expect(ref).toHaveBeenCalledTimes(1);
		expect(events[0]).toBe(container.children[0]);
		expect(objectRef.current).toBe(container.children[0].children[0]);
		root.render(Component, { value: 2 });
		expect(ref).toHaveBeenCalledTimes(1);
		root.unmount();
		expect(events.at(-1)).toBe(null);
		expect(objectRef.current).toBe(null);
		expect(container.children).toEqual([]);
	});

	it.each([
		['universal', UniversalRuntime],
		['universal/native', NativeUniversalRuntime],
	] as const)('preserves imperative handle attachment and cleanup in %s', (_, runtime) => {
		type Ref = { current: number | null } | ((value: number | null) => void) | null;
		const container = runtime.createObjectContainer();
		const root = runtime.createUniversalRoot(container, runtime.createObjectDriver());
		const plan = runtime.universalPlan('object', { kind: 'host', type: 'node' });
		const calls: Array<string | number | null> = [];
		let created = 0;
		const Component = runtime.defineUniversalComponent(
			'object',
			({ target, deps }: { target: Ref; deps?: readonly number[] | null }) => {
				runtime.useImperativeHandle(
					target,
					() => {
						expect(container.children).toHaveLength(1);
						return ++created;
					},
					deps,
					'imperative-handle',
				);
				return runtime.universalValue(plan);
			},
		);
		const a = { current: null as number | null };
		const b = { current: null as number | null };
		const callback = (value: number | null) => {
			calls.push(value);
			return () => {
				calls.push('returned cleanup');
			};
		};
		const fallback = (value: number | null) => {
			calls.push(value);
		};
		try {
			root.render(Component, { target: null, deps: [0] });
			expect(created).toBe(0);

			root.render(Component, { target: a, deps: [0] });
			expect(a.current).toBe(1);
			root.render(Component, { target: a, deps: [0] });
			expect(a.current).toBe(1);

			root.render(Component, { target: b, deps: [0] });
			expect([a.current, b.current]).toEqual([null, 2]);
			const changedDeps = [1];
			changedDeps[Symbol.iterator] = () => [0].values();
			root.render(Component, { target: b, deps: changedDeps });
			expect(b.current).toBe(3);

			root.render(Component, { target: callback, deps: [1] });
			expect(b.current).toBeNull();
			root.render(Component, { target: fallback, deps: [1] });
			expect(calls).toEqual([4, 'returned cleanup', 5]);

			root.render(Component, { target: a });
			expect(calls).toEqual([4, 'returned cleanup', 5, null]);
			root.render(Component, { target: a });
			expect(a.current).toBe(7);

			root.render(Component, { target: a, deps: null });
			root.render(Component, { target: a, deps: null });
			expect(a.current).toBe(9);
		} finally {
			root.unmount();
		}
		expect(a.current).toBeNull();
	});

	it('orders insertion, ref, layout, and passive work around one host batch', async () => {
		const container = createObjectContainer();
		const baseDriver = createObjectDriver();
		const log: string[] = [];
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
						log.push('host');
						prepared.apply();
					},
				};
			},
		};
		const root = createUniversalRoot(container, driver);
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'node',
			bindings: [['ref', 0]],
		});
		const Component = defineUniversalComponent('object', () => {
			useUniversalInsertionEffect(() => {
				log.push('insertion');
				return () => log.push('insertion-cleanup');
			}, []);
			useUniversalLayoutEffect(() => {
				log.push('layout');
				return () => log.push('layout-cleanup');
			}, []);
			useUniversalEffect(() => {
				log.push('passive');
				return () => log.push('passive-cleanup');
			}, []);
			return universalValue(plan, [
				(value: unknown) => log.push(value === null ? 'ref:null' : 'ref:instance'),
			]);
		});

		root.render(Component, undefined);
		expect(log).toEqual(['host', 'insertion', 'ref:instance', 'layout']);
		expect(container.commits).toHaveLength(1);
		await Promise.resolve();
		expect(log).toEqual(['host', 'insertion', 'ref:instance', 'layout', 'passive']);
		root.unmount();
		expect(log.slice(-4)).toEqual(['host', 'insertion-cleanup', 'layout-cleanup', 'ref:null']);
		await Promise.resolve();
		expect(log.at(-1)).toBe('passive-cleanup');
		expect(container.commits).toHaveLength(2);
	});

	it('defers passive updates and flushes each prior commit before the next render', async () => {
		const { root } = objectRoot();
		const log: string[] = [];
		const plan = universalPlan('object', { kind: 'host', type: 'node' });
		const Component = defineUniversalComponent('object', (props: { value: number }) => {
			useUniversalInsertionEffect(() => {
				log.push(`insertion:${props.value}`);
				return () => log.push(`insertion-cleanup:${props.value}`);
			}, [props.value]);
			useUniversalLayoutEffect(() => {
				log.push(`layout:${props.value}`);
				return () => log.push(`layout-cleanup:${props.value}`);
			}, [props.value]);
			useUniversalEffect(() => {
				log.push(`passive:${props.value}`);
				return () => log.push(`passive-cleanup:${props.value}`);
			}, [props.value]);
			return universalValue(plan);
		});

		root.render(Component, { value: 1 });
		await Promise.resolve();
		log.length = 0;
		root.render(Component, { value: 2 });
		expect([...log]).toEqual([
			'insertion-cleanup:1',
			'insertion:2',
			'layout-cleanup:1',
			'layout:2',
		]);

		root.render(Component, { value: 3 });
		expect([...log]).toEqual([
			'insertion-cleanup:1',
			'insertion:2',
			'layout-cleanup:1',
			'layout:2',
			'passive-cleanup:1',
			'passive:2',
			'insertion-cleanup:2',
			'insertion:3',
			'layout-cleanup:2',
			'layout:3',
		]);
		await Promise.resolve();
		expect(log.slice(-2)).toEqual(['passive-cleanup:2', 'passive:3']);
		root.unmount();
		await Promise.resolve();
	});

	it('preserves declaration order when removed and changed effect cleanups mix', async () => {
		const { root } = objectRoot();
		const log: string[] = [];
		const plan = universalPlan('object', { kind: 'host', type: 'node' });
		const effect = (phase: string, name: string, value: number) => () => {
			log.push(`${phase}:create:${name}:${value}`);
			return () => log.push(`${phase}:cleanup:${name}:${value}`);
		};
		const Component = defineUniversalComponent(
			'object',
			(props: { showB: boolean; value: number }) => {
				useUniversalInsertionEffect(effect('insertion', 'A', props.value), [props.value], 'i:a');
				if (props.showB) {
					useUniversalInsertionEffect(effect('insertion', 'B', props.value), [props.value], 'i:b');
				}
				useUniversalInsertionEffect(effect('insertion', 'C', props.value), [props.value], 'i:c');

				useUniversalLayoutEffect(effect('layout', 'A', props.value), [props.value], 'l:a');
				if (props.showB) {
					useUniversalLayoutEffect(effect('layout', 'B', props.value), [props.value], 'l:b');
				}
				useUniversalLayoutEffect(effect('layout', 'C', props.value), [props.value], 'l:c');

				useUniversalEffect(effect('passive', 'A', props.value), [props.value], 'p:a');
				if (props.showB) {
					useUniversalEffect(effect('passive', 'B', props.value), [props.value], 'p:b');
				}
				useUniversalEffect(effect('passive', 'C', props.value), [props.value], 'p:c');
				return universalValue(plan);
			},
		);

		root.render(Component, { showB: true, value: 1 });
		await Promise.resolve();
		log.length = 0;
		root.render(Component, { showB: false, value: 2 });
		expect([...log]).toEqual([
			'insertion:cleanup:A:1',
			'insertion:cleanup:B:1',
			'insertion:cleanup:C:1',
			'insertion:create:A:2',
			'insertion:create:C:2',
			'layout:cleanup:A:1',
			'layout:cleanup:B:1',
			'layout:cleanup:C:1',
			'layout:create:A:2',
			'layout:create:C:2',
		]);
		await Promise.resolve();
		expect(log.slice(-5)).toEqual([
			'passive:cleanup:A:1',
			'passive:cleanup:B:1',
			'passive:cleanup:C:1',
			'passive:create:A:2',
			'passive:create:C:2',
		]);
		root.unmount();
		await Promise.resolve();
	});

	it('routes a successful commit through one optional transport batch', () => {
		const container = createObjectContainer();
		const driver = createObjectDriver();
		const transported: unknown[] = [];
		const root = createUniversalRoot(container, driver, {
			transport: {
				prepareBatch(target, batch, prepare) {
					transported.push(batch);
					expect(target).toBe(container);
					return prepare(batch);
				},
			},
		});
		const plan = universalPlan('object', { kind: 'host', type: 'node' });
		const Component = defineUniversalComponent('object', () => universalValue(plan));

		root.render(Component, undefined);
		expect(transported).toEqual([container.commits[0]]);
		expect(container.commits).toHaveLength(1);
		root.unmount();
	});

	it('schedules captured state updates back through their owning root', async () => {
		const { container, root } = objectRoot();
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'node',
			bindings: [['value', 0]],
		});
		let update!: (value: number | ((previous: number) => number)) => void;
		const Component = defineUniversalComponent('object', () => {
			const [value, setValue] = useUniversalState(1);
			update = setValue;
			return universalValue(plan, [value]);
		});

		root.render(Component, undefined);
		update((value) => value + 1);
		await Promise.resolve();
		await Promise.resolve();
		expect(container.children[0].props.value).toBe(2);
		expect(container.commits).toHaveLength(2);
		root.unmount();
	});

	it('does not publish cleanups or topology when host acceptance rejects', () => {
		const container = createObjectContainer();
		const baseDriver = createObjectDriver();
		let reject = false;
		const driver = {
			...baseDriver,
			prepareBatch(
				target: typeof container,
				batch: (typeof container.commits)[number],
				context: Parameters<typeof baseDriver.prepareBatch>[2],
			) {
				if (reject) throw new Error('host rejected');
				return baseDriver.prepareBatch(target, batch, context);
			},
		};
		const root = createUniversalRoot(container, driver);
		const log: string[] = [];
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'node',
			bindings: [['value', 0]],
		});
		const Component = defineUniversalComponent('object', (props: { value: number }) => {
			useUniversalLayoutEffect(() => {
				log.push(`layout:${props.value}`);
				return () => log.push(`cleanup:${props.value}`);
			}, [props.value]);
			return universalValue(plan, [props.value]);
		});

		root.render(Component, { value: 1 });
		reject = true;
		expect(() => root.render(Component, { value: 2 })).toThrow('host rejected');
		expect(container.children[0].props.value).toBe(1);
		expect(log).toEqual(['layout:1']);

		reject = false;
		root.render(Component, { value: 3 });
		expect(container.children[0].props.value).toBe(3);
		expect(log).toEqual(['layout:1', 'cleanup:1', 'layout:3']);
		root.unmount();
	});

	it('finalizes a host-accepted transaction when a layout callback throws', () => {
		const { container, root } = objectRoot();
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'node',
			bindings: [['value', 0]],
		});
		const Component = defineUniversalComponent(
			'object',
			(props: { value: number; fail: boolean }) => {
				useUniversalLayoutEffect(() => {
					if (props.fail) throw new Error('layout failed');
				}, [props.fail]);
				return universalValue(plan, [props.value]);
			},
		);

		expect(() => root.render(Component, { value: 1, fail: true })).toThrow('layout failed');
		expect(container.children[0].props.value).toBe(1);
		root.render(Component, { value: 2, fail: false });
		expect(container.children[0].props.value).toBe(2);
		expect(container.commits).toHaveLength(2);
		root.unmount();
	});

	it('finishes ref and layout work when an insertion callback throws', () => {
		const { container, root } = objectRoot();
		const ref = vi.fn();
		const log: string[] = [];
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'node',
			bindings: [['ref', 0]],
		});
		const Component = defineUniversalComponent('object', (props: { fail: boolean }) => {
			useUniversalInsertionEffect(() => {
				if (props.fail) throw undefined;
			}, [props.fail]);
			useUniversalLayoutEffect(() => {
				log.push(`layout:${props.fail}`);
			}, [props.fail]);
			return universalValue(plan, [ref]);
		});

		const noError = Symbol('no error');
		let caught: unknown = noError;
		try {
			root.render(Component, { fail: true });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeUndefined();
		expect(container.children).toHaveLength(1);
		expect(ref).toHaveBeenCalledWith(container.children[0]);
		expect(log).toEqual(['layout:true']);

		root.render(Component, { fail: false });
		expect(container.commits).toHaveLength(2);
		expect(ref).toHaveBeenCalledTimes(1);
		root.unmount();
	});

	it('finishes ref replacement and layout creation when a layout cleanup throws', () => {
		const { container, root } = objectRoot();
		const firstRef = vi.fn();
		const secondRef = vi.fn();
		const log: string[] = [];
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'node',
			bindings: [['ref', 0]],
		});
		const Component = defineUniversalComponent(
			'object',
			(props: { value: number; hostRef: (value: unknown) => void }) => {
				useUniversalLayoutEffect(() => {
					log.push(`layout:${props.value}`);
					return () => {
						if (props.value === 1) throw new Error('layout cleanup failed');
					};
				}, [props.value]);
				return universalValue(plan, [props.hostRef]);
			},
		);

		root.render(Component, { value: 1, hostRef: firstRef });
		expect(() => root.render(Component, { value: 2, hostRef: secondRef })).toThrow(
			'layout cleanup failed',
		);
		expect(firstRef).toHaveBeenLastCalledWith(null);
		expect(secondRef).toHaveBeenCalledWith(container.children[0]);
		expect(log).toEqual(['layout:1', 'layout:2']);
		root.unmount();
	});

	it('invalidates stale passive work and makes transaction commits idempotent', async () => {
		const { container, root } = objectRoot();
		const log: string[] = [];
		const plan = universalPlan('object', { kind: 'host', type: 'node' });
		const Component = defineUniversalComponent('object', (props: { enabled: boolean }) => {
			if (props.enabled) {
				useUniversalEffect(() => {
					log.push('mount');
					return () => log.push('cleanup');
				}, []);
			}
			return universalValue(plan);
		});

		const transaction = root.prepare(Component, { enabled: true });
		expect(transaction.status).toBe('prepared');
		if (transaction.status === 'prepared') {
			transaction.commit();
			transaction.commit();
		}
		await Promise.resolve();
		expect(log).toEqual(['mount']);
		expect(container.commits).toHaveLength(1);

		root.render(Component, { enabled: false });
		expect(log).toEqual(['mount']);
		root.render(Component, { enabled: true });
		expect(log).toEqual(['mount', 'cleanup']);
		root.unmount();
		await Promise.resolve();
		expect(log).toEqual(['mount', 'cleanup']);
	});

	it('drops errored, suspended, and superseded attempts without a host commit', async () => {
		const { container, root } = objectRoot();
		const singlePlan = universalPlan('object', {
			kind: 'host',
			type: 'node',
			bindings: [['value', 0]],
		});
		const Value = defineUniversalComponent('object', (props: { value: string }) =>
			universalValue(singlePlan, [props.value]),
		);
		const Throw = defineUniversalComponent('object', () => {
			throw new Error('render failed');
		});

		const first = root.prepare(Value, { value: 'A' });
		expect(first.status).toBe('prepared');
		if (first.status === 'prepared') first.abort();
		expect(container.commits).toHaveLength(0);
		expect(container.instanceCount).toBe(0);

		const superseded = root.prepare(Value, { value: 'B' });
		const winner = root.prepare(Value, { value: 'C' });
		expect(superseded.status).toBe('aborted');
		expect(container.commits).toHaveLength(0);
		if (winner.status === 'prepared') winner.commit();
		expect(container.children[0].props.value).toBe('C');
		expect(container.commits).toHaveLength(1);

		expect(() => root.render(Throw, undefined)).toThrow('render failed');
		expect(container.commits).toHaveLength(1);

		let resolve!: (value: string) => void;
		const pending = new Promise<string>((done) => {
			resolve = done;
		});
		const Suspends = defineUniversalComponent('object', () =>
			universalValue(singlePlan, [use(pending)]),
		);
		const suspended = root.render(Suspends, undefined);
		expect(suspended.status).toBe('suspended');
		expect(container.commits).toHaveLength(1);
		resolve('ready');
		await pending;
		await Promise.resolve();
		await Promise.resolve();
		expect(container.children[0].props.value).toBe('ready');
		expect(container.commits).toHaveLength(2);
		expect(container.instanceCount).toBe(1);
	});

	it('fails renderer mismatches clearly and capability-gates portals', () => {
		const { root } = objectRoot();
		const plan = universalPlan('other', { kind: 'host', type: 'node' });
		const Wrong = defineUniversalComponent('other', () => universalValue(plan));
		const WrongPlan = defineUniversalComponent('object', () => universalValue(plan));

		expect(() => root.render(Wrong, undefined)).toThrow(
			/root "object" cannot render component "other"/,
		);
		expect(() => root.render(WrongPlan, undefined)).toThrow(
			/root expects "object" but the plan targets "other"/,
		);
		const mismatchedContainer = createObjectContainer('other');
		const mismatchedRoot = createUniversalRoot(mismatchedContainer, createObjectDriver('object'));
		const objectPlan = universalPlan('object', { kind: 'host', type: 'node' });
		const ObjectComponent = defineUniversalComponent('object', () => universalValue(objectPlan));
		expect(() => mismatchedRoot.render(ObjectComponent, undefined)).toThrow(
			/driver "object", container "other", batch "object"/,
		);
		mismatchedRoot.unmount();
		const Portal = defineUniversalComponent('object', () =>
			createPortal(universalValue(objectPlan), {}),
		);
		expect(() => root.render(Portal, undefined)).toThrow(/portal capability/);
	});

	it('requires drivers to opt into text instead of assuming a fake-DOM text API', () => {
		const container = createObjectContainer();
		const driver = { ...createObjectDriver(), capabilities: { text: 'reject' as const } };
		const root = createUniversalRoot(container, driver);
		const textPlan = universalPlan('object', { kind: 'text', value: 'hello' });
		const Text = defineUniversalComponent('object', () => universalValue(textPlan));

		expect(() => root.render(Text, undefined)).toThrow(/rejects primitive text children/);
		expect(container.commits).toHaveLength(0);
		expect(container.instanceCount).toBe(0);
	});
});

describe('mixed DOM and universal ownership', () => {
	it('preserves deliberate null and undefined values across a DOM context bridge', () => {
		for (const theme of [null, undefined]) {
			const { container, root } = objectRoot();
			const plan = universalPlan('object', {
				kind: 'host',
				type: 'node',
				bindings: [['theme', 0]],
			});
			const Child = defineUniversalComponent('object', () =>
				universalValue(plan, [useUniversalContext(UniversalTheme)]),
			);
			const mounted = mount(UniversalBoundaryFixture, {
				root,
				component: Child,
				childProps: {},
				theme,
				log: () => {},
				failAfterPrepare: false,
			});

			expect(Object.prototype.hasOwnProperty.call(container.children[0].props, 'theme')).toBe(true);
			expect(container.children[0].props.theme).toBe(theme);
			mounted.unmount();
		}
	});

	it('preserves context, ref/layout ordering, and parent-first teardown', () => {
		const { container, root } = objectRoot();
		const log: string[] = [];
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'node',
			bindings: [
				['theme', 0],
				['ref', 1],
			],
		});
		const Child = defineUniversalComponent('object', (props: { log: (entry: string) => void }) => {
			const theme = useUniversalContext(UniversalTheme);
			useUniversalLayoutEffect(() => {
				props.log(`object-layout:${theme}`);
				return () => props.log('object-cleanup');
			}, [props.log, theme]);
			const ref = (value: unknown) =>
				props.log(value === null ? 'object-ref:null' : `object-ref:${(value as any).type}`);
			return universalValue(plan, [theme, ref]);
		});

		const mounted = mount(UniversalBoundaryFixture, {
			root,
			component: Child,
			childProps: { log: (entry: string) => log.push(entry) },
			theme: 'dark',
			log: (entry: string) => log.push(entry),
			failAfterPrepare: false,
		});
		expect(container.children[0].props.theme).toBe('dark');
		expect(log).toEqual(['object-ref:node', 'object-layout:dark', 'dom-layout']);
		expect(container.commits).toHaveLength(1);

		log.length = 0;
		mounted.unmount();
		expect(log).toEqual(['dom-cleanup', 'object-cleanup', 'object-ref:null']);
		expect(container.children).toEqual([]);
	});

	it('routes render errors lexically and aborts a prepared sibling transaction', async () => {
		const { container, root } = objectRoot();
		const plan = universalPlan('object', { kind: 'host', type: 'node' });
		const Child = defineUniversalComponent('object', () => universalValue(plan));
		const prepare = root.prepare.bind(root);
		let captured: ReturnType<typeof root.prepare> | null = null;
		root.prepare = ((...args: Parameters<typeof root.prepare>) => {
			captured = prepare(...args);
			return captured;
		}) as typeof root.prepare;
		const mounted = mount(UniversalBoundaryFixture, {
			root,
			component: Child,
			childProps: {},
			theme: 'dark',
			log: () => {},
			failAfterPrepare: true,
		});

		expect(mounted.find('.caught').textContent).toBe('caught: later sibling failed');
		expect(container.commits).toHaveLength(0);
		expect(container.instanceCount).toBe(0);
		await Promise.resolve();
		expect(captured?.status).toBe('aborted');
		mounted.unmount();
		root.unmount();
	});

	it('releases initial boundary ownership when the universal child throws during prepare', () => {
		const { container, root } = objectRoot();
		const plan = universalPlan('object', { kind: 'host', type: 'node' });
		const Throw = defineUniversalComponent('object', () => {
			throw new Error('object render failed');
		});
		const failed = mount(UniversalBoundaryFixture, {
			root,
			component: Throw,
			childProps: {},
			theme: 'dark',
			log: () => {},
			failAfterPrepare: false,
		});
		expect(failed.find('.caught').textContent).toBe('caught: object render failed');
		expect(container.commits).toHaveLength(0);
		failed.unmount();

		const Safe = defineUniversalComponent('object', () => universalValue(plan));
		const recovered = mount(UniversalBoundaryFixture, {
			root,
			component: Safe,
			childProps: {},
			theme: 'dark',
			log: () => {},
			failAfterPrepare: false,
		});
		expect(container.commits).toHaveLength(1);
		recovered.unmount();
	});

	it('aborts a suspended initial boundary when its DOM owner is abandoned', async () => {
		const { container, root } = objectRoot();
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'node',
			bindings: [['value', 0]],
		});
		let resolve!: (value: string) => void;
		const pending = new Promise<string>((done) => {
			resolve = done;
		});
		const Suspends = defineUniversalComponent('object', () => universalValue(plan, [use(pending)]));
		const prepare = root.prepare.bind(root);
		let captured: ReturnType<typeof root.prepare> | null = null;
		root.prepare = ((...args: Parameters<typeof root.prepare>) => {
			captured = prepare(...args);
			return captured;
		}) as typeof root.prepare;

		const mounted = mount(UniversalBoundaryFixture, {
			root,
			component: Suspends,
			childProps: {},
			theme: 'dark',
			log: () => {},
			failAfterPrepare: true,
		});
		await Promise.resolve();
		expect(captured?.status).toBe('aborted');
		resolve('late');
		await pending;
		await Promise.resolve();
		await Promise.resolve();
		expect(container.commits).toHaveLength(0);
		expect(container.instanceCount).toBe(0);
		mounted.unmount();
		root.unmount();
	});

	it('releases an abandoned DOM scope before retrying with a delayed foreign cleanup scheduler', async () => {
		const container = createObjectContainer();
		const scheduled: Array<() => void> = [];
		const root = createUniversalRoot(container, createObjectDriver(), {
			scheduleMicrotask(callback) {
				scheduled.push(callback);
			},
		});
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'node',
			bindings: [
				['theme', 0],
				['value', 1],
			],
		});
		let resolve!: (value: string) => void;
		const pending = new Promise<string>((done) => {
			resolve = done;
		});
		const Child = defineUniversalComponent('object', () =>
			universalValue(plan, [useUniversalContext(UniversalTheme), use(pending)]),
		);
		const props = {
			root,
			component: Child,
			childProps: {},
			theme: 'dark',
			log: () => {},
			failAfterPrepare: false,
		};
		const mounted = mount(UniversalBoundaryFixture, props);
		try {
			expect(container.children).toEqual([]);
			// The DOM retry uses native microtasks. The foreign renderer's queued
			// attempt cleanup deliberately has not run before the new scope mounts.
			await act(async () => {
				resolve('ready');
				await pending;
			});
			expect(mounted.container.querySelector('.caught')).toBeNull();
			expect(container.children).toHaveLength(1);
			const host = container.children[0];
			expect(host.props).toMatchObject({ theme: 'dark', value: 'ready' });
			// Stale abort/bridge-release callbacks must not invalidate the new
			// owner. A later context update proves its bridge still points live.
			for (const callback of scheduled.splice(0)) callback();
			mounted.update(UniversalBoundaryFixture, { ...props, theme: 'light' });
			expect(container.children).toHaveLength(1);
			expect(container.children[0]).toBe(host);
			expect(host.props).toMatchObject({ theme: 'light', value: 'ready' });
		} finally {
			mounted.unmount();
			root.unmount();
		}
		for (const callback of scheduled.splice(0)) callback();
		expect(container.children).toEqual([]);
		expect(container.instanceCount).toBe(0);
	});

	it('does not transfer abandoned root suspension ownership to replacement props', async () => {
		const { container, root } = objectRoot();
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'node',
			bindings: [['value', 0]],
		});
		let resolve!: (value: string) => void;
		const pending = new Promise<string>((done) => {
			resolve = done;
		});
		const Suspends = defineUniversalComponent('object', () => universalValue(plan, [use(pending)]));
		const Throw = defineUniversalComponent('object', () => {
			throw new Error('replacement prepare failed');
		});
		const Safe = defineUniversalComponent('object', () => universalValue(plan, ['safe']));
		const props = {
			root,
			component: Suspends,
			childProps: {},
			theme: 'dark',
			log: () => {},
			failAfterPrepare: false,
		};
		const mounted = mount(UniversalBoundaryFixture, props);
		try {
			mounted.update(UniversalBoundaryFixture, { ...props, component: Throw });
			expect(mounted.find('.caught').textContent).toBe('caught: replacement prepare failed');
			expect(container.children).toEqual([]);
			// This failure belongs to a superseding request, not the abandoned
			// suspension's retry. It must not consume an uncommitted host root.
			expect(root.render(Safe, undefined).status).toBe('committed');
			const host = container.children[0];
			await act(async () => {
				resolve('obsolete');
				await pending;
			});
			expect(container.children).toEqual([host]);
			expect(host.props.value).toBe('safe');
			expect(mounted.find('.caught').textContent).toBe('caught: replacement prepare failed');
		} finally {
			mounted.unmount();
			root.unmount();
		}
	});

	it('retains suspended ownership for retry and tears it down when the retry errors', async () => {
		const { container, root } = objectRoot();
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'node',
			bindings: [['value', 0]],
		});
		let failRetry = false;
		let resolve!: (value: string) => void;
		const pending = new Promise<string>((done) => {
			resolve = done;
		});
		const SuspendsThenThrows = defineUniversalComponent('object', () => {
			if (failRetry) throw new Error('object retry failed');
			return universalValue(plan, [use(pending)]);
		});
		const Safe = defineUniversalComponent('object', () => universalValue(plan, ['safe']));

		const mounted = mount(UniversalBoundaryFixture, {
			root,
			component: SuspendsThenThrows,
			childProps: {},
			theme: 'dark',
			log: () => {},
			failAfterPrepare: false,
		});
		expect(container.commits).toHaveLength(0);
		expect(container.instanceCount).toBe(0);

		failRetry = true;
		await act(async () => {
			resolve('ready');
			await pending;
		});

		expect(mounted.find('.caught').textContent).toBe('caught: object retry failed');
		expect(container.commits).toHaveLength(0);
		expect(container.instanceCount).toBe(0);
		expect(() => root.render(Safe, undefined)).toThrow(/unmounted universal root/);
		mounted.unmount();
	});
});

describe('universal nested boundary ownership', () => {
	it('registers, replaces, removes, and tears down renderer event listeners', () => {
		const { container, root } = objectRoot();
		const plan = universalPlan('object', {
			kind: 'host',
			type: 'mesh',
			propsSlot: 0,
		});
		const SceneWithEvent = defineUniversalComponent(
			'object',
			(props: { handler: ((payload: string) => void) | null }) =>
				universalValue(plan, [universalProps([['set', 'onPointerDown', props.handler]])]),
		);
		const log: string[] = [];

		root.render(SceneWithEvent, { handler: (payload) => log.push(`first:${payload}`) });
		const mesh = container.children[0];
		const firstCommand = container.commits[0].commands.find((command) => command.op === 'event');
		if (firstCommand?.op !== 'event' || firstCommand.listener === null) {
			throw new Error('Expected the initial event listener.');
		}
		const listener = firstCommand.listener.id;
		expect(firstCommand).toMatchObject({
			op: 'event',
			type: 'pointerdown',
			listener: { priority: 'discrete' },
		});
		container.dispatchEvent(mesh, 'pointerdown', 'one');

		root.render(SceneWithEvent, { handler: (payload) => log.push(`second:${payload}`) });
		// A replaced handler closure keeps its stable listener ID, so no wire
		// re-announcement is emitted — yet dispatch must reach the new closure.
		const replacement = container.commits[1].commands.find((command) => command.op === 'event');
		expect(replacement).toBeUndefined();
		root.dispatchEvent(listener, 'two');

		root.render(SceneWithEvent, { handler: null });
		expect(container.commits[2].commands).toContainEqual({
			op: 'event',
			id: mesh.id,
			type: 'pointerdown',
			listener: null,
		});
		expect(() => container.dispatchEvent(mesh, 'pointerdown', 'three')).toThrow(
			/no "pointerdown" listener/,
		);
		expect(() => root.dispatchEvent(listener, 'three')).toThrow(
			/Unknown or inactive universal event listener/,
		);
		expect(log).toEqual(['first:one', 'second:two']);

		root.unmount();
		expect(() => container.dispatchEvent(mesh, 'pointerdown', 'four')).toThrow(
			/unknown event target/,
		);
	});

	it('keeps a caught error active until its reset callback retries the body', async () => {
		const { container, root } = objectRoot();
		const bodyPlan = universalPlan('object', {
			kind: 'host',
			type: 'body',
			bindings: [['value', 0]],
		});
		const catchPlan = universalPlan('object', {
			kind: 'host',
			type: 'catch',
			bindings: [['value', 0]],
		});
		let shouldThrow = true;
		let bodyAttempts = 0;
		let reset!: () => void;
		const Boundary = defineUniversalComponent('object', () =>
			universalTry(
				() => {
					bodyAttempts++;
					if (shouldThrow) throw new Error('broken');
					return universalValue(bodyPlan, ['ready']);
				},
				null,
				(error, retry) => {
					reset = retry;
					return universalValue(catchPlan, [(error as Error).message]);
				},
			),
		);

		root.render(Boundary, undefined);
		expect(container.children[0]).toMatchObject({ type: 'catch', props: { value: 'broken' } });
		expect(bodyAttempts).toBe(1);

		shouldThrow = false;
		root.render(Boundary, undefined);
		expect(container.children[0]).toMatchObject({ type: 'catch', props: { value: 'broken' } });
		expect(bodyAttempts).toBe(1);

		reset();
		await Promise.resolve();
		expect(container.children[0]).toMatchObject({ type: 'body', props: { value: 'ready' } });
		expect(bodyAttempts).toBe(2);
		root.unmount();
	});

	it('hides committed content beside a fallback and reconnects it after suspended work settles', async () => {
		const { container, root } = objectRoot();
		const primaryPlan = universalPlan('object', {
			kind: 'host',
			type: 'mesh',
			bindings: [
				['ref', 0],
				['value', 1],
			],
		});
		const fallbackPlan = universalPlan('object', {
			kind: 'host',
			type: 'fallback',
			bindings: [['value', 0]],
		});
		const log: string[] = [];
		const ref = (value: unknown) => log.push(value === null ? 'ref:null' : 'ref:mesh');
		let pending: Promise<string> | null = null;
		let resolve!: (value: string) => void;
		const Boundary = defineUniversalComponent('object', () =>
			universalTry(
				() => {
					const value = pending === null ? 'one' : use(pending);
					useUniversalLayoutEffect(
						() => {
							log.push(`layout:${value}`);
							return () => log.push(`cleanup:${value}`);
						},
						[value],
						Symbol.for('retained-layout'),
					);
					return universalValue(primaryPlan, [ref, value]);
				},
				() => universalValue(fallbackPlan, ['pending']),
			),
		);

		root.render(Boundary, undefined);
		const committed = container.children[0];
		expect(log).toEqual(['ref:mesh', 'layout:one']);
		expect(container.commits).toHaveLength(1);
		expect(container.instanceCount).toBe(1);

		pending = new Promise<string>((done) => {
			resolve = done;
		});
		const suspended = root.render(Boundary, undefined);
		expect(suspended.status).toBe('committed');
		expect(container.children[0]).toBe(committed);
		expect(container.children[0].props.value).toBe('one');
		expect(container.children[0].visible).toBe(false);
		expect(container.children[1]).toMatchObject({
			type: 'fallback',
			props: { value: 'pending' },
			visible: true,
		});
		expect(container.commits).toHaveLength(2);
		expect(container.instanceCount).toBe(2);
		expect(log).toEqual(['ref:mesh', 'layout:one', 'cleanup:one', 'ref:null']);

		resolve('two');
		await pending;
		await Promise.resolve();
		await Promise.resolve();
		expect(container.children[0]).toBe(committed);
		expect(container.children[0].props.value).toBe('two');
		expect(container.children[0].visible).toBe(true);
		expect(container.children).toHaveLength(1);
		expect(container.commits).toHaveLength(3);
		expect(container.instanceCount).toBe(1);
		expect(log).toEqual([
			'ref:mesh',
			'layout:one',
			'cleanup:one',
			'ref:null',
			'ref:mesh',
			'layout:two',
		]);
		root.unmount();
	});
});
