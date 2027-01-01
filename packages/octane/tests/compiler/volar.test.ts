// @vitest-environment node

import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { describe, it, expect } from 'vitest';
import { compile } from 'octane/compiler';
import { compileToVolarMappings, compileTypesInspection } from 'octane/compiler/volar';
import { bundleVolarCompiler } from '../../scripts/bundle-volar.mjs';
import { compileToVolarMappings as compileStylexToVolarMappings } from '../../../stylex/src/compiler.js';

const OBJECT_RENDERERS = {
	registry: {
		object: {
			module: '@fixture/object-renderer',
			intrinsics: '@fixture/object-intrinsics',
		},
	},
	rules: [{ include: '**/*.object.tsrx', renderer: 'object' }],
};

/**
 * Minimal `octane/jsx-runtime` stub for the type-level programs below: the DOM
 * renderer's virtual TSX pins `@jsxImportSource octane`, so a program that
 * compiles it needs the module resolvable from its root.
 */
function writeOctaneJsxRuntimeStub(root: string, intrinsics: string): void {
	const octaneRoot = join(root, 'node_modules/octane');
	mkdirSync(octaneRoot, { recursive: true });
	writeFileSync(
		join(octaneRoot, 'package.json'),
		JSON.stringify({
			name: 'octane',
			exports: {
				'./jsx-runtime': './jsx-runtime.d.ts',
				'./tsrx-boundary': './tsrx-boundary.ts',
			},
		}),
	);
	writeFileSync(
		join(octaneRoot, 'jsx-runtime.d.ts'),
		`export namespace JSX {\n\tinterface IntrinsicElements {\n${intrinsics}\n\t}\n}\nexport namespace Octane {\n\texport namespace JSX {\n\t\tinterface IntrinsicElements {\n${intrinsics}\n\t\t}\n\t}\n}\n`,
	);
	writeFileSync(
		join(octaneRoot, 'tsrx-boundary.ts'),
		readFileSync(fileURLToPath(new URL('../../src/tsrx-boundary.ts', import.meta.url)), 'utf8'),
	);
}

/**
 * Typecheck the virtual TSX of `authored`, a file with module blocks, in `root`
 * under the DOM lib, and return its TypeScript diagnostics.
 */
function workerBlockDiagnostics(root: string, authored: string) {
	const result = compileToVolarMappings(authored, '/src/Blocks.tsrx');
	expect(result.errors).toEqual([]);
	const file = join(root, 'Blocks.tsx');
	writeFileSync(file, result.code);
	const program = ts.createProgram({
		rootNames: [file],
		options: {
			allowImportingTsExtensions: true,
			lib: ['lib.esnext.d.ts', 'lib.dom.d.ts'],
			module: ts.ModuleKind.ESNext,
			moduleResolution: ts.ModuleResolutionKind.Bundler,
			noEmit: true,
			noUnusedLocals: true,
			skipLibCheck: true,
			strict: true,
			target: ts.ScriptTarget.ESNext,
			paths: {
				'octane/worker': [fileURLToPath(new URL('../../src/worker.ts', import.meta.url))],
			},
		},
	});
	return ts.getPreEmitDiagnostics(program).map((diagnostic) => ({
		code: diagnostic.code,
		message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
	}));
}

/**
 * Type-check virtual TSX files, keyed by name, against this package's own
 * `octane` types, and return each file's TypeScript diagnostic codes.
 */
