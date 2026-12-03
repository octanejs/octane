// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { compile } from 'octane/compiler';
import { resolveRendererForFile } from 'octane/compiler/renderers';
import { compileToVolarMappings, compileTypesInspection } from 'octane/compiler/volar';
import ts from 'typescript';

const renderer = {
	id: 'native',
	module: '@test/valdi-writer',
	target: 'valdi',
	server: 'unsupported',
	text: 'host',
	capabilities: ['host-text-site', 'component-runtime'],
} as const;

const source = `import { useEffect } from 'octane';
export function Scene() @{ useEffect(() => {}); <view /> }`;

describe('Valdi component runtime capability', () => {
	it.each(['useLazyRef', 'flushSync'])('rejects an unavailable %s even when aliased', (name) => {
		const { id, ...entry } = renderer;
		const filename = '/src/scene.ts';
		const restricted = resolveRendererForFile(
			{
				default: id,
				registry: { [id]: { ...entry, validation: { forbiddenRuntimeImports: [name] } } },
			},
			filename,
		);
		const input = `import { ${name} as api } from 'octane'; export const value = api;`;
		expect(() => compile(input, filename, { renderer: { ...restricted } })).toThrow(
			`runtime import "${name}" has no Valdi writer implementation`,
		);
		expect(compile(input, filename, { renderer }).diagnostics).toEqual([]);
		const typeOnly = `import type { ${name} } from 'octane'; export type Api = typeof ${name};`;
		expect(
			compile(typeOnly, filename, { renderer: { ...restricted }, output: 'ts' }).diagnostics,
		).toEqual([]);
	});

	it('rejects an implicit adapter hook but allows a local hook of the same name', () => {
		const options = {
			renderer: { ...renderer, validation: { forbiddenRuntimeImports: ['useLazyRef'] } },
		};
		const input = 'export function Scene() @{ useLazyRef(() => 0); <view /> }';
		const filename = '/src/Scene.tsrx';
		expect(() => compile(input, filename, options)).toThrow('hook "useLazyRef" is not supported');
		const local = 'function useLazyRef(init) { return init(); }';
		expect(compile(local + input, filename, options).diagnostics).toEqual([]);
	});

	it('rejects a switch arm exit that would skip closing the surrounding host', () => {
		const source = `export function Scene(props) @{
			<view>@switch (props.kind) {
				@case 1: { @if (props.visible) { try { if (props.skip) return null; } finally {} <label /> } }
			}</view>
		}`;
		expect(() => compile(source, '/src/Scene.tsrx', { renderer, hmr: false })).toThrow(
			/early returns inside template regions/,
		);
	});

	it('accepts supported runtime APIs only after the adapter opts in', () => {
		expect(compile(source, '/src/Scene.tsrx', { renderer, hmr: false }).diagnostics).toEqual([]);
		expect(() =>
			compile(source, '/src/Scene.tsrx', {
				renderer: { ...renderer, capabilities: ['host-text-site'] },
				hmr: false,
			}),
		).toThrow(/runtime import "useEffect"/);
	});

	it.each([
		[
			'import { memo } from "octane"; export const Row = memo(() => <view />);',
			/runtime import "memo"/,
		],
		[
			'import { readLayout } from "octane"; export const read = (task) => readLayout(task);',
			/runtime import "readLayout"/,
		],
		['export function Row(p) @{ <{p.rows[p.id]} /> }', /dynamic component tags/],
	] as const)('keeps component-runtime syntax opt-in: %s', (source, diagnostic) => {
		expect(() =>
			compile(source, '/src/Row.tsrx', {
				renderer: { ...renderer, capabilities: ['host-text-site'] },
				hmr: false,
			}),
		).toThrow(diagnostic);
	});

	it('requires host-text-site because ABI 4 children use renderText', () => {
		expect(() =>
			compile('export function Scene() @{ <view /> }', '/src/Scene.tsrx', {
				renderer: { ...renderer, capabilities: ['component-runtime'] },
				hmr: false,
			}),
		).toThrow(/component-runtime capability requires host-text-site/);
	});

	it.each(['reject', 'ignore'] as const)(
		'requires host text for ABI 4 authored child sites when text is %s',
		(text) => {
			expect(() =>
				compile('export function Scene() @{ <view /> }', '/src/Scene.tsrx', {
					renderer: { ...renderer, text },
					hmr: false,
				}),
			).toThrow(/host-text-site capability requires text: "host"/);
		},
	);

	it('preserves legacy text-ignore behavior without component-runtime', () => {
		expect(
			compile('export function Scene() @{ <view>label</view> }', '/src/Scene.tsrx', {
				renderer: { ...renderer, text: 'ignore', capabilities: [] },
				hmr: false,
			}).diagnostics,
		).toEqual([]);
	});

	it.each([false, true])('projects adapter types with suspense-props enabled: %s', (enabled) => {
		const input = `import { createContext, useContext, useEffect, memo as cache, useInitialValue } from 'octane';
import type { Context, OctaneNode } from 'octane';
import type { SuspenseProps as Props } from 'octane';
export type BoundaryProps = Props;
const Theme: Context<string> = createContext('light');
export const Scene = cache(function Scene(props: { children?: OctaneNode }) @{ const theme = useContext(Theme); const first = useInitialValue(theme); useEffect(() => {}); <view>{props.children}{first}</view> });`;
		const { id, ...entry } = renderer;
		const capabilities = enabled ? [...entry.capabilities, 'suspense-props'] : entry.capabilities;
		const adapter = { ...entry, capabilities };
		const options = {
			renderers: {
				registry: { [id]: adapter },
				rules: [{ include: '**/*.native.tsrx', renderer: id }],
			},
		};
		const imports = (code: string) => {
			const ast = ts.createSourceFile(
				'scene.tsx',
				code,
				ts.ScriptTarget.Latest,
				true,
				ts.ScriptKind.TSX,
			);
			return ast.statements.filter(ts.isImportDeclaration).flatMap((statement) => {
				const bindings = statement.importClause?.namedBindings;
				return bindings && ts.isNamedImports(bindings)
					? bindings.elements.map((specifier) => [
							(statement.moduleSpecifier as ts.StringLiteral).text,
							specifier.propertyName?.text ?? specifier.name.text,
							specifier.name.text,
						])
					: [];
			});
		};
		const propsImport = [enabled ? renderer.module : 'octane', 'SuspenseProps', 'Props'];
		const typed = compile(input, '/src/Scene.native.tsrx', {
			renderer: { id, ...adapter },
			output: 'ts',
		});
		expect(imports(typed.code)).toContainEqual(propsImport);
		for (const project of [compileToVolarMappings, compileTypesInspection]) {
			const result = project(input, '/src/Scene.native.tsrx', options);
			expect(imports(result.code)).toEqual([
				['octane', 'useEffect', 'useEffect'],
				['octane', 'useInitialValue', 'useInitialValue'],
				[renderer.module, 'createContext', 'createContext'],
				[renderer.module, 'useContext', 'useContext'],
				[renderer.module, 'memo', 'cache'],
				[renderer.module, 'Context', 'Context'],
				[renderer.module, 'ValdiChild', 'OctaneNode'],
				propsImport,
			]);
		}
	});
});