function virtualTsxDiagnostics(files: Record<string, string>): Record<string, number[]> {
	const root = mkdtempSync(join(tmpdir(), 'octane-volar-check-'));
	try {
		mkdirSync(join(root, 'node_modules'));
		symlinkSync(
			fileURLToPath(new URL('../..', import.meta.url)),
			join(root, 'node_modules/octane'),
			'dir',
		);
		const paths = Object.keys(files).map((name) => {
			const path = join(root, `${name}.tsx`);
			writeFileSync(path, files[name]);
			return path;
		});
		const program = ts.createProgram({
			rootNames: paths,
			options: {
				jsx: ts.JsxEmit.Preserve,
				module: ts.ModuleKind.ESNext,
				moduleResolution: ts.ModuleResolutionKind.Bundler,
				noEmit: true,
				skipLibCheck: true,
				strict: true,
				target: ts.ScriptTarget.ESNext,
				types: [],
			},
		});
		return Object.fromEntries(
			Object.keys(files).map((name, index) => [
				name,
				ts
					.getPreEmitDiagnostics(program, program.getSourceFile(paths[index]))
					.map(({ code }) => code),
			]),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

/**
 * Volar mappings tests. We exercise the IDE-facing virtual-TSX pipeline:
 *   - Returns a `VolarMappingsResult` plus Octane's non-fatal diagnostics.
 *   - Generates TSX (`code`) containing the user identifiers (so TypeScript's
 *     language service can see / type-check them).
 *   - Reports parse errors via `errors` array rather than throwing, so the
 *     editor can show diagnostics on an in-progress file.
 *
 * We don't snapshot the full TSX — its exact shape is `@tsrx/core`'s
 * `createJsxTransform` output, which evolves separately. We just verify
 * the contract.
 */
describe('compileToVolarMappings', () => {
	it('type-checks internal script metadata without widening public or component props', () => {
		const root = mkdtempSync(join(tmpdir(), 'octane-volar-script-'));
		try {
			mkdirSync(join(root, 'node_modules'));
			symlinkSync(
				fileURLToPath(new URL('../..', import.meta.url)),
				join(root, 'node_modules/octane'),
				'dir',
			);
			const sources = {
				Native:
					'export function Native() @{ <script __executeOnMount src="/entry.js" nonce="test" /> }',
				Component:
					'declare function Child(props: { __executeOnMount: string }): any; export function Component() @{ <Child __executeOnMount={42} /> }',
				Public: 'export function Public() @{ <script executeOnMount /> }',
				InvalidNative: 'export function InvalidNative() @{ <script __executeOnMount src={42} /> }',
			};
			const files = Object.entries(sources).map(([name, source]) => {
				const file = join(root, name + '.tsx');
				writeFileSync(file, compileToVolarMappings(source, name + '.tsrx').code);
				return file;
			});
			const inspection = join(root, 'Inspection.tsx');
			writeFileSync(inspection, compileTypesInspection(sources.Native, 'Inspection.tsrx').code);
			files.push(inspection);
			const program = ts.createProgram(files, {
				jsx: ts.JsxEmit.Preserve,
				module: ts.ModuleKind.ESNext,
				moduleResolution: ts.ModuleResolutionKind.Bundler,
				noEmit: true,
				strict: true,
				skipLibCheck: true,
				target: ts.ScriptTarget.ESNext,
				types: [],
			});
			const errors = files.map((file) =>
				program
					.getSemanticDiagnostics(program.getSourceFile(file)!)
					.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')),
			);
			expect(errors[0]).toEqual([]);
			expect(errors[1]).toEqual([
				expect.stringContaining("Type 'number' is not assignable to type 'string'"),
			]);
			expect(errors[2]).toEqual([expect.stringContaining('executeOnMount')]);
			expect(errors[3]).toEqual([expect.stringContaining("Type 'number' is not assignable")]);
			expect(errors[4]).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('type-checks dynamic tags against the element or component named by the tag', () => {
		const root = mkdtempSync(join(tmpdir(), 'octane-volar-dynamic-'));
		try {
			mkdirSync(join(root, 'node_modules'));
			symlinkSync(
				fileURLToPath(new URL('../..', import.meta.url)),
				join(root, 'node_modules/octane'),
				'dir',
			);
			const sources = [
				`export function Host(props: { tag: 'div' | 'span' }) @{ <{props.tag} id="ok" /> }`,
				`export function InvalidHostType(props: { tag: 'div' | 'span' }) @{ <{props.tag} id={123} /> }`,
				`export function InvalidHostAttribute(props: { tag: 'div' | 'span' }) @{ <{props.tag} id="ok" notAnAttribute="x" /> }`,
				`export function BroadHost(props: { tag: string }) @{ <{props.tag} id="ok" /> }`,
				`export function InvalidBroadHostType(props: { tag: string }) @{ <{props.tag} id={123} /> }`,
				`export function InvalidBroadHostAttribute(props: { tag: string }) @{ <{props.tag} id="ok" notAnAttribute="x" /> }`,
				`declare function Component(props: { label: string; count: number }): unknown;
export function ValidComponent() @{ const tag = Component; <{tag} label="ok" count={1} /> }`,
				`declare function Component(props: { label: string; count: number }): unknown;
export function InvalidComponentType() @{ const tag = Component; <{tag} label={123} count={1} /> }`,
				`declare function Component(props: { label: string; count: number }): unknown;
export function InvalidComponentProp() @{ const tag = Component; <{tag} label="ok" count={1} notAProp="x" /> }`,
				`import type { SignalHandle } from 'octane/signals';
declare const id$: SignalHandle<string | undefined>;
export function SignalHost(props: { tag: 'div' | 'span' }) @{ <{props.tag} id={id$} /> }`,
			];
			const files = sources.map((source, index) => {
				const file = join(root, `Dynamic${index}.tsx`);
				const result = compileToVolarMappings(source, `Dynamic${index}.tsrx`);
				expect(result.errors).toEqual([]);
				writeFileSync(file, result.code);
				return file;
			});
			const program = ts.createProgram(files, {
				jsx: ts.JsxEmit.Preserve,
				module: ts.ModuleKind.ESNext,
				moduleResolution: ts.ModuleResolutionKind.Bundler,
				noEmit: true,
				strict: true,
				skipLibCheck: true,
				target: ts.ScriptTarget.ESNext,
				types: [],
			});
			const errors = files.map((file) =>
				program
					.getSemanticDiagnostics(program.getSourceFile(file)!)
					.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')),
			);
			expect(errors[0]).toEqual([]);
			expect(errors[1]).toEqual([
				expect.stringContaining("Type 'number' is not assignable to type"),
			]);
			expect(errors[2]).toEqual([expect.stringContaining('notAnAttribute')]);
			expect(errors[3]).toEqual([]);
			expect(errors[4]).toEqual([
				expect.stringContaining("Type 'number' is not assignable to type"),
			]);
			expect(errors[5]).toEqual([expect.stringContaining('notAnAttribute')]);
			expect(errors[6]).toEqual([]);
			expect(errors[7]).toEqual([
				expect.stringContaining("Type 'number' is not assignable to type"),
			]);
			expect(errors[8]).toEqual([expect.stringContaining('notAProp')]);
			expect(errors[9]).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 15_000);

	it('retains computed method keys when generated brackets have no source mapping', () => {
		const source = `const key = Symbol.iterator;
		export const iterable = { [key]() { return [1, 2][Symbol.iterator](); } };`;
		const result = compileToVolarMappings(source, 'iterable.tsrx');
		expect(result.errors).toEqual([]);
		const offset = source.indexOf('[key]') + 1;
		const mapped = result.mappings.flatMap((mapping) =>
			mapping.sourceOffsets.map((start, index) => {
				if (offset < start || offset >= start + mapping.lengths[index]) return '';
				const generated = mapping.generatedOffsets[index] + offset - start;
				return result.code.slice(generated, generated + 3);
			}),
		);
		expect(mapped).toContain('key');
	});

	it('preserves literal less-than text in virtual TSX', () => {
		const source = `export function Text() @{ <p><3 and 1 < 2 and <= 3</p> }`;
		const result = compileToVolarMappings(source, 'text.tsrx');
		expect(result.errors).toEqual([]);
		const parsed = ts.createSourceFile(
			'text.tsx',
			result.code,
			ts.ScriptTarget.Latest,
			true,
			ts.ScriptKind.TSX,
		);
		const text: string[] = [];
		function visit(node: ts.Node) {
			if (ts.isJsxText(node)) text.push(node.text);
			ts.forEachChild(node, visit);
		}
		visit(parsed);
		expect(text.join('')).toContain('&lt;3 and 1 &lt; 2 and &lt;= 3');
	});

	it('returns a VolarMappingsResult shape', () => {
		const src =
			"import { useState } from 'octane';\n" +
			'export function Counter() @{\n' +
			'  const [n, setN] = useState(0);\n' +
			'  <button onClick={() => setN(n + 1)}>{n as string}</button>\n' +
			'}\n';
		const result = compileToVolarMappings(src, 'counter.tsrx');
		expect(typeof result.code).toBe('string');
		expect(Array.isArray(result.mappings)).toBe(true);
		expect(Array.isArray(result.cssMappings)).toBe(true);
		expect(Array.isArray(result.errors)).toBe(true);
		expect(Array.isArray(result.diagnostics)).toBe(true);
		expect(result.sourceAst).toBeDefined();
		expect(result.sourceAst.type).toBe('Program');
		expect(result.generatedAst).toBeDefined();
		expect(result.generatedAst.type).toBe('Program');
	});

	it('preserves user identifiers in the generated TSX', () => {
		const src =
			"import { useState } from 'octane';\n" +
			'export function MyButton(props) @{\n' +
			'  const [count, setCount] = useState(0);\n' +
			"  <button onClick={() => setCount(count + 1)}>{(props.label + ':' + count) as string}</button>\n" +
			'}\n';
		const result = compileToVolarMappings(src, 'my-button.tsrx');
		// The user's identifiers must appear in the virtual TSX so the language
		// service can resolve them on hover / autocomplete.
		expect(result.code).toContain('MyButton');
		expect(result.code).toContain('count');
		expect(result.code).toContain('setCount');
		expect(result.code).toContain('props.label');
		expect(result.errors).toEqual([]);
	});

	it.each([false, true])(
		'type-checks authored Suspense alongside pending directives (signal module: %s)',
		(signalModule) => {
			const source = `import { Suspense } from 'octane';
export function Panel(props: { primaryLabel: string; pendingLabel: string }) @{
	<Suspense fallback={'outer'}>
		@try {
			<span>{props.primaryLabel.toUpperCase()}</span>
		} @pending {
			<span>{props.pendingLabel.toUpperCase()}</span>
		} @catch (error) {
			<span>{String(error)}</span>
		}
	</Suspense>
}
`;
			const root = mkdtempSync(join(tmpdir(), 'octane-volar-suspense-'));
			try {
				mkdirSync(join(root, 'node_modules'));
				symlinkSync(
					fileURLToPath(new URL('../..', import.meta.url)),
					join(root, 'node_modules/octane'),
					'dir',
				);
				const validSources = [
					source,
					source
						.replaceAll('Suspense', 'Boundary')
						.replace('import { Boundary }', 'import { Suspense as Boundary }'),
					`import { Suspense } from 'octane';
export function Repeated() @{
	<Suspense fallback={'outer'}>
		@try {
			@try { <span>{'inner'}</span> } @pending {}
		} @pending {}
		@try { <span>{'sibling'}</span> } @pending { <span>{'waiting'}</span> }
	</Suspense>
}
`,
					`export function Pending() @{
	@try { <span>{'ready'}</span> } @pending {}
}
`,
				];
				const files = validSources.map((input, index) => {
					const result = compileToVolarMappings(
						signalModule ? `${input}\nimport 'octane/signals';` : input,
						`Panel${index}.tsrx`,
					);
					expect(result.errors).toEqual([]);
					expect(result.diagnostics).toEqual([]);
					if (index === 0) {
						for (const offset of [input.indexOf('Suspense'), input.indexOf('<Suspense') + 1]) {
							const mapping = result.mappings.find(
								(candidate) => candidate.sourceOffsets[0] === offset,
							);
							expect(mapping).toBeDefined();
							expect(
								result.code.slice(mapping!.generatedOffsets[0], mapping!.generatedOffsets[0] + 8),
							).toBe('Suspense');
						}
					}
					const file = join(root, `Panel${index}.tsx`);
					writeFileSync(file, result.code);
					return file;
				});
				const inspectionFile = join(root, 'Inspection.tsx');
				writeFileSync(inspectionFile, compileTypesInspection(source, 'Inspection.tsrx').code);
				files.push(inspectionFile);
				const invalidSource = source.replace('pendingLabel: string', 'pendingLabel: number');
				const invalid = compileToVolarMappings(
					signalModule ? `${invalidSource}\nimport 'octane/signals';` : invalidSource,
					'Invalid.tsrx',
				);
				expect(invalid.errors).toEqual([]);
				const invalidFile = join(root, 'Invalid.tsx');
				writeFileSync(invalidFile, invalid.code);
				const program = ts.createProgram({
					rootNames: [...files, invalidFile],
					options: {
						jsx: ts.JsxEmit.Preserve,
						module: ts.ModuleKind.ESNext,
						moduleResolution: ts.ModuleResolutionKind.Bundler,
						noEmit: true,
						noUnusedLocals: true,
						skipLibCheck: false,
						strict: true,
						target: ts.ScriptTarget.ESNext,
						types: [],
					},
				});
				// Check the editor's virtual files against the real Octane declarations;
				// this fixture does not type-check Octane's implementation sources.
				const diagnostics = [...files, invalidFile].flatMap((file) => {
					const sourceFile = program.getSourceFile(file)!;
					return [
						...program.getSyntacticDiagnostics(sourceFile),
						...program.getSemanticDiagnostics(sourceFile),
					];
				});
				expect(
					diagnostics
						.filter(({ file }) => file?.fileName !== invalidFile)
						.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')),
				).toEqual([]);
				const invalidDiagnostics = diagnostics.filter(({ file }) => file?.fileName === invalidFile);
				expect(invalidDiagnostics.map(({ code }) => code)).toEqual([2339]);
				const authoredError = invalidSource.lastIndexOf('toUpperCase');
				expect(
					invalid.mappings.some((mapping) =>
						mapping.sourceOffsets.some(
							(offset, index) =>
								offset === authoredError &&
								mapping.generatedOffsets[index] === invalidDiagnostics[0].start,
						),
					),
				).toBe(true);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it.each([false, true])(
		'preserves typed tuple parameters and their mappings (loose: %s)',
		(loose) => {
			// esrap 2.3.6 began printing ArrayPattern annotations itself. Combined
			// with @tsrx/core 0.1.60's wrapper, a valid one-argument function was
			// printed with two annotations and TypeScript inferred two parameters.
			const source =
				'export function ratio([width, height]: [number, number]): number {\n' +
				'  return width / height;\n' +
				'}\n';
			const root = mkdtempSync(join(tmpdir(), 'octane-volar-tuple-'));
			try {
				const result = compileToVolarMappings(source, 'tuple.tsrx', { loose });
				expect(result.errors).toEqual([]);
				for (const name of ['width', 'height']) {
					const offset = source.indexOf(name);
					const mapping = result.mappings.find(
						(candidate) =>
							candidate.sourceOffsets[0] === offset && candidate.lengths[0] === name.length,
					);
					expect(mapping).toBeDefined();
					const generated = mapping!.generatedOffsets[0];
					expect(result.code.slice(generated, generated + name.length)).toBe(name);
				}
				const valid = join(root, 'tuple.tsx');
				const invalid = join(root, 'invalid.tsx');
				writeFileSync(valid, result.code + '\nexport const value: number = ratio([20, 10]);\n');
				writeFileSync(
					invalid,
					"import { ratio } from './tuple';\nratio([20, 'wrong']);\nratio(20, 10);\n",
				);
				const program = ts.createProgram({
					rootNames: [valid, invalid],
					options: {
						jsx: ts.JsxEmit.Preserve,
						module: ts.ModuleKind.ESNext,
						moduleResolution: ts.ModuleResolutionKind.Bundler,
						noEmit: true,
						skipLibCheck: false,
						strict: true,
						target: ts.ScriptTarget.ESNext,
						types: [],
					},
				});
				expect(
					ts
						.getPreEmitDiagnostics(program)
						.map(({ file, code }) => ({ file: file?.fileName, code })),
				).toEqual([
					{ file: invalid, code: 2322 },
					{ file: invalid, code: 2554 },
				]);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it('publishes the tested parser and printer independently of consumer parser dependencies', async () => {
		const packageDir = fileURLToPath(new URL('../../', import.meta.url));
		const root = mkdtempSync(join(tmpdir(), 'octane-volar-bundle-'));
		try {
			const { metafile, dependencies } = await bundleVolarCompiler({ packageDir, outdir: root });
			const output = Object.values(metafile.outputs).find((file) => file.entryPoint)!;
			writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
			for (const dependency of output.imports) {
				// The real helper modules retain their normal package resolution;
				// the bundle owns only the third-party parser/transform/printer.
				if (dependency.path === './parser.browser.js') {
					writeFileSync(
						join(root, dependency.path),
						"export function parseModule() { throw new Error('Consumer parser must not replace the published parser'); }",
					);
				} else
					symlinkSync(
						join(packageDir, 'src/compiler', dependency.path),
						join(root, dependency.path),
					);
			}
			const source =
				'export function ratio([width, height]: [number, number]) { return width / height; }\n' +
				'export function App() @{ <div>{ratio([20, 10]) as string}</div> }\n' +
				'export const identity = <Value extends { id: string }>(value: Value) => value;';
			const filename = 'published.tsrx';
			// Native Node imports the actual build product, without Vitest's
			// source aliases or a loader replacing the compiler under test.
			const actual = JSON.parse(
				execFileSync(
					process.execPath,
					[
						'--input-type=module',
						'-e',
						`import * as compiler from ${JSON.stringify(pathToFileURL(join(root, 'volar.js')).href)};
const source = ${JSON.stringify(source)};
const result = compiler.compileToVolarMappings(source, ${JSON.stringify(filename)}, { loose: true });
const inspection = compiler.compileTypesInspection(source, ${JSON.stringify(filename)});
process.stdout.write(JSON.stringify({
	exports: Object.keys(compiler),
	code: result.code,
	mappings: result.mappings,
	errors: result.errors,
	inspectionCode: inspection.code,
	nativeBody: result.sourceAst.body[1].declaration.metadata.native_tsrx_body,
}));`,
					],
					{ encoding: 'utf8' },
				),
			);
			const expected = compileToVolarMappings(source, filename, { loose: true });
			expect(actual.exports).toEqual([
				'compileToVolarMappings',
				'compileTypesInspection',
				'compile_to_volar_mappings',
			]);
			expect(actual.code).toBe(expected.code);
			expect(actual.mappings).toEqual(expected.mappings);
			expect(actual.errors).toEqual([]);
			expect(actual.inspectionCode).toBe(expected.code);
			expect(actual.nativeBody).toBe(true);
			const notices = readFileSync(join(root, 'volar.LICENSES.txt'), 'utf8');
			expect(dependencies.some((id) => id.startsWith('@tsrx/core@'))).toBe(true);
			expect(dependencies.some((id) => id.startsWith('esrap@'))).toBe(true);
			for (const id of dependencies) expect(notices).toContain(`${id}\n\n`);
			expect(notices).toContain('Copyright (c) 2025 Dominic Gannaway');
			expect(notices).toContain('Permission is hereby granted, free of charge');
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('rejects a public declaration that no longer matches the source JSDoc', async () => {
		const root = mkdtempSync(join(tmpdir(), 'octane-volar-stale-declaration-'));
		try {
			const compiler = join(root, 'src/compiler');
			mkdirSync(compiler, { recursive: true });
			writeFileSync(
				join(compiler, 'volar.js'),
				'/** @param {string} source */\nexport function compileToVolarMappings(source) { return source; }',
			);
			writeFileSync(
				join(compiler, 'volar.d.ts'),
				'export function compileToVolarMappings(source: number): string;',
			);
			await expect(
				bundleVolarCompiler({ packageDir: root, outdir: join(root, 'dist/compiler') }),
			).rejects.toThrow('volar.d.ts is stale');
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('produces mappings entries pointing source → generated positions', () => {
		const src = "export function Foo() @{ <span>{'hi'}</span> }\n";
		const result = compileToVolarMappings(src, 'foo.tsrx');
		expect(result.mappings.length).toBeGreaterThan(0);
		// Each Volar mapping carries parallel source/generated offset arrays,
		// length arrays, and a `data` flag bag.
		for (const m of result.mappings) {
			expect(Array.isArray(m.sourceOffsets)).toBe(true);
			expect(Array.isArray(m.generatedOffsets)).toBe(true);
			expect(Array.isArray(m.lengths)).toBe(true);
			expect(m.sourceOffsets.length).toBe(m.generatedOffsets.length);
			expect(m.data).toBeDefined();
		}
	});

	it('maps type-only structural closing tokens to their own source boundaries', () => {
		const src =
			'const value = { list: [run(input)] };\n' +
			'export function Foo() @{ <p>{value.list[0] as string}</p> }\n';
		const result = compileToVolarMappings(src, 'foo.tsrx');

		const expectExactSpan = (text: string): void => {
			const sourceOffset = src.indexOf(text);
			const mapping = result.mappings.find(
				(candidate) =>
					candidate.sourceOffsets[0] === sourceOffset && candidate.lengths[0] === text.length,
			);
			expect(mapping).toBeDefined();
			const generatedOffset = mapping!.generatedOffsets[0];
			const generatedLength = mapping!.generatedLengths?.[0] ?? mapping!.lengths[0];
			expect(result.code.slice(generatedOffset, generatedOffset + generatedLength)).toBe(text);
		};

		// @tsrx/core maps a literal by its two ends, a points mapping, and its
		// closing brace at its own position, not as one span over the whole.
		const literal = '{ list: [run(input)] }';
		const literalStart = src.indexOf(literal);
		const points = result.mappings.find(
			(candidate) =>
				candidate.sourceOffsets[0] === literalStart &&
				candidate.sourceOffsets[1] === literalStart + literal.length,
		);
		expect(points).toBeDefined();
		expect(result.code.slice(points!.generatedOffsets[0], points!.generatedOffsets[1])).toBe(
			literal,
		);
		expectExactSpan('}');
		// The member keeps its own span inside the native-read call around it.
		expectExactSpan('value.list[0]');
	});

	it('selects renderer intrinsics by canonical filename in the mapped virtual-code print', () => {
		const src = 'export function Scene() @{ <line path="route"><mesh /></line> }\n';
		const baseline = compileToVolarMappings(src, '/src/Scene.object.tsrx');
		const object = compileToVolarMappings(src, String.raw`\src\Scene.object.tsrx?used`, {
			renderers: OBJECT_RENDERERS,
		});
		const dom = compileToVolarMappings(src, '/src/Scene.tsrx', {
			renderers: OBJECT_RENDERERS,
		});
		const prelude = '/** @jsxImportSource @fixture/object-intrinsics */\n';
		// The built-in DOM renderer pins octane's own jsx-runtime: a `.tsrx`
		// file's JSX is octane's dialect regardless of the HOST tsconfig's
		// `jsxImportSource` (a React shell hosting islands must not type them
		// against React's JSX).
		const domPrelude = '/** @jsxImportSource octane */\n';

		expect(object.code.startsWith(prelude)).toBe(true);
		expect(dom.code.startsWith(domPrelude)).toBe(true);
		expect(baseline.code.startsWith(domPrelude)).toBe(true);
		expect(object.code.slice(prelude.length)).toBe(baseline.code.slice(domPrelude.length));
		expect(object.mappings).toHaveLength(baseline.mappings.length);
		// The synthetic semantic pragma itself maps to the start of the source
		// and generated file in both variants. Authored tokens after it move by
		// exactly the difference in pragma length, as recorded by the one print's
		// native map (no post-print mapping shift).
		expect(baseline.mappings[0].sourceOffsets).toEqual([0]);
		expect(baseline.mappings[0].generatedOffsets).toEqual([0]);
		expect(object.mappings[0].sourceOffsets).toEqual([0]);
		expect(object.mappings[0].generatedOffsets).toEqual([0]);
		const shift = prelude.length - domPrelude.length;
		for (let index = 1; index < object.mappings.length; index++) {
			expect(object.mappings[index].sourceOffsets).toEqual(baseline.mappings[index].sourceOffsets);
			expect(object.mappings[index].generatedOffsets).toEqual(
				baseline.mappings[index].generatedOffsets.map((offset) => offset + shift),
			);
		}
	});

	it('keeps a leading @jsxImportSource pragma ahead of the virtual TSX', () => {
		// An authored file-local pragma (TS's own per-file intrinsics mechanism)
		// must survive into the virtual TSX in leading position — this is how a
		// `.three.tsrx` opts into `@octanejs/three/intrinsics` when the host
		// (tsrx-tsc, generic language plugins) passes no renderer config.
		// @tsrx/core re-emits preserved leading comments; TS honors the first
		// pragma, so nothing may be prepended ahead of the authored one.
		const jsx = 'export function Scene() @{ <mesh /> }\n';
		const pragma = '@jsxImportSource @fixture/object-intrinsics';
		const leadsWithPragma = (code: string) => {
			const at = code.indexOf(pragma);
			expect(at).toBeGreaterThanOrEqual(0);
			expect(at).toBeLessThan(code.indexOf('export function Scene'));
			// The authored pragma is the FIRST pragma in the file.
			expect(code.indexOf('@jsxImportSource')).toBe(code.indexOf(pragma));
		};

		leadsWithPragma(compileToVolarMappings(`/** ${pragma} */\n` + jsx, '/src/Scene.tsrx').code);
		leadsWithPragma(
			compileToVolarMappings(`// with a ${pragma} pragma\n` + jsx, '/src/Scene.tsrx').code,
		);

		// The source pragma wins over config-selected renderer intrinsics — same
		// precedence TypeScript gives an in-file pragma over compilerOptions.
		const overridden = compileToVolarMappings(
			`/** ${pragma} */\n` + jsx,
			'/src/Scene.object.tsrx',
			{
				renderers: OBJECT_RENDERERS,
			},
		);
		leadsWithPragma(overridden.code);
		expect(overridden.code).not.toContain('@fixture/object-renderer');

		// Only leading trivia counts: a pragma after the first statement is not a
		// TS pragma and must not suppress the renderer prelude — the virtual TSX
		// still leads with the DOM renderer's own octane pragma, so TS reads
		// octane's types, not the trailing comment's module.
		const trailing = compileToVolarMappings(jsx + `/** ${pragma} */\n`, '/src/Scene.tsrx');
		expect(trailing.code.startsWith('/** @jsxImportSource octane */\n')).toBe(true);
	});

	it('keeps conflicting DOM and renderer intrinsic types isolated per virtual file', () => {
		const root = mkdtempSync(join(tmpdir(), 'octane-volar-renderers-'));
		try {
			const moduleRoot = join(root, 'node_modules/@fixture/object-intrinsics');
			mkdirSync(moduleRoot, { recursive: true });
			writeFileSync(
				join(moduleRoot, 'package.json'),
				JSON.stringify({
					name: '@fixture/object-intrinsics',
					exports: { './jsx-runtime': './jsx-runtime.d.ts' },
				}),
			);
			writeFileSync(
				join(moduleRoot, 'jsx-runtime.d.ts'),
				`export namespace JSX {
	interface IntrinsicElements {
		line: { path: number };
		path: { vertices: number };
		audio: { listener: number };
		source: { buffer: number };
		mesh: { objectOnly?: boolean };
	}
}
`,
			);
			// The "DOM side" of the intrinsics conflict lives where dom virtual
			// files actually read it now: octane's own jsx-runtime module.
			writeOctaneJsxRuntimeStub(
				root,
				`		line: { path: string };
		path: { d: string };
		audio: { src: string };
		source: { src: string };
		mesh: { domOnly?: boolean };`,
			);
			const hostModuleRoot = join(root, 'node_modules/@fixture/host');
			mkdirSync(hostModuleRoot, { recursive: true });
			writeFileSync(
				join(hostModuleRoot, 'package.json'),
				JSON.stringify({
					name: '@fixture/host',
					exports: { './jsx-runtime': './jsx-runtime.d.ts' },
				}),
			);
			writeFileSync(
				join(hostModuleRoot, 'jsx-runtime.d.ts'),
				`export namespace JSX {
	interface IntrinsicElements {
		hostOnly: { host: number };
	}
}
`,
			);
			const augmentationFile = join(root, 'object-augmentation.d.ts');
			writeFileSync(
				augmentationFile,
				`import '@fixture/object-intrinsics/jsx-runtime';
declare module '@fixture/object-intrinsics/jsx-runtime' {
	namespace JSX {
		interface IntrinsicElements {
			customThing: { custom: string };
		}
	}
}
`,
			);

			const dom = compileToVolarMappings(
				'export function DomScene() @{ <><line path="route"><mesh domOnly /></line><path d="M0 0" /><audio src="tone.mp3" /><source src="tone.ogg" /></> }\n',
				'/src/DomScene.tsrx',
				{ renderers: OBJECT_RENDERERS },
			);
			const object = compileToVolarMappings(
				'export function ObjectScene() @{ <><line path={1}><mesh objectOnly /></line><path vertices={3} /><audio listener={1} /><source buffer={2} /><customThing custom="augmented" /></> }\n',
				'/src/ObjectScene.object.tsrx',
				{ renderers: OBJECT_RENDERERS },
			);
			const objectDynamicSource =
				"export function ObjectDynamic(props: { tag: 'mesh' }) @{ <{props.tag} objectOnly /> }\n";
			const objectDynamic = compileToVolarMappings(
				objectDynamicSource,
				'/src/ObjectDynamic.object.tsrx',
				{ renderers: OBJECT_RENDERERS },
			);
			const objectDynamicInspection = compileTypesInspection(
				objectDynamicSource,
				'/src/ObjectDynamicInspection.object.tsrx',
				{ renderers: OBJECT_RENDERERS },
			);
			const authoredObjectDynamicSource =
				'/** @jsxImportSource @fixture/object-intrinsics */\n' +
				"export function AuthoredObjectDynamic(props: { tag: 'mesh' }) @{ <><mesh objectOnly /><{props.tag} objectOnly /></> }\n";
			const authoredObjectDynamic = compileToVolarMappings(
				authoredObjectDynamicSource,
				'/src/AuthoredObjectDynamic.object.tsrx',
				{ renderers: OBJECT_RENDERERS },
			);
			const invalidObjectDynamic = compileToVolarMappings(
				"export function InvalidObjectDynamic(props: { tag: 'mesh' }) @{ <{props.tag} domOnly /> }\n",
				'/src/InvalidObjectDynamic.object.tsrx',
				{ renderers: OBJECT_RENDERERS },
			);
			const invalidDom = compileToVolarMappings(
				'export function InvalidDomScene() @{ <customThing custom="dom" /> }\n',
				'/src/InvalidDomScene.tsrx',
				{ renderers: OBJECT_RENDERERS },
			);
			const domFile = join(root, 'DomScene.tsx');
			const objectFile = join(root, 'ObjectScene.tsx');
			const objectDynamicFile = join(root, 'ObjectDynamic.tsx');
			const objectDynamicInspectionFile = join(root, 'ObjectDynamicInspection.tsx');
			const authoredObjectDynamicFile = join(root, 'AuthoredObjectDynamic.tsx');
			const invalidObjectDynamicFile = join(root, 'InvalidObjectDynamic.tsx');
			const invalidDomFile = join(root, 'InvalidDomScene.tsx');
			writeFileSync(domFile, dom.code);
			writeFileSync(objectFile, object.code);
			writeFileSync(objectDynamicFile, objectDynamic.code);
			writeFileSync(objectDynamicInspectionFile, objectDynamicInspection.code);
			writeFileSync(authoredObjectDynamicFile, authoredObjectDynamic.code);
			writeFileSync(invalidObjectDynamicFile, invalidObjectDynamic.code);
			writeFileSync(invalidDomFile, invalidDom.code);

			const program = ts.createProgram({
				rootNames: [
					augmentationFile,
					domFile,
					objectFile,
					objectDynamicFile,
					objectDynamicInspectionFile,
					invalidObjectDynamicFile,
					invalidDomFile,
				],
				options: {
					jsx: ts.JsxEmit.Preserve,
					module: ts.ModuleKind.ESNext,
					moduleResolution: ts.ModuleResolutionKind.Bundler,
					noEmit: true,
					skipLibCheck: true,
					strict: true,
					target: ts.ScriptTarget.ESNext,
				},
			});
			const diagnostics = ts.getPreEmitDiagnostics(program);
			expect(diagnostics).toHaveLength(2);
			const diagnosticFor = (file: string) =>
				diagnostics.find((diagnostic) => diagnostic.file?.fileName === file);
			expect(diagnosticFor(invalidDomFile)).toBeDefined();
			expect(
				ts.flattenDiagnosticMessageText(diagnosticFor(invalidDomFile)!.messageText, '\n'),
			).toMatch(/customThing.*JSX\.IntrinsicElements/);
			expect(diagnosticFor(invalidObjectDynamicFile)).toBeDefined();
			expect(
				ts.flattenDiagnosticMessageText(diagnosticFor(invalidObjectDynamicFile)!.messageText, '\n'),
			).toMatch(/Property 'domOnly' does not exist on type/);

			// The generated imports and alias for the dynamic tag must not prevent
			// TypeScript from honoring the authored renderer pragma. The host
			// tsconfig deliberately selects a different JSX namespace; this file's
			// static `<mesh>` and dynamic tag must both use object-renderer props.
			expect(authoredObjectDynamic.code.indexOf('@jsxImportSource')).toBeLessThan(
				authoredObjectDynamic.code.indexOf('import { Dynamic as TsrxDynamic }'),
			);
			const authoredPragmaProgram = ts.createProgram({
				rootNames: [authoredObjectDynamicFile],
				options: {
					jsx: ts.JsxEmit.ReactJSX,
					jsxImportSource: '@fixture/host',
					module: ts.ModuleKind.ESNext,
					moduleResolution: ts.ModuleResolutionKind.Bundler,
					noEmit: true,
					skipLibCheck: true,
					strict: true,
					target: ts.ScriptTarget.ESNext,
				},
			});
			expect(ts.getPreEmitDiagnostics(authoredPragmaProgram)).toHaveLength(0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('uses project default intrinsics for unmarked files without overriding authored pragmas', () => {
		const source = 'export function Panel() { return <div />; }';
		const authored = '/** @jsxImportSource fixture-file */\n' + source;
		const options = { defaultIntrinsics: 'fixture-project' };
		expect(compileToVolarMappings(source, 'Panel.tsrx', options).code).toContain(
			'@jsxImportSource fixture-project',
		);
		expect(compileToVolarMappings(authored, 'Panel.tsrx', options).code).toContain(
			'@jsxImportSource fixture-file',
		);
		for (const input of [source, authored]) {
			const overrides = { ...options, intrinsics: 'fixture-override' };
			expect(compileToVolarMappings(input, 'Panel.tsrx', overrides).code).toContain(
				'@jsxImportSource fixture-override',
			);
		}
	});

	it('keeps renderer intrinsics and Strong DOM types ahead of project default intrinsics', () => {
		const options = { defaultIntrinsics: 'fixture-project', renderers: OBJECT_RENDERERS };
		const scene = 'export function Scene() @{ <mesh /> }';
		expect(compileToVolarMappings(scene, '/src/Scene.object.tsrx', options).code).toContain(
			'@jsxImportSource @fixture/object-intrinsics',
		);
		const strong = `'use strong';\nexport function App() @{ <div>hi</div> }`;
		expect(compileToVolarMappings(strong, '/src/App.tsrx', options).code).toContain(
			'@jsxImportSource octane/strong',
		);
	});

	it('checks a portable JSX surface independently of the runtime renderer and authored pragma', () => {
		const root = mkdtempSync(join(tmpdir(), 'octane-volar-portable-intrinsics-'));
		try {
			mkdirSync(join(root, 'node_modules/@fixture'), { recursive: true });
			symlinkSync(
				fileURLToPath(new URL('../..', import.meta.url)),
				join(root, 'node_modules/octane'),
				'dir',
			);
			const intrinsics = '@fixture/portable-intrinsics';
			const moduleRoot = join(root, 'node_modules', intrinsics);
			mkdirSync(moduleRoot);
			writeFileSync(
				join(moduleRoot, 'package.json'),
				JSON.stringify({
					name: intrinsics,
					exports: { './jsx-runtime': './jsx-runtime.d.ts' },
				}),
			);
			writeFileSync(
				join(moduleRoot, 'jsx-runtime.d.ts'),
				`import type { UniversalRenderable } from 'octane/universal';
export namespace JSX {
	type Element = UniversalRenderable;
	interface ElementChildrenAttribute { children: {}; }
	interface IntrinsicElements {
		div: { columns?: number; children?: UniversalRenderable };
	}
}
`,
			);

			const portable = 'export function Scene() @{ <div columns={3}>ready</div> }\n';
			const cases = [
				['NoPragma', portable, { intrinsics }],
				[
					'ConfiguredRenderer',
					portable,
					{ intrinsics, renderers: { ...OBJECT_RENDERERS, default: 'object' } },
				],
				['BlockPragma', '/** @jsxImportSource octane */\n' + portable, { intrinsics }],
				['LinePragma', '// @jsxImportSource octane\n' + portable, { intrinsics }],
				['Strong', '"use strong";\n' + portable, { intrinsics }],
				[
					'StrongPragma',
					'/** @jsxImportSource octane */\n"use strong";\n' + portable,
					{ intrinsics },
				],
				['OrdinaryDom', 'export function Dom() @{ <div id="ordinary">ready</div> }', {}],
				[
					'InvalidPortable',
					'export function Invalid() @{ <div columns="three">ready</div> }',
					{ intrinsics },
				],
				[
					'InvalidBlockPragma',
					'/** @jsxImportSource octane */\nexport function Invalid() @{ <div columns="three">ready</div> }',
					{ intrinsics },
				],
				[
					'InvalidLinePragma',
					'// @jsxImportSource octane\nexport function Invalid() @{ <div columns="three">ready</div> }',
					{ intrinsics },
				],
			] as const;
			const compilations: ReturnType<typeof compileToVolarMappings>[] = [];
			const rootNames = cases.map(([name, source, options]) => {
				const compiled = compileToVolarMappings(source, `/src/${name}.tsrx`, options);
				expect(compiled.errors).toEqual([]);
				compilations.push(compiled);
				const file = join(root, `${name}.tsx`);
				writeFileSync(file, compiled.code);
				return file;
			});
			const program = ts.createProgram({
				rootNames,
				options: {
					jsx: ts.JsxEmit.ReactJSX,
					module: ts.ModuleKind.ESNext,
					moduleResolution: ts.ModuleResolutionKind.Bundler,
					noEmit: true,
					skipLibCheck: true,
					strict: true,
					target: ts.ScriptTarget.ESNext,
					types: [],
				},
			});
			const diagnostics = rootNames.flatMap((name) =>
				program.getSemanticDiagnostics(program.getSourceFile(name)!),
			);
			expect(
				diagnostics.map((diagnostic) => ({
					file: diagnostic.file!.fileName,
					code: diagnostic.code,
					message: ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '),
				})),
			).toEqual(
				['InvalidPortable', 'InvalidBlockPragma', 'InvalidLinePragma'].map((name) => ({
					file: join(root, `${name}.tsx`),
					code: 2322,
					message: "Type 'string' is not assignable to type 'number'.",
				})),
			);
			for (const diagnostic of diagnostics) {
				const index = rootNames.indexOf(diagnostic.file!.fileName);
				const sourceOffset = cases[index][1].indexOf('columns=');
				expect(
					compilations[index].mappings.some((mapping) =>
						mapping.sourceOffsets.some(
							(start, position) =>
								start === sourceOffset && mapping.generatedOffsets[position] === diagnostic.start,
						),
					),
				).toBe(true);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 15_000);

	it('type-checks @try boundaries under a renderer whose JSX.Element is a closed union', () => {
		// Universal renderers such as ink type JSX.Element as UniversalRenderable
		// and declare no JSX.ElementType, so every component in their virtual TSX,
		// including the boundaries that `@try` becomes, must return a member of it.
		const root = mkdtempSync(join(tmpdir(), 'octane-volar-universal-try-'));
		try {
			mkdirSync(join(root, 'node_modules/@fixture'), { recursive: true });
			symlinkSync(
				fileURLToPath(new URL('../..', import.meta.url)),
				join(root, 'node_modules/octane'),
				'dir',
			);
			const moduleRoot = join(root, 'node_modules/@fixture/universal-intrinsics');
			mkdirSync(moduleRoot);
			writeFileSync(
				join(moduleRoot, 'package.json'),
				JSON.stringify({
					name: '@fixture/universal-intrinsics',
					exports: { './jsx-runtime': './jsx-runtime.d.ts' },
				}),
			);
			writeFileSync(
				join(moduleRoot, 'jsx-runtime.d.ts'),
				`import type { UniversalRenderable } from 'octane/universal';
export namespace JSX {
	type Element = UniversalRenderable;
	interface ElementChildrenAttribute {
		children: {};
	}
	interface IntrinsicElements {
		'fixture-text': { children?: UniversalRenderable };
	}
}
`,
			);
			const compiled = compileToVolarMappings(
				`/** @jsxImportSource @fixture/universal-intrinsics */
function Content() @{ <fixture-text>ready</fixture-text> }
function Fallback(props: { error: Error }) @{ <fixture-text>{props.error.message}</fixture-text> }
export function Boundary() @{
	@try {
		<Content />
	} @catch (error) {
		<Fallback error={error as Error} />
	}
}
export function Pending() @{
	@try {
		<Content />
	} @pending {
		<fixture-text>loading</fixture-text>
	}
}
export function PendingOrFailed() @{
	@try {
		<Content />
	} @pending {
		<fixture-text>loading</fixture-text>
	} @catch (error) {
		<Fallback error={error as Error} />
	}
}
`,
				'/src/Boundary.tsrx',
			);
			expect(compiled.errors).toEqual([]);
			expect(compiled.code).toContain('<__TsrxErrorBoundary');
			expect(compiled.code).toContain('<__Suspense');
			const file = join(root, 'Boundary.tsx');
			writeFileSync(file, compiled.code);
			const program = ts.createProgram({
				rootNames: [file],
				options: {
					jsx: ts.JsxEmit.ReactJSX,
					module: ts.ModuleKind.ESNext,
					moduleResolution: ts.ModuleResolutionKind.Bundler,
					noEmit: true,
					skipLibCheck: true,
					strict: true,
					target: ts.ScriptTarget.ESNext,
					types: [],
				},
			});
			expect(
				ts
					.getPreEmitDiagnostics(program)
					.filter((diagnostic) => diagnostic.file?.fileName === file)
					.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')),
			).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 15_000);

	it('keeps a template @ts-expect-error on the line before the child it is about', () => {
		const source = `export function Line(props: { label: (value: number) => string }) @{
	<p>
		// @ts-expect-error the label takes a number
		{props.label('one')}
	</p>
}

export function Block(props: { label: (value: number) => string }) {
	return (
		<p>
			{/* @ts-expect-error the label takes a number */}
			{props.label('two')}
		</p>
	);
}

export function Unchecked(props: { label: (value: number) => string }) @{
	<p>{props.label('three')}</p>
}
`;
		const root = mkdtempSync(join(tmpdir(), 'octane-volar-expect-error-'));
		try {
			mkdirSync(join(root, 'node_modules'));
			symlinkSync(
				fileURLToPath(new URL('../..', import.meta.url)),
				join(root, 'node_modules/octane'),
				'dir',
			);
			const result = compileToVolarMappings(source, 'Labels.tsrx');
			expect(result.errors).toEqual([]);
			const file = join(root, 'Labels.tsx');
			writeFileSync(file, result.code);
			const program = ts.createProgram({
				rootNames: [file],
				options: {
					jsx: ts.JsxEmit.Preserve,
					module: ts.ModuleKind.ESNext,
					moduleResolution: ts.ModuleResolutionKind.Bundler,
					noEmit: true,
					strict: true,
					target: ts.ScriptTarget.ESNext,
					types: [],
				},
			});
			const sourceFile = program.getSourceFile(file)!;
			const diagnostics = program.getSemanticDiagnostics(sourceFile);
			// Only the call without a directive is reported; both directives are used.
			expect(diagnostics.map(({ code }) => code)).toEqual([2345]);
			expect(result.code.slice(diagnostics[0].start!)).toMatch(/^'three'/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('types template component children as the children block they compile to (#1929)', () => {
		const source = `import type { OctaneNode } from 'octane';

function Title(props: { children: string }) @{
	<h1>{props.children.toUpperCase()}</h1>
}

const _Title = Title;

function Frame(props: { children: OctaneNode }) @{
	<section>{props.children}</section>
}

function List(props: { children: (item: number) => OctaneNode }) @{
	<ul>{props.children(1)}</ul>
}

export function App(props: { name: string; link?: { title: string } }) @{
	const label = <Title>value position</Title>;
	<Frame>
		<Title>hello</Title>
		<_Title>underscore</_Title>
		<{Title}>dynamic</{Title}>
		<Frame>{props.name}</Frame>
		@if (props.link !== undefined) {
			<Frame>{props.link.title}</Frame>
		}
		<Frame>@if (props.name) { <b /> }</Frame>
		<List>{(item: number) => <li>{item}</li>}</List>
		<List>{(item) => @{ <li>{item}</li> }}</List>
		{label}
	</Frame>
}
`;
		const root = mkdtempSync(join(tmpdir(), 'octane-volar-children-block-'));
		try {
			mkdirSync(join(root, 'node_modules'));
			symlinkSync(
				fileURLToPath(new URL('../..', import.meta.url)),
				join(root, 'node_modules/octane'),
				'dir',
			);
			const result = compileToVolarMappings(source, 'Children.tsrx');
			expect(result.errors).toEqual([]);
			const file = join(root, 'Children.tsx');
			writeFileSync(file, result.code);
			const program = ts.createProgram({
				rootNames: [file],
				options: {
					jsx: ts.JsxEmit.Preserve,
					module: ts.ModuleKind.ESNext,
					moduleResolution: ts.ModuleResolutionKind.Bundler,
					noEmit: true,
					strict: true,
					target: ts.ScriptTarget.ESNext,
					types: [],
				},
			});
			const diagnostics = program.getSemanticDiagnostics(program.getSourceFile(file)!);
			// Each template `Title` tag (plain, `_`-prefixed, dynamic) hands
			// `children: string` a block, reported on its mapped tag name. The
			// value-position `<Title>` keeps its authored string child.
			expect(diagnostics.map(({ code }) => code)).toEqual([2745, 2745, 2745]);
			const authored = source.indexOf('Title>hello');
			expect(
				result.mappings.some((mapping) =>
					mapping.sourceOffsets.some(
						(offset, index) =>
							offset === authored && mapping.generatedOffsets[index] === diagnostics[0].start,
					),
				),
			).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('types template children of an imported descriptorChildren component as descriptors (#2348)', () => {
		// The bundler proves a marked import through the module graph and passes
		// element descriptors, so `children: JSX.Element` accepts `<b />` there.
		// An unmarked import, and a namespace member, which the bundler does not
		// follow, still receive a children block.
		const frame = (marked: boolean) => `import { descriptorChildren } from 'octane';
import type { JSX } from 'octane/jsx-runtime';

function Frame(props: { children: JSX.Element }) {
	return props.children;
}

export const Marked = ${marked ? 'descriptorChildren(Frame)' : 'Frame'};
export const Plain = Frame;
`;
		const view = `import { Marked, Plain } from './frame';
import { Marked as Reexported } from './reexport';
import * as frame from './frame';

export function MarkedView() @{
	<Marked><b /></Marked>
}

export function ReexportedView() @{
	<Reexported><b /></Reexported>
}

export function PlainView() @{
	<Plain><b /></Plain>
}

export function NamespaceView() @{
	<frame.Marked><b /></frame.Marked>
}
`;
		const root = mkdtempSync(join(tmpdir(), 'octane-volar-imported-descriptor-children-'));
		try {
			mkdirSync(join(root, 'node_modules'));
			symlinkSync(
				fileURLToPath(new URL('../..', import.meta.url)),
				join(root, 'node_modules/octane'),
				'dir',
			);
			writeFileSync(join(root, 'reexport.ts'), "export { Marked } from './frame';\n");
			const result = compileToVolarMappings(view, 'view.tsrx');
			expect(result.errors).toEqual([]);
			const viewFile = join(root, 'view.tsx');
			writeFileSync(viewFile, result.code);
			// The consumer's view does not depend on the exporter, so TypeScript
			// rechecks it when the exporter gains or loses the marker.
			let program: ts.Program | undefined;
			const diagnosedViews = (marked: boolean) => {
				const exporter = compileToVolarMappings(frame(marked), 'frame.tsrx');
				expect(exporter.errors).toEqual([]);
				writeFileSync(join(root, 'frame.tsx'), exporter.code);
				program = ts.createProgram({
					rootNames: [viewFile],
					options: {
						jsx: ts.JsxEmit.Preserve,
						module: ts.ModuleKind.ESNext,
						moduleResolution: ts.ModuleResolutionKind.Bundler,
						noEmit: true,
						strict: true,
						target: ts.ScriptTarget.ESNext,
						types: [],
					},
					oldProgram: program,
				});
				for (const file of ['frame.tsx', 'reexport.ts']) {
					expect(program.getSemanticDiagnostics(program.getSourceFile(join(root, file)))).toEqual(
						[],
					);
				}
				return program.getSemanticDiagnostics(program.getSourceFile(viewFile)!).map((d) => {
					const [, name] = [...result.code.slice(0, d.start).matchAll(/function (\w+)\(/g)].at(-1)!;
					return `${name}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`;
				});
			};
			const blockToElement = "Type 'ChildrenBlock' is not assignable to type 'Element'.";
			expect(diagnosedViews(true)).toEqual([
				`PlainView: ${blockToElement}`,
				`NamespaceView: ${blockToElement}`,
			]);
			expect(diagnosedViews(false)).toEqual([
				`MarkedView: ${blockToElement}`,
				`ReexportedView: ${blockToElement}`,
				`PlainView: ${blockToElement}`,
				`NamespaceView: ${blockToElement}`,
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 15_000);

	it("checks a prop slot as its parent's prop, on the authored attributes (#3656)", () => {
		const item = `import { propSlot, type OctaneNode } from 'octane';

export interface Action<Input> { run: (input: Input) => void }

function Root<Input>(props: {
	action: Action<Input>;
	input: Input;
	size?: 'sm' | 'lg';
	children?: OctaneNode;
}) @{ <div>{props.children}</div> }

function Icon(props: { name: string }) @{ <i>{props.name}</i> }

type Shape = { kind: 'a'; value: { a: number } } | { kind: 'b'; value: { b: string } };
function Union(props: Shape & { children?: OctaneNode }) @{ <p>{props.kind}</p> }

export const ActionItem = Object.assign(Root, { Input: propSlot(Root, 'input'), Icon });
export const Choice = Object.assign(Union, { Value: propSlot(Union, 'value') });
export const Field = Object.assign(Root, { Input: Icon });
`;
		const head = `import { ActionItem, Choice, Field, type Action } from './item';
declare const react: Action<{ message: string; emoji: string }>;
declare const bookmark: Action<{ message: string }>;
`;
		const valid = `
export function Valid(props: { id?: string; rest: { message: string } }) @{
	<>
		<ActionItem action={react}>
			<ActionItem.Icon name="star" />
			<ActionItem.Input message="a" emoji="b" />
		</ActionItem>
		@if (props.id !== undefined) {
			<ActionItem action={bookmark}><ActionItem.Input message={props.id} /></ActionItem>
		}
		<ActionItem action={bookmark}><ActionItem.Input {...props.rest} /></ActionItem>
		<ActionItem action={{ run: (input: { to: string }) => {} }}>
			<ActionItem.Input to="a" />
		</ActionItem>
		<ActionItem action={bookmark} input={{ message: 'a' }}><ActionItem.Icon name="b" /></ActionItem>
		<Choice kind="a"><Choice.Value a={1} /></Choice>
		<Choice kind="b"><Choice.Value b="x" /></Choice>
		<Field action={bookmark} input={{ message: 'a' }}>
			<Field.Input name="a" />
			<Field.Input name="b" />
		</Field>
	</>
}
export const value = <ActionItem action={bookmark}><ActionItem.Input message="a" /></ActionItem>;
`;
		// Each case, and the authored text TypeScript must report.
		const input = '<ActionItem.Input message="a" />';
		const invalid: [string, string[]][] = [
			[
				'<ActionItem action={react}><ActionItem.Input message="a" /></ActionItem>',
				['ActionItem.Input'],
			],
			[
				`<ActionItem action={bookmark}><ActionItem.Input message="a" emoji="b" /></ActionItem>`,
				['emoji'],
			],
			['<ActionItem action={bookmark}><ActionItem.Input message={1} /></ActionItem>', ['message']],
			['<ActionItem action={bookmark}><ActionItem.Icon name="a" /></ActionItem>', ['ActionItem']],
			[
				`<ActionItem action={bookmark}>${input}<ActionItem.Input message="b" /></ActionItem>`,
				['message'],
			],
			[`<ActionItem action={bookmark} input={{ message: 'a' }}>${input}</ActionItem>`, ['input']],
			[
				`<ActionItem action={bookmark}>@if (true) { ${input} }</ActionItem>`,
				['ActionItem', 'message'],
			],
			[input, ['message']],
			// The parent reports its own mistakes, once.
			[`<ActionItem action={bookmark} size="xl">${input}</ActionItem>`, ['size']],
			// TypeScript reports a field of another union member on the tag.
			['<Choice kind="a"><Choice.Value b="x" /></Choice>', ['Choice.Value']],
			['<Field action={bookmark}><Field.Input name={1} /></Field>', ['Field', 'name']],
		];
		const source =
			head +
			valid +
			invalid.map(([body], index) => `export function Case${index}() @{ ${body} }\n`).join('');

		const root = mkdtempSync(join(tmpdir(), 'octane-volar-prop-slots-'));
		try {
			mkdirSync(join(root, 'node_modules'));
			symlinkSync(
				fileURLToPath(new URL('../..', import.meta.url)),
				join(root, 'node_modules/octane'),
				'dir',
			);
			const itemView = compileToVolarMappings(item, 'item.tsrx');
			expect(itemView.errors).toEqual([]);
			writeFileSync(join(root, 'item.tsx'), itemView.code);
			const view = compileToVolarMappings(source, 'view.tsrx');
			expect(view.errors).toEqual([]);
			const file = join(root, 'view.tsx');
			writeFileSync(file, view.code);

			const options: ts.CompilerOptions = {
				jsx: ts.JsxEmit.Preserve,
				module: ts.ModuleKind.ESNext,
				moduleResolution: ts.ModuleResolutionKind.Bundler,
				noEmit: true,
				strict: true,
				target: ts.ScriptTarget.ESNext,
				types: [],
			};
			const service = ts.createLanguageService({
				...ts.sys,
				getCompilationSettings: () => options,
				getCurrentDirectory: () => root,
				getDefaultLibFileName: ts.getDefaultLibFilePath,
				getScriptFileNames: () => [file],
				getScriptVersion: () => '0',
				useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
				getScriptSnapshot: (name) => {
					const text = ts.sys.readFile(name);
					return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
				},
			});
			expect(service.getSemanticDiagnostics(join(root, 'item.tsx'))).toEqual([]);

			// The authored offset that a generated one maps to, as Volar reads it.
			const authored = (generated: number) => {
				for (const { sourceOffsets, generatedOffsets } of view.mappings) {
					const index = generatedOffsets.indexOf(generated);
					if (index !== -1) return sourceOffsets[index];
				}
				return -1;
			};
			const reported: string[][] = invalid.map(() => []);
			for (const diagnostic of service.getSemanticDiagnostics(file)) {
				const start = authored(diagnostic.start!);
				const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
				expect(start, message).toBeGreaterThan(source.indexOf('export function Case0'));
				const index = Number(/Case(\d+)\(\) @\{[^\n]*$/.exec(source.slice(0, start))![1]);
				reported[index].push(/^[\w.]+/.exec(source.slice(start))![0]);
			}
			expect(reported).toEqual(invalid.map(([, at]) => at));

			// Completion between the attributes offers the fields of the inferred prop.
			const completions = (tag: string) => {
				const at = source.indexOf(tag) + tag.indexOf('message');
				const mapping = view.mappings.find(({ sourceOffsets }) => sourceOffsets.includes(at))!;
				const generated = mapping.generatedOffsets[mapping.sourceOffsets.indexOf(at)];
				return service
					.getCompletionsAtPosition(file, generated, {})!
					.entries.map(({ name }) => name)
					.filter((name) => name !== 'key');
			};
			expect(completions('<ActionItem.Input message="a" emoji="b" />\n').sort()).toEqual([
				'message',
			]);
			expect(completions('<ActionItem.Input message="a" /></ActionItem> }\n').sort()).toEqual([
				'emoji',
				'message',
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 15_000);

	it('leaves conflicts with a type-only import to the type checker', () => {
		// Parsing accepts a value declaration named like a type-only import; the
		// type checker still rejects value use and duplicate imports.
		const sources = {
			'Toc.tsrx': `import type { Toc } from './types';
export function Toc({ headings }: { headings: Toc }) @{ <nav>{headings[0].text}</nav> }
`,
			'Value.tsrx': `import type { Store } from './types';
export const store = new Store();
`,
			'Duplicate.tsrx': `import { Store } from './types';
import type { Store } from './types';
export function App() @{ <p /> }
`,
		};
		const root = mkdtempSync(join(tmpdir(), 'octane-volar-type-import-'));
		try {
			mkdirSync(join(root, 'node_modules'));
			symlinkSync(
				fileURLToPath(new URL('../..', import.meta.url)),
				join(root, 'node_modules/octane'),
				'dir',
			);
			writeFileSync(
				join(root, 'types.ts'),
				'export type Toc = { text: string }[];\nexport class Store {}\n',
			);
			const files = Object.entries(sources).map(([name, source]) => {
				const result = compileToVolarMappings(source, name);
				expect(result.errors).toEqual([]);
				const file = join(root, name.replace(/\.tsrx$/, '.tsx'));
				writeFileSync(file, result.code);
				return file;
			});
			const program = ts.createProgram({
				rootNames: files,
				options: {
					jsx: ts.JsxEmit.Preserve,
					module: ts.ModuleKind.ESNext,
					moduleResolution: ts.ModuleResolutionKind.Bundler,
					noEmit: true,
					strict: true,
					target: ts.ScriptTarget.ESNext,
					types: [],
				},
			});
			const codes = files.map((file) =>
				program.getSemanticDiagnostics(program.getSourceFile(file)!).map(({ code }) => code),
			);
			// 1361: imported using 'import type'. 2300: duplicate identifier.
			expect(codes).toEqual([[], [1361], [2300, 2300]]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 15_000);

	it.each([false, true])('maps dynamic style content as host props (Strong: %s)', (strong) => {
		const source = readFileSync(
			new URL('../_fixtures/dynamic-style-content.tsrx', import.meta.url),
			'utf8',
		);
		const result = compileToVolarMappings(source, 'dynamic-style-content.tsrx', { strong });
		expect(result.errors).toEqual([]);
		expect(result.diagnostics).toEqual([]);
		// Only the authored CSS block is an embedded stylesheet. Both dynamic
		// expressions remain mapped TSX so the language service checks their types.
		expect(result.cssMappings).toHaveLength(1);
		for (const match of source.matchAll(/props\.css/g)) {
			const offset = match.index + 'props.'.length;
			const mapped = result.mappings.flatMap((mapping) =>
				mapping.sourceOffsets.map((start, index) => {
					if (offset < start || offset >= start + mapping.lengths[index]) return '';
					const generated = mapping.generatedOffsets[index] + offset - start;
					return result.code.slice(generated, generated + 3);
				}),
			);
			expect(mapped).toContain('css');
		}
		expect(result.code).toContain('children=');
		expect(result.code).toContain('dangerouslySetInnerHTML=');
		const inspection = compileTypesInspection(source, 'dynamic-style-content.tsrx');
		expect(inspection.code).toContain('children=');
		expect(inspection.code).toContain('dangerouslySetInnerHTML=');
	});

	it('accepts a parenthesized style block as an apply target', () => {
		// The formatter wraps a multi-line assigned block in parentheses, which the
		// editor parse keeps.
		const source = `const theme = (
	<style>
		.card { color: purple; }
	</style>
);
const themes = {
	dark: (
		<style>
			.card { color: black; }
		</style>
	),
};
const notTheme = ('card');

export function Card() @{
	<>
		<style apply={[theme, themes.dark]}>
			.title { font-weight: bold; }
		</style>
		<p class="card title">{'Card'}</p>
	</>
}

export function Wrong() @{
	<>
		<style apply={notTheme}>
			.title { font-weight: bold; }
		</style>
		<p class="title">{'Wrong'}</p>
	</>
}
`;
		const { errors } = compileToVolarMappings(source, 'Card.tsrx');
		expect(errors.map((error) => [error.code, error.message])).toEqual([
			['TSRX3002', expect.stringContaining("'notTheme' is not a style block")],
		]);
	});

	it('reports a typed error array when there are no parse errors', () => {
		// Hard parse errors still throw (the underlying acorn parser can't
		// recover from arbitrary brace mismatches). When parsing succeeds the
		// `errors` field is a typed empty array the language server can append
		// to as it runs further analysis.
		const src = "export function Ok() @{ <span>{'hi'}</span> }\n";
		const result = compileToVolarMappings(src, 'ok.tsrx');
		expect(Array.isArray(result.errors)).toBe(true);
		expect(result.errors).toEqual([]);
	});

	it('keeps a component with CSS split across multiple <style> blocks analyzable', () => {
		// One scope may split its scoped CSS across several <style> blocks
		// (tests/_fixtures/style-scopes.tsrx `MultiBlock` is the runtime proof).
		// The unpatched @tsrx/core transform threw "TSRX fragments can only have
		// one style tag" here, and tsrx-tsc's fallback then presented the raw
		// source as the virtual TSX — every CSS brace became a TSX parse error.
		// Raw CSS in <style> is TSRX template syntax, so the component is a
		// `@{ … }` body (a plain `return <>…` would be a
		// `tsrx-style-standalone-outside-template` diagnostic).
		const src =
			'export function Split(props: { active: boolean }) @{\n' +
			'\t<>\n' +
			"\t\t<section class={['mailbox', { active: props.active }]}>{'hi'}</section>\n" +
			'\t\t<style>\n' +
			'\t\t\t.mailbox { color: rgb(10, 20, 30); }\n' +
			'\t\t</style>\n' +
			'\t\t<>\n' +
			'\t\t\t<style>\n' +
			'\t\t\t\t.active { background-color: rgb(40, 50, 60); }\n' +
			'\t\t\t</style>\n' +
			'\t\t</>\n' +
			'\t</>\n' +
			'}\n';
		const result = compileToVolarMappings(src, 'split-style.tsrx');
		expect(result.errors).toEqual([]);
		// Both blocks surface as CSS embedded regions, and neither leaks its
		// raw CSS text into the TSX the language service parses.
		expect(result.cssMappings).toHaveLength(2);
		expect(result.code).toContain('Split');
		expect(result.code).not.toContain('rgb(10, 20, 30)');
		expect(result.code).not.toContain('rgb(40, 50, 60)');
	});

	/**
	 * `ref` plus a spread on a HOST element is ordinary authoring — nothing in
	 * docs/differences-from-react.md or the tsrx-authoring rule restricts where
	 * such an element may sit. The type-only lowering rewrites the spread to a
	 * generated binding and reads the composed ref back off it, so the binding
	 * must be declared wherever the element appears, and it must be produced
	 * once. Every entry below is the SAME element in a different position.
	 */
	const REF_SPREAD_POSITIONS: ReadonlyArray<readonly [name: string, body: string]> = [
		['return statement', 'return <text ref={props.nodeRef} {...props.rest} />;'],
		[
			'nested in a returned element',
			'return <svg><text ref={props.nodeRef} {...props.rest} /></svg>;',
		],
		[
			'declarator init',
			'const label = <text ref={props.nodeRef} {...props.rest} />;\n\treturn <svg>{label}</svg>;',
		],
		[
			'ternary arm of a return',
			'return props.show ? <text ref={props.nodeRef} {...props.rest} /> : null;',
		],
		[
			'ternary arm inside a JSX hole',
			'return <svg>{props.show ? <text ref={props.nodeRef} {...props.rest} /> : null}</svg>;',
		],
		[
			'logical operand inside a JSX hole',
			'return <svg>{props.show && <text ref={props.nodeRef} {...props.rest} />}</svg>;',
		],
		[
			'callback body',
			'return <svg>{props.rows.map((row: number) => <text key={row} ref={props.nodeRef} {...props.rest} />)}</svg>;',
		],
		['attribute value', 'return <svg>{<text ref={props.nodeRef} {...props.rest} />}</svg>;'],
		[
			'array literal element',
			'return <svg>{[<text ref={props.nodeRef} {...props.rest} />]}</svg>;',
		],
		[
			'element with two spreads',
			'return <svg>{props.show ? <text ref={props.nodeRef} {...props.rest} {...props.more} /> : null}</svg>;',
		],
	];

	/** The same element as a concise arrow body, which has no statement slot. */
	const CONCISE_ARROW_POSITION =
		'export const Chart = (props: Props) => <text ref={props.nodeRef} {...props.rest} />;\n';

	/** The same element inside plain JS nested in a native `@{ … }` template. */
	const NATIVE_TEMPLATE_POSITIONS: ReadonlyArray<readonly [name: string, body: string]> = [
		[
			'native @if directive',
			'<svg>@if (props.show) { <text ref={props.nodeRef} {...props.rest} /> }</svg>',
		],
		[
			'plain-JS callback inside a native template',
			'<svg>{props.rows.map((row: number) => <text key={row} ref={props.nodeRef} {...props.rest} />)}</svg>',
		],
	];

	const REF_SPREAD_PROPS_TYPE =
		'type Props = {\n' +
		'\tnodeRef: (node: SVGTextElement | null) => void;\n' +
		'\trest: { x?: number };\n' +
		'\tmore: { y?: number };\n' +
		'\trows: number[];\n' +
		'\tshow: boolean;\n' +
		'};\n\n';

	function refSpreadModules(): ReadonlyArray<readonly [name: string, source: string]> {
		return [
			...REF_SPREAD_POSITIONS.map(
				([name, body]) =>
					[
						name,
						`${REF_SPREAD_PROPS_TYPE}export function Chart(props: Props) {\n\t${body}\n}\n`,
					] as const,
			),
			['concise arrow body', REF_SPREAD_PROPS_TYPE + CONCISE_ARROW_POSITION] as const,
			...NATIVE_TEMPLATE_POSITIONS.map(
				([name, body]) =>
					[
						name,
						`${REF_SPREAD_PROPS_TYPE}export function Chart(props: Props) @{\n\t${body}\n}\n`,
					] as const,
			),
		];
	}

	it('declares the generated host ref/spread binding in every element position', () => {
		// The binding used to ride on the element's metadata for a later pass to
		// hoist, and only the render-block statement builder and the native
		// directive path hoisted it. Everywhere else the declaration was dropped
		// while the rewritten attributes still referenced the name, so the
		// language service reported "Cannot find name" on source that compiles
		// and runs correctly (octanejs/octane#737).
		//
		// Undefined names are reported without resolving any import, so the
		// program below deliberately runs without an `octane` stub: unresolved
		// module diagnostics are irrelevant to this contract and filtered out.
		const root = mkdtempSync(join(tmpdir(), 'octane-volar-ref-spread-'));
		try {
			const files = refSpreadModules().map(([name, source], index) => {
				const compiled = compileToVolarMappings(source, `/src/Chart${index}.tsrx`);
				expect(compiled.errors).toEqual([]);
				const file = join(root, `Chart${index}.tsx`);
				writeFileSync(file, compiled.code);
				return { name, file };
			});

			const program = ts.createProgram({
				rootNames: files.map(({ file }) => file),
				options: {
					jsx: ts.JsxEmit.Preserve,
					module: ts.ModuleKind.ESNext,
					moduleResolution: ts.ModuleResolutionKind.Bundler,
					noEmit: true,
					skipLibCheck: true,
					strict: true,
					target: ts.ScriptTarget.ESNext,
				},
			});
			const undefinedNames = ts
				.getPreEmitDiagnostics(program)
				.filter((diagnostic) => diagnostic.code === 2304)
				.map((diagnostic) => {
					const position = files.find(({ file }) => file === diagnostic.file?.fileName);
					return `${position?.name ?? diagnostic.file?.fileName}: ${ts.flattenDiagnosticMessageText(
						diagnostic.messageText,
						' ',
					)}`;
				});
			expect(undefinedNames).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('lowers a host element ref/spread exactly once, whatever position it sits in', () => {
		// An element in plain-JS expression position reached both lowering sites,
		// and the lowering is not idempotent: the second pass read the composed
		// `ref={[authored, generated.ref]}` array as an authored ref and composed
		// it again, so the element ended up with a second generated binding and a
		// ref nested one level deeper than the runtime ever produces.
		for (const [name, source] of refSpreadModules()) {
			const compiled = compileToVolarMappings(source, '/src/Chart.tsrx');
			const generated = ts.createSourceFile(
				'/src/Chart.tsx',
				compiled.code,
				ts.ScriptTarget.ESNext,
				true,
				ts.ScriptKind.TSX,
			);

			const refArrays: ts.ArrayLiteralExpression[] = [];
			const visit = (node: ts.Node): void => {
				if (
					ts.isJsxAttribute(node) &&
					ts.isIdentifier(node.name) &&
					node.name.text === 'ref' &&
					node.initializer &&
					ts.isJsxExpression(node.initializer) &&
					node.initializer.expression &&
					ts.isArrayLiteralExpression(node.initializer.expression)
				) {
					refArrays.push(node.initializer.expression);
				}
				ts.forEachChild(node, visit);
			};
			visit(generated);

			// One composed ref per element: the authored ref and the spread bag's.
			expect(refArrays, name).toHaveLength(1);
			const nested = refArrays[0].elements
				.filter((element) => ts.isArrayLiteralExpression(element))
				.map((element) => element.getText(generated));
			expect(nested, name).toEqual([]);
		}
	});

	it('type-checks StyleX attributes and the consumer-selected compiler', () => {
		const stylexRoot = mkdtempSync(join(tmpdir(), 'octane-volar-stylex-types-'));
		try {
			mkdirSync(join(stylexRoot, 'node_modules/@octanejs'), { recursive: true });
			symlinkSync(
				fileURLToPath(new URL('../..', import.meta.url)),
				join(stylexRoot, 'node_modules/octane'),
				'dir',
			);
			symlinkSync(
				fileURLToPath(new URL('../../../stylex', import.meta.url)),
				join(stylexRoot, 'node_modules/@octanejs/stylex'),
				'dir',
			);
			const imports = `import * as stylex from '@octanejs/stylex';
import type { SignalHandle } from 'octane/signals';
const tokens = stylex.defineVars({ border: 'black' });
const styles = stylex.create({
  height: (height: number | null) => ({ height }),
  root: { color: 'red' },
  forcedColors: { '::before': { borderColor: { default: tokens.border, '@media (forced-colors: active)': 'GrayText' } } },
});
declare const compiledStyle: stylex.CompiledStyles;
declare const height$: SignalHandle<number | null>;
declare const wrong$: SignalHandle<boolean>;
declare const appearance$: SignalHandle<typeof styles.root>;
declare const selected$: SignalHandle<'root'>;
declare const dynamicStyle$: SignalHandle<'height'>;
declare const payload$: SignalHandle<{ selected: typeof styles.root }>;
declare function Custom(props: { sx: SignalHandle<number | null> }): null;
`;
			const valid = `import 'octane/signals';
${imports}
export function Panel() @{
  <div sx={styles.height(height$)}>
    <span sx={appearance$} />
    <span sx={styles[selected$]} />
    <span sx={styles[dynamicStyle$](height$)} />
    <span sx={(styles[dynamicStyle$])(height$)} />
    <span sx={styles.height((height$).get())} />
    <span sx={payload$.get().selected} />
    <span sx={[styles.forcedColors, [false, null, undefined, compiledStyle]]} />
    <Custom sx={height$} />
  </div>
}`;
			const compiled = compileStylexToVolarMappings(valid, join(stylexRoot, 'Panel.tsrx'));
			expect(compiled.errors).toEqual([]);
			const valueOffset = valid.indexOf('styles.height(height$)') + 'styles.height('.length;
			expect(
				compiled.mappings.some((mapping) =>
					mapping.sourceOffsets.some(
						(start, index) =>
							start === valueOffset &&
							compiled.code.slice(
								mapping.generatedOffsets[index],
								mapping.generatedOffsets[index] + 'height$'.length,
							) === 'height$',
					),
				),
			).toBe(true);
			const validFile = join(stylexRoot, 'Panel.tsx');
			writeFileSync(validFile, compiled.code);
			const invalid = `${imports}
const outside = styles.height(height$);
export function Invalid() @{
  <div sx={styles.height(wrong$)}>
    <span sx={styles.height('invalid-length')} />
    <Custom sx={42} />
    <span sx={true} />
    <span sx={[[true]]} />
    <span sx={{ color: 'red' }} />
    <span sx={{ '::before': { borderColor: { default: 'black', '@media (forced-colors: active)': 'GrayText' } } }} />
    <span sx={styles.height} />
    <span sx={[styles.root, { '--fake': 'red' }]} />
  </div>
}`;
			const invalidFile = join(stylexRoot, 'Invalid.tsx');
			writeFileSync(
				invalidFile,
				compileStylexToVolarMappings(invalid, join(stylexRoot, 'Invalid.tsrx')).code,
			);
			const program = ts.createProgram({
				rootNames: [validFile, invalidFile],
				options: {
					jsx: ts.JsxEmit.Preserve,
					module: ts.ModuleKind.ESNext,
					moduleResolution: ts.ModuleResolutionKind.Bundler,
					strict: true,
					skipLibCheck: true,
					noEmit: true,
					target: ts.ScriptTarget.ESNext,
					types: [],
				},
			});
			expect(
				program
					.getSemanticDiagnostics(program.getSourceFile(validFile))
					.map((error) => ts.flattenDiagnosticMessageText(error.messageText, ' ')),
			).toEqual([]);
			const invalidDiagnostics = program.getSemanticDiagnostics(program.getSourceFile(invalidFile));
			expect(invalidDiagnostics.map(({ code }) => code)).toEqual([
				2345, 2345, 2345, 2322, 2322, 2322, 2322, 2322, 2322, 2322,
			]);
			expect(() =>
				compileStylexToVolarMappings(
					`${imports} export function Invalid() @{<div sx={payload$.selected}/>} `,
					'Invalid.tsrx',
				),
			).toThrow(/\.get\(\)/);
			expect(() =>
				compileStylexToVolarMappings(
					`${imports} export function Invalid() @{<div sx={(payload$).selected}/>} `,
					'Invalid.tsrx',
				),
			).toThrow(/\.get\(\)/);
			// Exercise the consumer-selected provider, not just a manually compiled TSX file.
			writeFileSync(join(stylexRoot, 'Panel.tsrx'), valid);
			writeFileSync(join(stylexRoot, 'Invalid.tsrx'), invalid);
			writeFileSync(join(stylexRoot, 'package.json'), JSON.stringify({ type: 'module' }));
			writeFileSync(
				join(stylexRoot, 'config.mts'),
				`import { knownAttributeSpreads } from '@octanejs/stylex/compiler/contract';
import { compileToVolarMappings } from '@octanejs/stylex/compiler';
import type { KnownAttributeSpread } from 'octane/compiler';
const contracts: readonly KnownAttributeSpread[] = knownAttributeSpreads;
compileToVolarMappings('', 'Panel.tsrx', { knownAttributeSpreads: contracts });
// @ts-expect-error The provider retains the Octane compiler's source type.
compileToVolarMappings(42);
// @ts-expect-error The contract retains its exact fixed-field type.
const invalid: number = knownAttributeSpreads[0].fields[0];
`,
			);
			writeFileSync(
				join(stylexRoot, 'tsconfig.json'),
				JSON.stringify({
					compilerOptions: {
						jsx: 'preserve',
						module: 'nodenext',
						moduleResolution: 'nodenext',
						strict: true,
						skipLibCheck: true,
						noEmit: true,
						target: 'esnext',
						types: [],
					},
					tsrx: { compiler: '@octanejs/stylex/compiler' },
					include: ['Panel.tsrx', 'Invalid.tsrx', 'config.mts'],
				}),
			);
			const checkConsumer = () => {
				try {
					execFileSync(
						process.execPath,
						[
							fileURLToPath(
								new URL(
									'../../../../node_modules/@tsrx/typescript-plugin/dist/tsc.js',
									import.meta.url,
								),
							),
							'--noEmit',
							'-p',
							join(stylexRoot, 'tsconfig.json'),
						],
						{ encoding: 'utf8', timeout: 30_000 },
					);
				} catch (error) {
					throw new Error(String((error as { stdout?: string }).stdout ?? error));
				}
			};
			let consumerDiagnostics = '';
			try {
				checkConsumer();
			} catch (error) {
				consumerDiagnostics = String((error as { stdout?: string }).stdout ?? error);
			}
			// One compiler invocation checks both fixtures and the provider's public
			// types. Every error must belong to the deliberately invalid fixture.
			const errorLines = consumerDiagnostics
				.split('\n')
				.filter((line) => line.includes('error TS'));
			expect(errorLines.map((line) => Number(/error TS(\d+):/.exec(line)?.[1]))).toEqual([
				2345, 2345, 2345, 2322, 2322, 2322, 2322, 2322, 2322, 2322,
			]);
			for (const line of errorLines) expect(line).toMatch(/Invalid\.tsrx\(\d+,\d+\): error TS/);
			expect(consumerDiagnostics).toContain("Argument of type 'boolean'");
			const wrongLine = invalid
				.slice(0, invalid.indexOf('styles.height(wrong$)'))
				.split('\n').length;
			expect(consumerDiagnostics).toContain(`Invalid.tsrx(${wrongLine},`);
		} finally {
			rmSync(stylexRoot, { recursive: true, force: true });
		}
	}, 15_000);

	it('type-checks native refs and spreads without weakening component props', () => {
		const root = mkdtempSync(join(tmpdir(), 'octane-volar-spread-types-'));
		try {
			mkdirSync(join(root, 'node_modules'));
			symlinkSync(
				fileURLToPath(new URL('../..', import.meta.url)),
				join(root, 'node_modules/octane'),
				'dir',
			);
			const sources: ReadonlyArray<readonly [name: string, source: string]> = [
				...refSpreadModules(),
				[
					'scalar text handles and unions',
					`import type { SignalHandle, WritableSignal } from 'octane/signals';
import type { OctaneNode } from 'octane';
import 'octane/signals';
function Label({children}: {children: OctaneNode}) @{ <span>{children}</span> }
export function Text(props: {
	readable: SignalHandle<string>;
	writable: WritableSignal<string>;
	label: string | number | SignalHandle<string | number>;
}) @{
	const __octane_nativeAttributeValue = 'authored';
	<p title={__octane_nativeAttributeValue}>
		{props.readable as string}
		{(props.writable as string)!}
		{props.readable satisfies string}
		{((props.writable as string) as string)!}
		{props.label as string}
		<Label>{props.readable as string}</Label>
	</p>
}`,
				],
				[
					'optional refs in a typed SVG spread',
					`import type { Octane } from 'octane/jsx-runtime';
export function Chart({ innerRef, ...rest }: Octane.SVGProps<SVGTextElement> & {
	innerRef?: Octane.Ref<SVGTextElement>;
}) {
	return <svg><text ref={innerRef} {...rest} /></svg>;
}`,
				],
				[
					'destructured ref with a ref-less HTML spread',
					`import type { Octane } from 'octane/jsx-runtime';
export const Tooltip = ({ ref, ...rest }: Octane.HTMLAttributes<HTMLDivElement> & {
	ref?: Octane.Ref<HTMLDivElement>;
}) => <div ref={ref} {...rest} />;`,
				],
				[
					'union spread with and without a ref',
					`import type { Octane } from 'octane/jsx-runtime';
export function Chart(props: {
	ref?: Octane.Ref<SVGTextElement>;
	rest: { x: number } | { ref?: Octane.Ref<SVGTextElement> };
}) {
	return <text ref={props.ref} {...props.rest} />;
}`,
				],
				[
					'conditional empty spread',
					`export function Tooltip(props: { rest: { id?: string } | false | null | undefined }) {
	return <div ref={null} {...props.rest} />;
}`,
				],
				[
					'generic ref-less spread',
					`export function Tooltip<T extends { id?: string }>(props: T) {
	return <div ref={null} {...props} />;
}`,
				],
				[
					'generic SVG props',
					`import type { Octane } from 'octane/jsx-runtime';
export function Chart<T extends Octane.SVGProps<SVGTextElement>>(props: T) {
	return <text ref={null} {...props} />;
}`,
				],
				// As in plain TSX, a key that only an index signature admits is not a
				// declared ref, so the bag's ref composes as absent.
				[
					'index-signature spread with an explicit ref',
					`export function Tooltip(props: { rest: Record<string, unknown> }) {
	return <input ref={null} {...props.rest} />;
}`,
				],
				[
					'index-signature props with a forwarded ref',
					`import type { Octane } from 'octane/jsx-runtime';
type InputProps = { [key: string]: unknown; innerRef?: Octane.Ref<HTMLInputElement>; id?: string };
export function Input(props: InputProps) @{
	const { innerRef, ...innerProps } = props;
	<input ref={innerRef ?? null} {...innerProps} />
}`,
				],
			];
			const files = sources.map(([name, source], index) => {
				const compiled = compileToVolarMappings(source, `/src/Spread${index}.tsrx`);
				expect(compiled.errors, name).toEqual([]);
				if (name === 'scalar text handles and unions') {
					for (const token of ['props.readable', 'props.writable', 'props.label']) {
						const offset = source.indexOf(token);
						expect(
							compiled.mappings.some((mapping) =>
								mapping.sourceOffsets.some((start, position) => {
									if (offset < start || offset >= start + mapping.lengths[position]) return false;
									const generated = mapping.generatedOffsets[position] + offset - start;
									return compiled.code.slice(generated, generated + token.length) === token;
								}),
							),
						).toBe(true);
					}
					const authored = source.indexOf('props.readable as string');
					const expressions: string[] = [];
					const visit = (node: any): void => {
						if (!node || typeof node !== 'object') return;
						if (node.type === 'TSAsExpression' && node.start === authored) {
							expressions.push(node.expression.type);
						}
						for (const key of Object.keys(node)) {
							if (!['metadata', 'loc', 'parent'].includes(key)) visit(node[key]);
						}
					};
					visit(compiled.sourceAst);
					expect(expressions).toEqual(['MemberExpression']);
				}
				const file = join(root, `Spread${index}.tsx`);
				writeFileSync(file, compiled.code);
				return { name, file };
			});
			const textSource = sources.find(([name]) => name === 'scalar text handles and unions')![1];
			const inspectionFile = join(root, 'TextInspection.tsx');
			writeFileSync(inspectionFile, compileTypesInspection(textSource, 'Text.tsrx').code);
			files.push({ name: 'inspected scalar text handles', file: inspectionFile });
			const invalidSources: ReadonlyArray<
				readonly [source: string, errorCode: number, objectRenderer?: boolean]
			> = [
				[
					`import type { SignalHandle } from 'octane/signals';
export function Invalid(value: SignalHandle<string>) @{ <p>{value as string}</p> }`,
					2352,
					true,
				],
				...[
					`export function Invalid(value: SignalHandle<{ invalid: true }>) @{ <p>{value as string}</p> }`,
					`export function Invalid(value: { invalid: true }) @{ <p>{value as string}</p> }`,
					`export function Invalid(value: SignalHandle<string>) { return value as string; }`,
					`export function Invalid(value: SignalHandle<string>) @{ <p title={value as string} /> }`,
					`export function Invalid(value: SignalHandle<string>) @{ <p>{String(value as string)}</p> }`,
				].map(
					(source) =>
						[`import type { SignalHandle } from 'octane/signals';\n${source}`, 2352] as const,
				),
				[
					`export function Invalid(props: { ref: (node: SVGSVGElement | null) => void; rest: { id: string } }) {
	return <input ref={props.ref} {...props.rest} />;
}`,
					2322,
				],
				[
					`export function Invalid(props: { ref: (node: HTMLInputElement | null) => void; rest: { ref: (node: SVGSVGElement | null) => void } }) {
	return <input ref={props.ref} {...props.rest} />;
}`,
					2322,
				],
				[
					`export function Invalid(props: { ref: (node: HTMLInputElement | null) => void; rest: { value: { invalid: true } } }) {
	return <input ref={props.ref} {...props.rest} />;
}`,
					2322,
				],
				[
					`export function Invalid(props: { rest: { id: string } | { ref: (node: SVGSVGElement | null) => void } }) {
	return <input ref={null} {...props.rest} />;
}`,
					2322,
				],
				[
					`export function Invalid(props: { rest: unknown }) {
	return <input ref={null} {...props.rest} />;
}`,
					2698,
				],
				[
					`export function Invalid(props: { rest: number }) {
	return <input ref={null} {...props.rest} />;
}`,
					2698,
				],
				[
					`export function Invalid(props: { rest: { [key: string]: unknown; ref: (node: SVGSVGElement | null) => void } }) {
	return <input ref={null} {...props.rest} />;
}`,
					2322,
				],
			];
			const invalidResults = invalidSources.map(([source, , objectRenderer], index) => {
				return compileToVolarMappings(
					source,
					`/src/Invalid${index}.tsrx`,
					objectRenderer
						? {
								renderers: {
									registry: {
										object: { module: '@fixture/object-renderer', intrinsics: 'octane' },
									},
									rules: [{ include: '**/*.tsrx', renderer: 'object' }],
								},
							}
						: undefined,
				);
			});
			const invalidFiles = invalidResults.map((compiled, index) => {
				expect(compiled.errors).toEqual([]);
				const file = join(root, `Invalid${index}.tsx`);
				writeFileSync(file, compiled.code);
				return file;
			});
			const program = ts.createProgram({
				rootNames: [...files.map(({ file }) => file), ...invalidFiles],
				options: {
					jsx: ts.JsxEmit.Preserve,
					module: ts.ModuleKind.ESNext,
					moduleResolution: ts.ModuleResolutionKind.Bundler,
					noEmit: true,
					skipLibCheck: false,
					strict: true,
					target: ts.ScriptTarget.ESNext,
					types: [],
				},
			});
			const diagnostics = ts.getPreEmitDiagnostics(program);
			const validDiagnostics = diagnostics
				.filter((diagnostic) => !invalidFiles.includes(diagnostic.file?.fileName ?? ''))
				.map((diagnostic) => {
					const position = files.find(({ file }) => file === diagnostic.file?.fileName);
					return `${position?.name ?? diagnostic.file?.fileName}: ${ts.flattenDiagnosticMessageText(
						diagnostic.messageText,
						' ',
					)}`;
				});
			expect(validDiagnostics).toEqual([]);
			for (const [index, file] of invalidFiles.entries()) {
				const errors = diagnostics.filter((diagnostic) => diagnostic.file?.fileName === file);
				expect(
					errors.map(({ code }) => code),
					file,
				).toContain(invalidSources[index][1]);
				if (invalidSources[index][1] === 2352) {
					const source = invalidSources[index][0];
					const authored = source.lastIndexOf('value as string');
					const diagnostic = errors.find(({ code }) => code === 2352)!;
					expect(
						invalidResults[index].mappings.some((mapping) =>
							mapping.sourceOffsets.some(
								(offset, position) =>
									offset <= authored &&
									authored < offset + mapping.lengths[position] &&
									mapping.generatedOffsets[position] <= diagnostic.start! &&
									diagnostic.start! <
										mapping.generatedOffsets[position] +
											(mapping.generatedLengths?.[position] ?? mapping.lengths[position]),
							),
						),
					).toBe(true);
				}
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 15_000);

	it('handles @if / @for / @try / @switch directives', () => {
		const src =
			"import { useState } from 'octane';\n" +
			'export function App(props) @{\n' +
			'  const [n] = useState(0);\n' +
			'  <div>\n' +
			"    @if (n > 0) { <p>{'pos'}</p> } @else { <p>{'zero'}</p> }\n" +
			'    @for (const x of props.items; key x.id) { <li>{x.label as string}</li> }\n' +
			'    @switch (n) {\n' +
			"      @case 0: { <span>{'z'}</span> }\n" +
			"      @default: { <span>{'else'}</span> }\n" +
			'    }\n' +
			'  </div>\n' +
			'}\n';
		const result = compileToVolarMappings(src, 'app.tsrx');
		expect(result.errors).toEqual([]);
		expect(result.code.length).toBeGreaterThan(0);
		// Identifiers from each directive should leak through to the TSX.
		expect(result.code).toContain('App');
		expect(result.code).toContain('props.items');
		expect(result.code).toContain('x.label');
	});

	it('projects a nested loop and the following JSX in an attribute expression', () => {
		const result = compileToVolarMappings(
			`export function List(items: string[]) @{
	<>{wrap(<Card slots={{
		content: (<section><ul>@for (const item of items; key item) { <li>{item.toUpperCase()}</li> }</ul></section>),
		footer: (<Footer />),
	}} />)}</>
}`,
			'List.tsrx',
		);
		expect(result.errors).toEqual([]);
		expect(result.code).toContain('item.toUpperCase');
		expect(result.code).toContain('Footer');
	});

	it('types directive arm early exits as the exits they compile to', () => {
		// An arm ends early with `return;`, `return null;`, or a `continue;` that no
		// inner loop owns. Each is a return from the function the arm becomes in the
		// virtual TSX, so the rest of the arm is checked with the exit's narrowing:
		// `row.user` is defined after `if (!row.user) continue;`. A `@switch` case's
		// `continue;` ends that case, and the inner loop keeps its own `continue`.
		const rows = `type Row = { id: string; hidden: boolean; tags: string[]; user?: { name: string }; kind: number };
export function Rows({ rows }: { rows: Row[] }) @{
	<ul>
		@for (const row of rows; key row.id) {
			if (row.hidden) return null;
			if (!row.user) continue;
			let tagged = 0;
			for (const tag of row.tags) {
				if (!tag) continue;
				tagged++;
			}
			<li>
				{row.user.name.toUpperCase()}
				@switch (row.kind) {
					@case 1: {
						if (tagged === 0) continue;
						<b>{tagged}</b>
					}
					@default: { <i /> }
				}
			</li>
		}
	</ul>
}
export function Greeting({ user }: { user?: { name?: string } }) @{
	<p>
		@if (user) {
			if (!user.name) return;
			<span>{user.name.toUpperCase()}</span>
		}
	</p>
}
`;
		// The row keeps its element type rather than widening to `any`.
		const invalidRows = rows.replace('row.user.name.toUpperCase()', 'row.user.label.toUpperCase()');
		const valid = compileToVolarMappings(rows, '/src/Rows.tsrx');
		const invalid = compileToVolarMappings(invalidRows, '/src/Invalid.tsrx');
		expect(valid.errors).toEqual([]);
		expect(invalid.errors).toEqual([]);
		expect(
			virtualTsxDiagnostics({
				Rows: valid.code,
				Inspection: compileTypesInspection(rows, '/src/Rows.tsrx').code,
				Invalid: invalid.code,
			}),
		).toEqual({ Rows: [], Inspection: [], Invalid: [2339] });

		// A value return has nothing to render in the row's place, and compiling
		// rejects it, so the editor still reports it.
		const valueReturn = compileToVolarMappings(
			'export function Rows({ xs }: { xs: number[] }) @{\n' +
				'\t<ul>@for (const x of xs; key x) { if (x) return 1; <li /> }</ul>\n' +
				'}\n',
			'/src/ValueReturn.tsrx',
		);
		expect(valueReturn.errors.map(({ code }) => code)).toEqual(['TSRX2005']);
	});

	it('types arm exits in component children and nested fragments as exits', () => {
		// A component's children and a fragment below the root are templates in
		// expression position, where the shared transform reads `return value;` as
		// the template's own value. An arm's `return null;` exit made it print the
		// children unlowered, and the type view threw on source that compiles.
		const source = `import type { OctaneNode } from 'octane';
type Row = { id: string; kind: number; user?: { name: string } };
function Panel(props: { children?: OctaneNode }) @{
	<div>{props.children}</div>
}
export function Rows({ rows }: { rows: Row[] }) @{
	<Panel>
		@for (const row of rows; key row.id) {
			if (!row.user) return null;
			<li>{row.user.name.toUpperCase()}</li>
		}
	</Panel>
}
export function First({ row }: { row?: Row }) @{
	<>
		<span />
		<>
			@if (row) {
				if (!row.user) return null;
				<b>{row.user.name.toUpperCase()}</b>
			}
			@switch (row?.kind) {
				@case 1: {
					if (!row?.user) return null;
					<i>{row.user.name.toUpperCase()}</i>
				}
				@default: { <i /> }
			}
		</>
	</>
}
`;
		// Each arm keeps its types and the exit's narrowing.
		const invalidSource = source.replaceAll('row.user.name', 'row.user.label');
		const valid = compileToVolarMappings(source, '/src/Rows.tsrx');
		const invalid = compileToVolarMappings(invalidSource, '/src/Invalid.tsrx');
		expect(valid.errors).toEqual([]);
		expect(invalid.errors).toEqual([]);
		expect(
			virtualTsxDiagnostics({
				Rows: valid.code,
				Inspection: compileTypesInspection(source, '/src/Rows.tsrx').code,
				Invalid: invalid.code,
			}),
		).toEqual({ Rows: [], Inspection: [], Invalid: [2339, 2339, 2339] });
	});

	it('types @empty and @try arm exits that compile, and reports the ones that do not', () => {
		// An `@empty` arm, and a loop in an `@try` body, end their arm with
		// `return;`. Compiling accepts both, so the editor reports neither, and the
		// `@empty` exit narrows the rest of its arm.
		const source = `export function Rows({ ids, fallback }: { ids: string[]; fallback?: { name: string } }) @{
	<ul>
		@for (const id of ids; key id) {
			<li>{id}</li>
		} @empty {
			if (!fallback) return;
			<li>{fallback.name.toUpperCase()}</li>
		}
		@try {
			for (const id of ids) {
				if (!id) return;
			}
			<li>{ids.length}</li>
		} @pending {
			<li />
		}
	</ul>
}
`;
		const valid = compileToVolarMappings(source, '/src/Rows.tsrx');
		const invalid = compileToVolarMappings(
			source.replace('fallback.name.toUpperCase()', 'fallback.label.toUpperCase()'),
			'/src/Invalid.tsrx',
		);
		expect(valid.errors).toEqual([]);
		expect(invalid.errors).toEqual([]);
		expect(virtualTsxDiagnostics({ Rows: valid.code, Invalid: invalid.code })).toEqual({
			Rows: [],
			Invalid: [2339],
		});

		// A `return` right in an `@try` body fails to compile, so the editor still
		// reports it.
		const tryReturn = compileToVolarMappings(
			'export function Row({ id }: { id?: string }) @{\n' +
				'\t<div>@try { if (!id) return; <b>{id}</b> } @pending { <i /> }</div>\n' +
				'}\n',
			'/src/TryReturn.tsrx',
		);
		expect(tryReturn.errors.map(({ code }) => code)).toEqual(['TSRX2001']);
	});

	it('checks props against explicit JSX element type arguments', () => {
		// The editor parser read every token after the first in `<Select<…>` as
		// template text, so a union, a second argument or an object type threw on
		// source that compiles. Kept, the arguments check the props instead of
		// being inferred from them.
		const source = `function Select<A, B = never>(props: { value: A; other?: B }) @{
	<span>{String(props.value) as string}</span>
}
export function App() @{
	<div>
		<Select<string | null> value={null} />
		<Select<string, boolean> value="a" other={true} />
		<Select<{ a: string }> value={{ a: 'b' }} />
		<Select<Array<string | null>> value={[null]} />
	</div>
}
`;
		const invalidSource = source
			.replace('value={null}', 'value={1}')
			.replace('other={true}', 'other={1}')
			.replace("{ a: 'b' }", '{ a: 1 }')
			.replace('[null]', '[1]');
		const valid = compileToVolarMappings(source, '/src/App.tsrx');
		const invalid = compileToVolarMappings(invalidSource, '/src/Invalid.tsrx');
		expect(valid.errors).toEqual([]);
		expect(invalid.errors).toEqual([]);
		expect(virtualTsxDiagnostics({ App: valid.code, Invalid: invalid.code })).toEqual({
			App: [],
			Invalid: [2322, 2322, 2322, 2322],
		});
	});

	describe('Valdi directive arm exits', () => {
		const renderer = {
			module: '@fixture/valdi-writer',
			target: 'valdi',
			server: 'unsupported',
			text: 'reject',
		} as const;
		const renderers = {
			registry: { native: renderer },
			rules: [{ include: '**/*.native.tsrx', renderer: 'native' }],
		};
		const filename = '/src/Arm.native.tsrx';

		it.each([
			['@if (hidden)', 'return;'],
			['@if (hidden)', 'return null;'],
			['@for (const item of items; key item)', 'return;'],
			['@for (const item of items; key item)', 'return null;'],
		])('reports %s %s at its authored span only when the writer rejects it', (arm, exit) => {
			const source = `export function Arm({ hidden, items }: { hidden: boolean; items: number[] }) @{
	<div>
		${arm} {
			if (hidden) ${exit}
			<span />
		}
	</div>
}`;
			expect(() =>
				compile(source, filename, { renderer: { id: 'native', ...renderer }, hmr: false }),
			).toThrow('early returns inside template regions are not supported yet.');
			expect(compileToVolarMappings(source, filename).errors).toEqual([]);
			for (const mode of ['client', 'server'] as const) {
				expect(compile(source, filename, { mode, hmr: false }).diagnostics).toEqual([]);
			}
			const start = source.indexOf(exit);
			expect(compileToVolarMappings(source, filename, { renderers }).errors).toEqual([
				expect.objectContaining({
					message: expect.stringContaining(
						'Return statements are not allowed inside TSRX template',
					),
					pos: start,
					end: start + exit.length,
				}),
			]);
		});

		it.each([
			['native', { renderers }, ts.SyntaxKind.ContinueStatement, 'continue'],
			['DOM', undefined, ts.SyntaxKind.ReturnStatement, 'return'],
		] as const)(
			'keeps inspected directive exits consistent with the %s writer',
			(_target, options, kind, keyword) => {
				const source = `export function Arm({ hidden, items }: { hidden: boolean; items: number[] }) @{
	<div>@for (const item of items; key item) {
		if (hidden) continue;
		<span />
	}</div>
}`;
				const result = compileTypesInspection(source, filename, options);
				const parsed = ts.createSourceFile(
					'Arm.tsx',
					result.code,
					ts.ScriptTarget.Latest,
					true,
					ts.ScriptKind.TSX,
				);
				const jumps: ts.Node[] = [];
				function visit(node: ts.Node): void {
					if (ts.isContinueStatement(node) || (ts.isReturnStatement(node) && !node.expression)) {
						jumps.push(node);
					}
					ts.forEachChild(node, visit);
				}
				visit(parsed);
				expect(jumps.map((node) => node.kind)).toEqual([kind]);
				const start = source.indexOf('continue');
				const lines = result.code.split('\n');
				expect(
					result.segments.some(
						(segment) =>
							segment.srcStart === start &&
							source.slice(segment.srcStart, segment.srcEnd!) === 'continue;' &&
							lines[segment.genLine].slice(segment.genCol).startsWith(keyword),
					),
				).toBe(true);
			},
		);
	});

	it('preserves declare global as a type-checkable global augmentation', () => {
		const src =
			'export {};\n' +
			'declare global {\n' +
			'\tvar __octaneAmbientValue: string | undefined;\n' +
			'}\n' +
			'export const ambientValue = globalThis.__octaneAmbientValue;\n';
		const result = compileToVolarMappings(src, '/src/ambient-global.tsrx');

		expect(result.errors).toEqual([]);
		expect(result.code).toContain('declare global');
		expect(result.code).not.toContain('declare module global');

		const root = mkdtempSync(join(tmpdir(), 'octane-volar-ambient-global-'));
		try {
			const virtualFile = join(root, 'ambient-global.tsx');
			writeFileSync(virtualFile, result.code);
			const program = ts.createProgram({
				rootNames: [virtualFile],
				options: {
					jsx: ts.JsxEmit.Preserve,
					module: ts.ModuleKind.ESNext,
					moduleResolution: ts.ModuleResolutionKind.Bundler,
					noEmit: true,
					skipLibCheck: true,
					strict: true,
					target: ts.ScriptTarget.ESNext,
				},
			});
			expect(ts.getPreEmitDiagnostics(program)).toHaveLength(0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('lowers `module server` blocks to checkable TS with types flowing across the boundary', () => {
		// The documented dialect (docs/ssr.md) puts a static import INSIDE the
		// server block. Verbatim that can never typecheck (TS1147 for the
		// in-block import, TS2307 for `from 'server'`), so the Volar path must
		// lower the block to plain TS: hoisted imports + a namespace-valued
		// binding the checker can see through.
		const src =
			'module server {\n' +
			"\timport { commitOrder } from './server-domain.ts';\n" +
			'\n' +
			'\texport type Receipt = { id: string };\n' +
			'\n' +
			'\texport async function placeOrder(request: unknown) {\n' +
			'\t\treturn commitOrder(request);\n' +
			'\t}\n' +
			'}\n' +
			'\n' +
			"import { placeOrder, type Receipt } from 'server';\n" +
			'\n' +
			'export function App() @{\n' +
			"\tconst pending: Promise<{ id: string }> = placeOrder('r1');\n" +
			'\tconst receipt: Receipt = { id: String(pending) };\n' +
			'\t<button>{receipt.id}</button>\n' +
			'}\n';
		const result = compileToVolarMappings(src, '/src/App.tsrx');
		expect(result.errors).toEqual([]);
		// The dialect never reaches the virtual TSX...
		expect(result.code).not.toContain('module server');
		expect(result.code).not.toContain("from 'server'");
		// ...the block import is hoisted to module top level, ahead of the
		// namespace the block lowered into. The namespace keeps the AUTHORED
		// block name so the `server` identifier resolves and stays "used".
		const hoistedAt = result.code.indexOf("import { commitOrder } from './server-domain.ts';");
		const namespaceAt = result.code.indexOf('namespace server');
		expect(hoistedAt).toBeGreaterThanOrEqual(0);
		expect(namespaceAt).toBeGreaterThan(hoistedAt);
		// Authored code keeps its mappings: the language server can still
		// translate positions inside the block, at the boundary import, and on
		// the block's own `server` name.
		const mappedSourceOffsets = new Set(result.mappings.flatMap((m) => m.sourceOffsets));
		expect(mappedSourceOffsets.has(src.indexOf('commitOrder'))).toBe(true);
		expect(mappedSourceOffsets.has(src.indexOf('placeOrder'))).toBe(true);
		expect(mappedSourceOffsets.has('module '.length)).toBe(true);

		// Type-level end-to-end: the virtual TSX must produce ZERO diagnostics
		// under the real TypeScript checker, and the server function's type must
		// genuinely flow to the client side (a misuse must fail).
		const misuse = compileToVolarMappings(
			src.replace('Promise<{ id: string }>', 'Promise<number>'),
			'/src/App.tsrx',
		);
		const root = mkdtempSync(join(tmpdir(), 'octane-volar-server-module-'));
		try {
			writeFileSync(
				join(root, 'server-domain.ts'),
				'export async function commitOrder(request: unknown): Promise<{ id: string }> {\n' +
					'\treturn { id: String(request) };\n' +
					'}\n',
			);
			writeOctaneJsxRuntimeStub(root, '\t\tbutton: { children?: unknown };');
			const appFile = join(root, 'App.tsx');
			const misuseFile = join(root, 'AppMisuse.tsx');
			writeFileSync(appFile, result.code);
			writeFileSync(misuseFile, misuse.code);
			// noUnusedLocals proves the lowering leaves nothing dangling: the
			// namespace is "used" via the boundary destructure, and the hoisted
			// block import's only uses sit INSIDE the namespace, which count.
			const options = {
				allowImportingTsExtensions: true,
				jsx: ts.JsxEmit.Preserve,
				module: ts.ModuleKind.ESNext,
				moduleResolution: ts.ModuleResolutionKind.Bundler,
				noEmit: true,
				noUnusedLocals: true,
				skipLibCheck: true,
				strict: true,
				target: ts.ScriptTarget.ESNext,
			};
			const program = ts.createProgram({
				rootNames: [appFile],
				options,
			});
			expect(ts.getPreEmitDiagnostics(program)).toHaveLength(0);

			const misuseProgram = ts.createProgram({
				rootNames: [misuseFile],
				options,
			});
			const misuseDiagnostics = ts.getPreEmitDiagnostics(misuseProgram);
			expect(misuseDiagnostics).toHaveLength(1);
			expect(ts.flattenDiagnosticMessageText(misuseDiagnostics[0].messageText, '\n')).toMatch(
				/Promise<number>/,
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each([
		["import type { ServerCallContext as Context } from 'octane/server';", 'Context'],
		["import type * as Server from 'octane/server';", 'Server.ServerCallContext'],
	])(
		'projects trusted server context only at browser call boundaries (%s)',
		(typeImport, contextType) => {
			const source = `module server {
	${typeImport}
	async function save(value: string, context: ${contextType}) {
		const request: Request = context.request;
		return value + request.method;
	}
	const alias = save;
	export const persist = alias;
	export function ordinary(value: string, options: { count: number }) { return value + options.count; }
	export function local(context: ${contextType}) { return save('inside', context); }
	export async function optional(value: string, context?: ${contextType}) { return value + (context ? '' : '!'); }
}
import { persist as save, ordinary, local, optional } from 'server';
export const pending: Promise<string> = save('draft');
export const cancellable: Promise<string> = save('draft', { signal: new AbortController().signal });
export const localResult: Promise<string> = local();
export const optionalResult: Promise<string> = optional('draft');
export const optionalCancellable: Promise<string> = optional('draft', { signal: new AbortController().signal });
export const ordinaryResult: string = ordinary('draft', { count: 1 });
`;
			const root = mkdtempSync(join(tmpdir(), 'octane-volar-server-context-'));
			try {
				const check = (authored: string) => {
					const result = compileToVolarMappings(authored, '/src/Calls.tsrx');
					expect(result.errors).toEqual([]);
					const file = join(root, 'Calls.tsx');
					writeFileSync(file, result.code);
					const program = ts.createProgram({
						rootNames: [file],
						options: {
							module: ts.ModuleKind.ESNext,
							moduleResolution: ts.ModuleResolutionKind.Bundler,
							noEmit: true,
							skipLibCheck: true,
							strict: true,
							target: ts.ScriptTarget.ESNext,
							paths: {
								'octane/server': [
									fileURLToPath(new URL('../../src/server-call.ts', import.meta.url)),
								],
							},
						},
					});
					return ts.getPreEmitDiagnostics(program).map((diagnostic) => ({
						code: diagnostic.code,
						message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
					}));
				};
				expect(check(source)).toEqual([]);
				expect(
					check(
						source +
							"save('draft', { request: new Request('https://example.test'), signal: new AbortController().signal, viewer: {} });",
					),
				).toEqual([expect.objectContaining({ code: 2353 })]);
				expect(check(source + "ordinary('draft');")).toEqual([
					expect.objectContaining({ code: 2554 }),
				]);
				expect(check(source.replace("save('inside', context)", "save('inside')"))).toEqual([
					expect.objectContaining({ code: 2554 }),
				]);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
		15_000,
	);

	it('types `module worker` and `module sharedWorker` imports as the page calls them, beside a `module server` block', () => {
		const source = `module worker {
	import type { WorkerCallContext } from 'octane/worker';
	import { pooled } from 'octane/worker';
	import { scale } from './math.ts';
	export function total(values: number[]) {
		return values.reduce((sum, value) => sum + scale(value), 0);
	}
	export async function measure(buffer: ArrayBuffer, context: WorkerCallContext) {
		return context.signal.aborted ? 0 : buffer.byteLength;
	}
	export function maybe(label: string, context?: WorkerCallContext) {
		return label + String(context?.signal.aborted);
	}
	export const resize = pooled((width: number, context: WorkerCallContext) =>
		context.aborted ? 0 : width * 2,
	);
}
module sharedWorker {
	let count = 0;
	export function next(step: number) {
		return (count += step);
	}
}
module server {
	export async function save(value: number) {
		return value > 0;
	}
}
import { total, measure, maybe, resize } from 'worker';
import { next } from 'sharedWorker';
import { save } from 'server';
export const saved: Promise<boolean> = save(1);
export const counted: Promise<number> = next(1);
export const sum: Promise<number> = total([1, 2]);
export const size: Promise<number> = measure(new ArrayBuffer(8));
export const aborted: Promise<number> = measure(new ArrayBuffer(8), { signal: new AbortController().signal });
export const label: Promise<string> = maybe('a', {});
export const resized: Promise<number> = resize(2);
export const reported: Promise<number> = resize(2, { onProgress: () => {} });
`;
		const root = mkdtempSync(join(tmpdir(), 'octane-volar-worker-module-'));
		try {
			writeFileSync(join(root, 'math.ts'), 'export const scale = (value: number) => value * 2;\n');
			const check = (authored: string) => workerBlockDiagnostics(root, authored);
			expect(check(source)).toEqual([]);
			// A worker function's result reaches the page only as a promise.
			expect(check(source + 'export const now: number = total([1]);\n')).toEqual([
				expect.objectContaining({ code: 2322 }),
			]);
			expect(check(source + 'export const shared: number = next(1);\n')).toEqual([
				expect.objectContaining({ code: 2322 }),
			]);
			// The page passes options, never a context of its own.
			expect(check(source + 'measure(new ArrayBuffer(8), { aborted: true });\n')).toEqual([
				expect.objectContaining({ code: 2353 }),
			]);
			// A function without a context takes exactly its own parameters.
			expect(check(source + 'total([1], {});\n')).toEqual([
				expect.objectContaining({ code: 2554 }),
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("types `module sharedWorker` and `module worker` bodies against their worker's scope, and the page against the DOM", () => {
		const source = `module sharedWorker {
	import { document } from './dom.ts';
	const name = 1;
	export function connect() {
		const scope: SharedWorkerGlobalScope = self;
		if (self instanceof SharedWorkerGlobalScope) scope.onconnect = (event) => event.ports[0];
		// shared
		return [document.title, self.name, name.toFixed(), self.Math.PI, location.pathname];
	}
}
module worker {
	// dedicated top
	export function report() {
		self.postMessage('ready');
		onmessage = (event) => event.data;
		// dedicated
		return [name, navigator.hardwareConcurrency];
	}
}
export const page: [string, Window, string] = [document.title, self, location.href];
postMessage('ready', '*');
`;
		const root = mkdtempSync(join(tmpdir(), 'octane-volar-worker-scope-'));
		try {
			writeFileSync(join(root, 'dom.ts'), "export const document = { title: 'worker' };\n");
			const check = (code: { shared?: string; dedicated?: string; dedicatedTop?: string }) =>
				workerBlockDiagnostics(
					root,
					source
						.replace('// shared', code.shared ?? '')
						.replace('// dedicated top', code.dedicatedTop ?? '')
						.replace('// dedicated', code.dedicated ?? ''),
				);
			// The block's own `document` import and `name` keep their types.
			expect(check({})).toEqual([]);
			// A shared worker has no `postMessage`, on its scope or as a global.
			expect(check({ shared: "self.postMessage('ready');" })).toEqual([
				expect.objectContaining({ code: 2339 }),
			]);
			expect(check({ shared: "postMessage('ready');" })).toEqual([
				expect.objectContaining({
					code: 2349,
					message: expect.stringContaining('NotAWorkerGlobal<"postMessage">'),
				}),
			]);
			// Neither kind of worker has the page's other globals.
			expect(check({ shared: 'window.focus();', dedicated: 'document.title;' })).toEqual([
				expect.objectContaining({ code: 2339, message: expect.stringContaining('"window"') }),
				expect.objectContaining({ code: 2339, message: expect.stringContaining('"document"') }),
			]);
			// Only a shared worker hears connections.
			expect(check({ dedicated: 'self.onconnect = null;' })).toEqual([
				expect.objectContaining({ code: 2339 }),
			]);
			// A destructured key or default, or a type, of a global's name binds no
			// value of that name, so the global stays the worker's.
			const missingDocument = [
				expect.objectContaining({ code: 2339, message: expect.stringContaining('"document"') }),
			];
			expect(
				check({
					dedicatedTop: 'const { document: page = location.href } = {} as { document?: string };',
					dedicated: 'page; document.title;',
				}),
			).toEqual(missingDocument);
			expect(
				check({
					dedicatedTop: 'type document = string;',
					dedicated: "const kind: document = 'x'; kind; document.title;",
				}),
			).toEqual(missingDocument);
			// A heritage clause names the scope as a type, and a `var` in a nested
			// block is the block's own.
			expect(
				check({
					dedicatedTop:
						'interface Mine extends DedicatedWorkerGlobalScope {} if (Math.random()) { var name = 1; }',
					dedicated: 'const mine: Mine = self; mine; name.toFixed();',
				}),
			).toEqual([]);
			// A block's own type of a scope's name is the one its code means.
			expect(
				check({
					dedicatedTop: 'type DedicatedWorkerGlobalScope = { mine: true };',
					dedicated:
						'const mine: DedicatedWorkerGlobalScope = { mine: true }; mine; self instanceof DedicatedWorkerGlobalScope;',
				}),
			).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 15_000);

	it('keeps plain overload signatures non-ambient in the virtual TSX', () => {
		// esrap <2.3.2 printed `declare` on EVERY bodyless function, so a plain
		// overload pair next to its implementation typechecked as TS2384
		// ("Overload signatures must all be ambient or non-ambient") in the
		// editor and under tsrx-tsc, on source that compiles and runs fine
		// (issue #736). An authored ambient declaration must keep `declare`.
		const src =
			'export function pick(a: string): string;\n' +
			'export function pick(a: number): number;\n' +
			'export function pick(a: unknown): unknown {\n' +
			'\treturn a;\n' +
			'}\n' +
			'\n' +
			'declare function ambient(a: string): string;\n' +
			"export const kept = ambient('x');\n" +
			'\n' +
			'export function Overloaded() @{\n' +
			"\t<p>{pick('label')}</p>\n" +
			'}\n';
		const result = compileToVolarMappings(src, '/src/Overloaded.tsrx');
		expect(result.errors).toEqual([]);

		// The full TypeScript checker is the oracle, covering both directions:
		// overloads wrongly made ambient report TS2384; an authored `declare`
		// wrongly dropped reports TS2391 (implementation missing).
		const root = mkdtempSync(join(tmpdir(), 'octane-volar-overloads-'));
		try {
			writeOctaneJsxRuntimeStub(root, '\t\tp: { children?: unknown };');
			const file = join(root, 'Overloaded.tsx');
			writeFileSync(file, result.code);
			const program = ts.createProgram({
				rootNames: [file],
				options: {
					jsx: ts.JsxEmit.Preserve,
					module: ts.ModuleKind.ESNext,
					moduleResolution: ts.ModuleResolutionKind.Bundler,
					noEmit: true,
					skipLibCheck: true,
					strict: true,
					target: ts.ScriptTarget.ESNext,
				},
			});
			expect(
				ts
					.getPreEmitDiagnostics(program)
					.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')),
			).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('keeps a one-parameter generic arrow function generic in the virtual TSX', () => {
		// The virtual file is TSX, where `<T>(x: T) => x` opens a JSX element `T`.
		// Printed without the trailing comma of `<T,>`, the arrow reports TS17008
		// and every statement after it a syntax error, on source that compiles.
		const src =
			'const first = <T,>(items: readonly T[]): T | undefined => items[0];\n' +
			'const constant = <const T,>(value: T) => value;\n' +
			'export const count: number | undefined = first([1, 2]);\n' +
			"export const label: 'ready' = constant('ready');\n" +
			'export function First(props: { items: string[] }) @{\n' +
			"\t<p>{first(props.items) ?? ''}</p>\n" +
			'}\n';
		// The parameter is inferred, so a mismatched element type is an error.
		const invalidSource = src.replace('count: number | undefined', 'count: string | undefined');
		const root = mkdtempSync(join(tmpdir(), 'octane-volar-generic-arrow-'));
		try {
			writeOctaneJsxRuntimeStub(root, '\t\tp: { children?: unknown };');
			const files = Object.entries({ First: src, Invalid: invalidSource }).map(([name, source]) => {
				const result = compileToVolarMappings(source, `/src/${name}.tsrx`);
				expect(result.errors).toEqual([]);
				const file = join(root, `${name}.tsx`);
				writeFileSync(file, result.code);
				return file;
			});
			const program = ts.createProgram({
				rootNames: files,
				options: {
					jsx: ts.JsxEmit.Preserve,
					module: ts.ModuleKind.ESNext,
					moduleResolution: ts.ModuleResolutionKind.Bundler,
					noEmit: true,
					skipLibCheck: true,
					strict: true,
					target: ts.ScriptTarget.ESNext,
				},
			});
			const codes = (file: string) =>
				ts.getPreEmitDiagnostics(program, program.getSourceFile(file)).map(({ code }) => code);
			expect(codes(files[0])).toEqual([]);
			expect(codes(files[1])).toEqual([2322]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('maps TypeScript-only class members into checkable virtual TSX', () => {
		// @tsrx/core's mapping walker threw "Unhandled AST node type" on
		// constructor parameter properties (TSParameterProperty) and bodyless
		// methods (TSDeclareMethod: overloads, abstract, optional), so tsrx-tsc
		// fell back to raw text and reported bogus TS1144/TS1005/TS1128.
		const src =
			'class Base {\n' +
			'\tconstructor(public n: number) {}\n' +
			'}\n' +
			'abstract class Shape extends Base {\n' +
			'\tconstructor(override readonly n: number, protected tag?: string) {\n' +
			'\t\tsuper(n);\n' +
			'\t}\n' +
			'\tabstract area(scale: number): number;\n' +
			'\tabstract readonly name: string;\n' +
			'\tdescribe?(): string;\n' +
			'}\n' +
			'class Stepper extends Shape {\n' +
			"\treadonly name = 'stepper';\n" +
			'\tconstructor(private readonly start: number, public step = 1) {\n' +
			'\t\tsuper(start);\n' +
			'\t}\n' +
			'\tarea(scale: number): number {\n' +
			'\t\treturn this.start * scale;\n' +
			'\t}\n' +
			'\tformat(value: string): string;\n' +
			'\tformat(value: number): string;\n' +
			'\tformat(value: string | number): string {\n' +
			'\t\treturn String(value) + this.step;\n' +
			'\t}\n' +
			'}\n' +
			'\n' +
			'export function Steps() @{\n' +
			'\t<p>{new Stepper(1).format(2)}</p>\n' +
			'}\n';
		const result = compileToVolarMappings(src, '/src/Steps.tsrx');
		expect(result.errors).toEqual([]);

		// The walker ran over the parameter properties: their names map back.
		const startOffset = src.indexOf('start: number');
		expect(
			result.mappings.some(
				(mapping) => mapping.sourceOffsets[0] === startOffset && mapping.lengths[0] === 5,
			),
		).toBe(true);

		const root = mkdtempSync(join(tmpdir(), 'octane-volar-class-members-'));
		try {
			writeOctaneJsxRuntimeStub(root, '\t\tp: { children?: unknown };');
			const file = join(root, 'Steps.tsx');
			writeFileSync(file, result.code);
			const program = ts.createProgram({
				rootNames: [file],
				options: {
					jsx: ts.JsxEmit.Preserve,
					module: ts.ModuleKind.ESNext,
					moduleResolution: ts.ModuleResolutionKind.Bundler,
					noEmit: true,
					noImplicitOverride: true,
					skipLibCheck: true,
					strict: true,
					target: ts.ScriptTarget.ESNext,
				},
			});
			expect(
				ts
					.getPreEmitDiagnostics(program)
					.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')),
			).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('type-checks static JSX in the scope it was authored in', () => {
		// @tsrx/core hoists a fully static element (literal attributes and
		// children) to a module-level `const`, React's element-identity fast path.
		// A component tag is the only binding such an element can name, and at
		// module scope it was checked against the wrong one: a named function
		// expression's own name resolved to a module binding of the same name or
		// to nothing (TS2604 / TS2304), and `@if` narrowing was lost (TS2604).
		const sources = {
			DefaultExpression:
				"const Counter = 'module binding';\n" +
				'export default (function Counter(props: { nested?: boolean }) @{\n' +
				'\t<section>@if (!props.nested) { <Counter nested /> }</section>\n' +
				'});\n',
			MemoExpression:
				'declare function memo<T>(component: T): T;\n' +
				'export const Counter = memo(function Self(props: { nested?: boolean }) @{\n' +
				'\t<section>@if (!props.nested) { <Self nested /> }</section>\n' +
				'});\n',
			Narrowed:
				'declare const Maybe: ((props: { label: string }) => unknown) | undefined;\n' +
				'export function Optional() @{\n' +
				'\t<section>@if (Maybe) { <Maybe label="ready" /> }</section>\n' +
				'}\n',
			// An authored `Suspense` import selects the transform that reuses it.
			AuthoredSuspense:
				"import { Suspense } from 'octane';\n" +
				'declare function memo<T>(component: T): T;\n' +
				'export const Boundary = memo(function Panel(props: { nested?: boolean }) @{\n' +
				'\t<Suspense fallback={null}>@if (!props.nested) { <Panel nested /> }</Suspense>\n' +
				'});\n',
		};
		// The self-reference is checked against the function's own props, so a
		// wrong literal is a props error, not a call-signature one.
		const invalidSource = sources.DefaultExpression.replace(
			'<Counter nested />',
			'<Counter nested={1} />',
		);

		const root = mkdtempSync(join(tmpdir(), 'octane-volar-static-scope-'));
		try {
			writeOctaneJsxRuntimeStub(
				root,
				'\t\tsection: { children?: unknown };\n\t\tspan: { children?: unknown };',
			);
			writeFileSync(
				join(root, 'node_modules/octane/package.json'),
				JSON.stringify({
					name: 'octane',
					exports: {
						'.': './index.d.ts',
						'./jsx-runtime': './jsx-runtime.d.ts',
						'./tsrx-boundary': './tsrx-boundary.d.ts',
					},
				}),
			);
			writeFileSync(
				join(root, 'node_modules/octane/index.d.ts'),
				'export declare function Suspense(props: { fallback: unknown; children?: unknown }): unknown;\n',
			);
			writeFileSync(
				join(root, 'node_modules/octane/tsrx-boundary.d.ts'),
				'export declare function childrenBlock(children: unknown, component?: unknown): () => never;\n',
			);
			const files = Object.entries(sources).flatMap(([name, source]) => {
				const result = compileToVolarMappings(source, `/src/${name}.tsrx`);
				expect(result.errors).toEqual([]);
				const file = join(root, `${name}.tsx`);
				writeFileSync(file, result.code);
				const inspectionFile = join(root, `${name}.inspection.tsx`);
				writeFileSync(inspectionFile, compileTypesInspection(source, `/src/${name}.tsrx`).code);
				return [file, inspectionFile];
			});
			const invalid = compileToVolarMappings(invalidSource, '/src/Invalid.tsrx');
			expect(invalid.errors).toEqual([]);
			const invalidFile = join(root, 'Invalid.tsx');
			writeFileSync(invalidFile, invalid.code);
			const program = ts.createProgram({
				rootNames: [...files, invalidFile],
				options: {
					jsx: ts.JsxEmit.Preserve,
					module: ts.ModuleKind.ESNext,
					moduleResolution: ts.ModuleResolutionKind.Bundler,
					noEmit: true,
					skipLibCheck: true,
					strict: true,
					target: ts.ScriptTarget.ESNext,
				},
			});
			const diagnostics = ts.getPreEmitDiagnostics(program);
			expect(
				diagnostics
					.filter(({ file }) => file?.fileName !== invalidFile)
					.map(
						({ file, messageText }) =>
							`${file?.fileName.slice(root.length + 1)}: ${ts.flattenDiagnosticMessageText(messageText, '\n')}`,
					),
			).toEqual([]);
			expect(
				diagnostics.filter(({ file }) => file?.fileName === invalidFile).map(({ code }) => code),
			).toEqual([2322]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('exposes both authored and generated ASTs for editor and playground integrations', () => {
		const src = "export function Foo() @{ <p>{'x'}</p> }\n";
		const result = compileToVolarMappings(src, 'foo.tsrx');
		// `sourceAst` remains the parsed authored tree used for route-generator
		// markers and source-side editor queries.
		expect(result.sourceAst.type).toBe('Program');
		const fnDecl = (result.sourceAst.body as any[]).find(
			(n) => n.type === 'ExportNamedDeclaration' && n.declaration?.type === 'FunctionDeclaration',
		);
		expect(fnDecl?.declaration?.id?.name).toBe('Foo');
		expect(fnDecl?.declaration?.body?.type).toBe('JSXCodeBlock');

		// `generatedAst` is the exact transformed Program @tsrx/core printed to
		// produce `code`; the playground can show the types AST or virtual TSX
		// without reparsing.
		expect(result.generatedAst.type).toBe('Program');
		const generatedFn = (result.generatedAst.body as any[]).find(
			(n) => n.type === 'ExportNamedDeclaration' && n.declaration?.type === 'FunctionDeclaration',
		);
		expect(generatedFn?.declaration?.body?.type).toBe('BlockStatement');
	});

	it('marks native template bodies on the source AST (route-generator contract)', () => {
		// The Octane route-generator plugin (@octanejs/tanstack-router/
		// generator-plugin) masks `@{ … }` template bodies before handing route
		// files to a babel-based transform. It identifies them on THIS entry
		// point's `sourceAst` via `metadata.native_tsrx_body` plus the body's
		// source offsets — a published consumer contract of the volar surface.
		const source =
			'export function About() @{\n\t<p>hi</p>\n}\n' +
			'const Fn = function () @{\n\t<p>fn</p>\n}\nvoid Fn;\n';
		const { sourceAst } = compileToVolarMappings(source, 'routes/about.tsrx');

		const marked: Array<{ start: number; end: number }> = [];
		const seen = new WeakSet<object>();
		const visit = (value: unknown): void => {
			if (!value || typeof value !== 'object' || seen.has(value)) return;
			seen.add(value);
			if (Array.isArray(value)) {
				for (const item of value) visit(item);
				return;
			}
			const node = value as {
				metadata?: { native_tsrx_body?: boolean };
				body?: { start?: unknown; end?: unknown };
			};
			if (node.metadata?.native_tsrx_body === true) {
				expect(typeof node.body?.start).toBe('number');
				expect(typeof node.body?.end).toBe('number');
				marked.push({ start: node.body!.start as number, end: node.body!.end as number });
			}
			for (const [key, child] of Object.entries(node)) {
				if (key !== 'metadata' && key !== 'loc') visit(child);
			}
		};
		visit(sourceAst);

		// Both the exported declaration and the function expression are found
		// WITHOUT descending through metadata back-references, and their body
		// spans cover the authored `{ … }` region (maskable in place).
		expect(marked).toHaveLength(2);
		for (const span of marked) {
			// The span opens at the `@` sigil and closes at the template's `}` —
			// the exact shape the masker rewrites in place (`@{` → ` {`).
			expect(source.slice(span.start, span.start + 2)).toBe('@{');
			expect(source[span.end - 1]).toBe('}');
		}
	});
});

describe('awaited @for bodies', () => {
	// @tsrx/core lowers a `@for` whose body awaits to `await __map_iterable_async(…)`,
	// imported from the platform's `forOfIterableHelper`, `octane/tsrx-iterable`.
	// TS1058 is Octane's deliberate async-component diagnostic: `JSX.Element`
	// poisons the promise protocol (see `jsx-runtime.d.ts`), so an async function
	// returning an element reports it with or without a loop.
	const ASYNC_ELEMENT = 1058;
	const awaitedLoop = (body: string) => `export async function rows(items: number[]) @{
	@for (const item of items; key item) {
		<li>{${body}}</li>
	}
}
`;

	it('type-checks the loop against octane/tsrx-iterable with a typed binding', () => {
		const root = mkdtempSync(join(tmpdir(), 'octane-volar-awaited-for-'));
		try {
			mkdirSync(join(root, 'node_modules'));
			symlinkSync(
				fileURLToPath(new URL('../..', import.meta.url)),
				join(root, 'node_modules/octane'),
				'dir',
			);
			const valid = compileToVolarMappings(
				awaitedLoop('(await Promise.resolve(item)).toFixed(0)'),
				'Rows.tsrx',
			);
			// A wrong element type has to surface as a member error, not as `any`.
			const invalid = compileToVolarMappings(
				awaitedLoop('(await Promise.resolve(item)).toUpperCase()'),
				'Invalid.tsrx',
			);
			expect(valid.errors).toEqual([]);
			expect(valid.code).toContain('__map_iterable_async');
			expect(invalid.errors).toEqual([]);
			const validFile = join(root, 'Rows.tsx');
			const invalidFile = join(root, 'Invalid.tsx');
			writeFileSync(validFile, valid.code);
			writeFileSync(invalidFile, invalid.code);
			const program = ts.createProgram({
				rootNames: [validFile, invalidFile],
				options: {
					jsx: ts.JsxEmit.Preserve,
					module: ts.ModuleKind.ESNext,
					moduleResolution: ts.ModuleResolutionKind.Bundler,
					noEmit: true,
					skipLibCheck: false,
					strict: true,
					target: ts.ScriptTarget.ESNext,
					types: [],
				},
			});
			const codes = (file: string) => {
				const sourceFile = program.getSourceFile(file)!;
				return [
					...program.getSyntacticDiagnostics(sourceFile),
					...program.getSemanticDiagnostics(sourceFile),
				].map(({ code }) => code);
			};
			expect(codes(validFile)).toEqual([ASYNC_ELEMENT]);
			expect(codes(invalidFile).filter((code) => code !== ASYNC_ELEMENT)).toEqual([2339]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each([
		['a plain body', 'item'],
		['an awaited body', 'await Promise.resolve(item)'],
	])('claims only the @for keyword for %s', (_label, body) => {
		const source = awaitedLoop(body);
		const at = source.indexOf('@for');
		const { segments } = compileTypesInspection(source, 'Rows.tsrx');
		const keyword = segments.filter((segment) => segment.srcStart === at);
		expect(keyword.length).toBeGreaterThan(0);
		for (const segment of keyword) {
			expect(source.slice(segment.srcStart, segment.srcEnd!)).toBe('@for');
		}
	});
});
