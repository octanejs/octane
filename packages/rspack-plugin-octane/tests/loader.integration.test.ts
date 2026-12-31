// @vitest-environment jsdom

import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderToString } from 'octane/server';
import { evaluateCompiledFixtureCode } from '../../octane/tests/_server-fixture.js';
import octaneLoader from '../src/loader.js';
import { getOctaneRspackBuildInfo } from '../src/shared.js';

interface LoaderOutput {
	error: Error | null;
	content?: string | Buffer;
	map?: unknown;
}

function write(root: string, relativePath: string, content: string) {
	const file = join(root, relativePath);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);
	return file;
}

function transform({
	root,
	resourcePath,
	resourceQuery = '',
	source,
	target = 'web',
	hot = false,
	watch = false,
	mode = 'development',
	options = {},
	inputSourceMap,
}: {
	root: string;
	resourcePath: string;
	resourceQuery?: string;
	source: string;
	target?: unknown;
	hot?: boolean;
	watch?: boolean;
	mode?: string;
	options?: Record<string, unknown>;
	inputSourceMap?: unknown;
}) {
	const dependencies: string[] = [];
	const missingDependencies: string[] = [];
	const warnings: Error[] = [];
	const cacheable: boolean[] = [];
	const module = { buildInfo: {} as Record<string, unknown> };
	let output: LoaderOutput | undefined;
	// Rspack's page compiler is its own `root`.
	const compiler: Record<string, unknown> = { watchMode: true, options: { watch: true } };
	compiler.root = compiler;
	octaneLoader.call(
		{
			rootContext: root,
			resource: resourcePath + resourceQuery,
			resourcePath,
			target,
			hot,
			...(watch ? { _compiler: compiler } : null),
			mode,
			sourceMap: true,
			_module: module,
			cacheable: (value: boolean) => cacheable.push(value),
			getOptions: () => options,
			addDependency: (dependency: string) => dependencies.push(dependency),
			addMissingDependency: (dependency: string) => missingDependencies.push(dependency),
			emitWarning: (warning: Error) => warnings.push(warning),
			callback: (error: Error | null, content?: string | Buffer, map?: unknown) => {
				output = { error, content, map };
			},
		},
		source,
		inputSourceMap,
	);
	if (!output) throw new Error('Octane loader did not invoke its callback.');
	if (output.error) throw output.error;
	return { ...output, dependencies, missingDependencies, warnings, cacheable, module };
}

describe('loader with the neutral compiler', () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'octane-rspack-loader-'));
		write(root, 'package.json', '{"name":"loader-fixture","private":true}\n');
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it('compiles client TSRX with source maps and webpack HMR', () => {
		const resourcePath = write(
			root,
			'src/App.tsrx',
			`export function App() @{ <button>ready</button> }\n`,
		);
		const source = `export function App() @{ <button>ready</button> }\n`;
		const result = transform({ root, resourcePath, source, hot: true });
		const code = String(result.content);
		expect(code).toContain('const _$webpackHot = import.meta.webpackHot;');
		expect(code).toContain('_$webpackHot.dispose');
		expect(code).not.toContain('import.meta.webpackHot.data');
		expect(code).not.toContain('import.meta.hot');
		expect(result.map).toMatchObject({ version: 3, sources: ['App.tsrx'] });
		expect(result.module.buildInfo.octane).toEqual({
			canonicalId: '/src/App.tsrx',
			resourceQuery: '',
			transformKind: 'compile',
			serverRpc: false,
		});
	});

	it('carries no `module server` text from the input of an earlier loader', () => {
		const authored = `module server {
	const key = 'SECRET';
	export async function load() { return key; }
}
import { load } from 'server';
export function App() @{ <button onClick={() => load()}>ready</button> }
`;
		const resourcePath = write(root, 'src/Loaded.tsrx', authored);
		const inputSourceMap = {
			version: 3,
			sources: [resourcePath],
			sourcesContent: [authored],
			names: [],
			mappings:
				';' +
				authored
					.split('\n')
					.map((_, line) => (line ? 'AACA' : 'AAAA'))
					.join(';'),
		};
		const source = '// banner\n' + authored;
		for (const [target, held] of [
			['web', false],
			['node', true],
		] as const) {
			const { map } = transform({ root, resourcePath, source, target, inputSourceMap });
			const [text] = (map as { sourcesContent: string[] }).sourcesContent;
			expect(text.includes('SECRET')).toBe(held);
			expect(text).toContain('ready</button>');
			expect(text.length).toBe(authored.length);
		}
	});

	it('removes hot-update output when hmr is explicitly false in a hot compilation', () => {
		const source = `export function App() @{ <button>ready</button> }\n`;
		const resourcePath = write(root, 'src/HmrDisabled.tsrx', source);
		const result = transform({
			root,
			resourcePath,
			source,
			hot: true,
			options: { hmr: false },
		});

		expect(String(result.content)).not.toContain('import.meta.webpackHot');
		expect(getOctaneRspackBuildInfo(result.module)?.transformKind).toBe('compile');
	});

	it('changes development metadata for both explicit dev values', () => {
		const source = `export function App(props) @{
	<main>@if (props.ready) { <span>ready</span> }</main>
}\n`;
		const resourcePath = write(root, 'src/DevMetadata.tsrx', source);
		const enabled = transform({
			root,
			resourcePath,
			source,
			options: { dev: true, hmr: false },
		});
		const disabled = transform({
			root,
			resourcePath,
			source,
			options: { dev: false, hmr: false },
		});

		expect(String(enabled.content)).toContain('DevMetadata.tsrx');
		expect(String(disabled.content)).not.toContain('DevMetadata.tsrx');
	});

	it('selects server codegen from a node target', async () => {
		const resourcePath = write(root, 'src/App.tsrx', `export function App() @{ <p>server</p> }\n`);
		const result = transform({
			root,
			resourcePath,
			source: `export function App() @{ <p>server</p> }\n`,
			target: 'node22',
			hot: true,
		});
		const code = String(result.content);
		expect(code).not.toContain('_$template');
		expect(code).not.toContain('webpackHot');
		const generated = evaluateCompiledFixtureCode(code, resourcePath, 'server', undefined);
		expect(renderToString(generated.App, {}).html).toBe('<!--3--><p>server</p>');
	});

	it.each([
		[
			'render-phase state updates',
			"import { useState } from 'octane';\nexport function App() @{ const [value, update] = useState(0); update(value); <p>ready</p> }\n",
			/OCTANE_STRONG_RENDER_STATE_UPDATE/,
		],
		[
			'effect-driven state updates',
			"import { useEffect, useState } from 'octane';\nexport function App() @{ const [value, update] = useState(0); useEffect(() => update(value), [value]); <p>ready</p> }\n",
			/OCTANE_STRONG_EFFECT_STATE_UPDATE/,
		],
		[
			'render-phase ref writes',
			"import { useRef } from 'octane';\nexport function App() @{ const value = useRef(0); value.current = 1; <p>ready</p> }\n",
			/OCTANE_STRONG_RENDER_REF_WRITE/,
		],
	] as const)('enforces %s in client and server compilation', (_label, source, diagnostic) => {
		const resourcePath = write(root, 'src/Strong.tsrx', source);
		for (const target of ['web', 'node22']) {
			expect(() =>
				transform({ root, resourcePath, source, target, options: { strong: true } }),
			).toThrow(diagnostic);
		}

		expect(() =>
			transform({ root, resourcePath, source, options: { strong: false } }),
		).not.toThrow();
	});

	it('enforces a module-level Strong directive without enabling the project globally', () => {
		const source =
			'"use strong";\n' +
			"import { useState } from 'octane';\n" +
			'export function App() @{ const [value, update] = useState(0); update(value); <p>ready</p> }\n';
		const resourcePath = write(root, 'src/OptIn.tsrx', source);

		expect(() => transform({ root, resourcePath, source, options: { strong: false } })).toThrow(
			/OCTANE_STRONG_RENDER_STATE_UPDATE/,
		);
	});

	it('checks imported render calls and watches the module they reach', () => {
		const source =
			"import { now } from './clock';\nexport function App() @{ <p>{String(now()) as string}</p> }\n";
		const resourcePath = write(root, 'src/App.tsrx', source);
		const clock = write(root, 'src/clock.ts', 'export const now = () => 1;\n');
		const options = { strong: true, strongImports: true };
		expect(transform({ root, resourcePath, source, options }).dependencies).toContain(
			realpathSync(clock),
		);
		write(root, 'src/clock.ts', 'export const now = () => Date.now();\n');
		expect(() => transform({ root, resourcePath, source, options })).toThrow(
			/OCTANE_STRONG_RENDER_IMPURE_CALL/,
		);
		expect(() =>
			transform({ root, resourcePath, source, options: { strong: true } }),
		).not.toThrow();
	});

	it('enforces project Strong mode in plain custom-hook modules', () => {
		const source =
			"import { useState } from 'octane';\n" +
			'export function useCounter() { const [value, update] = useState(0); update(value); return value; }\n';
		const resourcePath = write(root, 'src/useCounter.ts', source);

		expect(() => transform({ root, resourcePath, source, options: { strong: true } })).toThrow(
			/OCTANE_STRONG_RENDER_STATE_UPDATE/,
		);
		expect(() =>
			transform({ root, resourcePath, source, options: { strong: false } }),
		).not.toThrow();
	});

	it('checks Strong calls through a module that aliases a built-in hook, and watches it', () => {
		const alias = write(
			root,
			'src/useIsoLayoutEffect.ts',
			"import * as React from 'octane';\nconst noop = () => {};\n" +
				"export const useIsoLayoutEffect = typeof document !== 'undefined' ? React.useLayoutEffect : noop;\n",
		);
		const panel = (effect: string) =>
			"import { useState } from 'octane';\n" +
			"import { useIsoLayoutEffect } from './useIsoLayoutEffect';\n" +
			`export function Panel(props: { a: number }) @{ const [value, update] = useState(0); useIsoLayoutEffect(() => { ${effect} }); <p>{value as unknown as string}</p> }\n`;
		const resourcePath = write(root, 'src/Panel.tsrx', panel('update(props.a);'));

		expect(() =>
			transform({
				root,
				resourcePath,
				source: panel('update(props.a);'),
				options: { strong: true },
			}),
		).toThrow(/OCTANE_STRONG_EFFECT_STATE_UPDATE/);
		const valid = transform({
			root,
			resourcePath,
			source: panel('console.log(props.a);'),
			options: { strong: true },
		});
		expect(valid.dependencies).toContain(realpathSync(alias));
	});

	it('keeps dependency modules compatible unless they opt in themselves', () => {
		const packageRoot = join(root, 'node_modules/@fixture/raw');
		mkdirSync(packageRoot, { recursive: true });
		writeFileSync(
			join(packageRoot, 'package.json'),
			'{"name":"@fixture/raw","dependencies":{"octane":"*"}}\n',
		);
		const body =
			"import { useState } from 'octane';\n" +
			'export function Dependency() @{ const [value, update] = useState(0); update(value); <p>ready</p> }\n';
		const resourcePath = write(root, 'node_modules/@fixture/raw/index.tsrx', body);

		expect(() =>
			transform({ root, resourcePath, source: body, options: { strong: true } }),
		).not.toThrow();

		const optedIn = '"use strong";\n' + body;
		writeFileSync(resourcePath, optedIn);
		for (const strong of [true, false]) {
			expect(() => transform({ root, resourcePath, source: optedIn, options: { strong } })).toThrow(
				/OCTANE_STRONG_RENDER_STATE_UPDATE/,
			);
		}
	});

	it('attaches the same client-reference metadata to client code and its server stub', () => {
		const source = `import './authored-setup.js';\nexport default function Scene() @{ <node /> }\n`;
		const resourcePath = write(root, 'src/Scene.object.tsrx', source);
		const options = {
			renderers: {
				registry: {
					object: {
						module: '@fixture/object-renderer',
						server: 'client-only',
					},
				},
				rules: [{ include: 'src/**/*.object.tsrx', renderer: 'object' }],
			},
		};
		const client = transform({ root, resourcePath, source, options });
		const server = transform({ root, resourcePath, source, target: 'node22', options });

		const clientInfo = getOctaneRspackBuildInfo(client.module)!;
		const serverInfo = getOctaneRspackBuildInfo(server.module)!;
		expect(clientInfo).toMatchObject({
			transformKind: 'compile',
			clientReference: {
				moduleId: '/src/Scene.object.tsrx',
				renderer: 'object',
			},
		});
		expect(serverInfo).toMatchObject({
			transformKind: 'client-only-stub',
			clientReference: clientInfo.clientReference,
		});
		expect(String(server.content)).not.toContain('authored-setup');
		expect(server.map).toMatchObject({ version: 3 });
		expect((server.map as { mappings: string }).mappings.length).toBeGreaterThan(0);
	});

	it('marks module-server owners in server build metadata', () => {
		const source = `module server {
	export async function save(value: string) { return value; }
}\n`;
		const resourcePath = write(root, 'src/actions.tsrx', source);
		const result = transform({ root, resourcePath, source, target: 'node22' });

		expect(String(result.content)).toContain('export const _$_server_$_');
		expect(result.module.buildInfo.octane).toMatchObject({ serverRpc: true });
	});

	it('compiles `?server` imports to the block exports alone', () => {
		const source = `import { useState } from 'octane';
module server {
	export async function load(id: string) { return 'loaded:' + id; }
}
export function Thread() @{
	const [count] = useState(0);
	<p>{'thread-component ' + count}</p>
}
`;
		const resourcePath = write(root, 'src/thread.tsrx', source);
		const plain = transform({ root, resourcePath, source, target: 'node22' });
		const client = transform({ root, resourcePath, resourceQuery: '?server', source });
		const server = transform({
			root,
			resourcePath,
			resourceQuery: '?server',
			source,
			target: 'node22',
		});

		// The browser stubs call the id the plain server module registers.
		const id = /"([a-f0-9]{8})", \["\/src\/thread\.tsrx", "load"\]/.exec(String(plain.content));
		expect(id).not.toBeNull();
		expect(String(client.content)).toContain(`_$__serverRpc("${id![1]}", args)`);
		expect(String(client.content)).not.toContain('thread-component');
		expect(getOctaneRspackBuildInfo(client.module)).toEqual({
			canonicalId: '/src/thread.tsrx',
			resourceQuery: '?server',
			transformKind: 'server-stubs',
			serverRpc: true,
		});

		// The server's `?server` module re-exports the plain module's block.
		expect(String(server.content)).toContain("from './thread.tsrx'");
		expect(String(server.content)).not.toContain('thread-component');
		expect(getOctaneRspackBuildInfo(server.module)).toMatchObject({
			transformKind: 'server-stubs',
			serverRpc: false,
		});
	});

	it('gates ownership behind requireDirective and reports forgotten pragmas', () => {
		const options = { requireDirective: true };
		// Fixtures exist on disk, as in a real build: the loader realpaths the
		// resource, so project ownership resolves against the realpathed root.
		const reactSource = "import * as React from 'react';\nexport const Host = () => <p/>;\n";
		const islandSource = "export function Island() @{ <p>{'island'}</p> }";
		const pragmaTsxSource =
			"/** @jsxImportSource octane */\nexport function Badge() @{ <p>{'badge'}</p> }";
		const hookSource =
			"import { useState } from 'octane';\nexport function useCount() { return useState(0); }\n";
		const unmarkedOctaneSource = "export function Owned() @{ <p>{'owned'}</p> }\n";

		// The same unmarked project source is compiled when the gate is disabled
		// and left to the host toolchain when it is enabled.
		const ungated = transform({
			root,
			resourcePath: write(root, 'src/Ungated.tsx', unmarkedOctaneSource),
			source: unmarkedOctaneSource,
			options: { requireDirective: false },
		});
		expect(getOctaneRspackBuildInfo(ungated.module)?.transformKind).toBe('compile');
		const gated = transform({
			root,
			resourcePath: write(root, 'src/Gated.tsx', unmarkedOctaneSource),
			source: unmarkedOctaneSource,
			options,
		});
		expect(gated.content).toBe(unmarkedOctaneSource);
		expect(getOctaneRspackBuildInfo(gated.module)).toBeNull();

		// An unmarked project .tsx belongs to the host toolchain: untouched,
		// no Octane build metadata.
		const host = transform({
			root,
			resourcePath: write(root, 'src/Host.tsx', reactSource),
			source: reactSource,
			options,
		});
		expect(host.content).toBe(reactSource);
		expect(getOctaneRspackBuildInfo(host.module)).toBeNull();

		// A project .tsrx is Octane's by extension — no marker needed.
		const island = transform({
			root,
			resourcePath: write(root, 'src/Island.tsrx', islandSource),
			source: islandSource,
			options,
		});
		expect(getOctaneRspackBuildInfo(island.module)?.transformKind).toBe('compile');

		// A leading @jsxImportSource octane pragma claims a .tsx for Octane.
		const badge = transform({
			root,
			resourcePath: write(root, 'src/Badge.tsx', pragmaTsxSource),
			source: pragmaTsxSource,
			options,
		});
		expect(getOctaneRspackBuildInfo(badge.module)?.transformKind).toBe('compile');

		// An unmarked octane-importing project .ts skips hook slotting and
		// warns through Rspack's module-warning channel with the same
		// add-the-pragma guidance an unmarked .tsx gets.
		const hook = transform({
			root,
			resourcePath: write(root, 'src/useCount.ts', hookSource),
			source: hookSource,
			options,
		});
		expect(String(hook.content)).toContain('useCount');
		expect(getOctaneRspackBuildInfo(hook.module)).toBeNull();
		expect(
			hook.warnings.some((warning) => warning.message.includes('@jsxImportSource octane')),
		).toBe(true);

		// The pragma turns hook slotting back on for a plain project .ts.
		const pragmaHookSource = '/** @jsxImportSource octane */\n' + hookSource;
		const slotted = transform({
			root,
			resourcePath: write(root, 'src/usePragmaCount.ts', pragmaHookSource),
			source: pragmaHookSource,
			options,
		});
		expect(getOctaneRspackBuildInfo(slotted.module)?.transformKind).toBe('slots');
		expect(slotted.warnings).toHaveLength(0);
	});

	it('delivers native text onChange diagnostics as Rspack module warnings', () => {
		const source = `export function App() @{ <input onChange={() => {}} /> }\n`;
		const resourcePath = write(root, 'src/App.tsrx', source);
		const result = transform({ root, resourcePath, source });

		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0].message).toContain('OCTANE_NATIVE_TEXT_ONCHANGE');
		expect(result.warnings[0].message).toContain('/src/App.tsrx:1:');
	});

	it('compiles eligible raw dependency TSX', () => {
		const packageRoot = join(root, 'node_modules/@fixture/raw');
		mkdirSync(packageRoot, { recursive: true });
		writeFileSync(
			join(packageRoot, 'package.json'),
			'{"name":"@fixture/raw","dependencies":{"octane":"*"}}\n',
		);
		const resourcePath = write(
			root,
			'node_modules/@fixture/raw/index.tsx',
			`export function Raw() { return <span>raw</span>; }\n`,
		);
		const result = transform({
			root,
			resourcePath,
			source: `export function Raw() { return <span>raw</span>; }\n`,
		});
		expect(getOctaneRspackBuildInfo(result.module)).toEqual({
			canonicalId: '/node_modules/@fixture/raw/index.tsx',
			resourceQuery: '',
			transformKind: 'compile',
			serverRpc: false,
		});
		expect(result.dependencies).toContain(realpathSync(join(packageRoot, 'package.json')));
	});

	it('keeps production roots generic when the loader cannot prove resolved module output', () => {
		write(
			root,
			'src/Main.tsrx',
			'export default function Main() @{ <main>disk component</main> }\n',
		);
		const source =
			"import { createRoot } from 'octane';\n" +
			"import Main from './Main.tsrx';\n" +
			'export function mount(container) {\n' +
			'\tconst root = createRoot(container);\n' +
			'\troot.render(Main);\n' +
			'\treturn () => root.unmount();\n' +
			'}\n';
		const resourcePath = write(root, 'src/main.js', source);
		const result = transform({ root, resourcePath, source, mode: 'production' });

		expect(result.dependencies).not.toContain(join(root, 'src/Main.tsrx'));
		// A later loader can replace the disk component with one that returns a value.
		const generated = evaluateCompiledFixtureCode<{
			mount(container: HTMLElement): () => void;
		}>(String(result.content), resourcePath, 'client', {
			'./Main.tsrx': { default: () => 'replacement value' },
		});
		const container = document.createElement('div');
		const unmount = generated.mount(container);
		try {
			expect(container.textContent).toBe('replacement value');
		} finally {
			unmount();
		}
		expect(container.childNodes).toHaveLength(0);
	});

	it('keeps unstored production roots off the void contract when the loader cannot prove resolved module output', () => {
		write(
			root,
			'src/Main.tsrx',
			'export default function Main() @{ <main>disk component</main> }\n',
		);
		const source =
			"import { createRoot } from 'octane';\n" +
			"import Main from './Main.tsrx';\n" +
			'export function mount(container) {\n' +
			'\tcreateRoot(container).render(Main);\n' +
			'}\n';
		const resourcePath = write(root, 'src/main.js', source);
		const result = transform({ root, resourcePath, source, mode: 'production' });

		expect(result.dependencies).not.toContain(join(root, 'src/Main.tsrx'));
		// A later loader can replace the disk component with one that returns a value.
		const generated = evaluateCompiledFixtureCode<{ mount(container: HTMLElement): void }>(
			String(result.content),
			resourcePath,
			'client',
			{ './Main.tsrx': { default: () => 'replacement value' } },
		);
		const container = document.createElement('div');
		generated.mount(container);
		expect(container.textContent).toBe('replacement value');
	});

	it('keeps production watch builds syntax-only and out of the persistent module cache', () => {
		const source = 'export function Watch(props: { label: string }) @{ <p>{props.label}</p> }\n';
		const resourcePath = write(root, 'src/Watch.tsrx', source);
		const result = transform({
			root,
			resourcePath,
			source,
			mode: 'production',
			watch: true,
			// A watch transform must not initialize a checker or read a tsconfig.
			options: { textTypes: { tsconfig: join(root, 'missing-tsconfig.json') } },
		});

		expect(getOctaneRspackBuildInfo(result.module)?.transformKind).toBe('compile');
		expect(result.cacheable).toContain(false);
	});

	it('keeps installed Octane sources outside the application type project', () => {
		write(
			root,
			'node_modules/@fixture/raw/package.json',
			JSON.stringify({ name: '@fixture/raw', dependencies: { octane: '*' } }),
		);
		const source = 'export function Raw() { return <span>ready</span>; }\n';
		const resourcePath = write(root, 'node_modules/@fixture/raw/index.tsx', source);
		const result = transform({
			root,
			resourcePath,
			source,
			mode: 'production',
			options: { textTypes: { tsconfig: join(root, 'missing-tsconfig.json') } },
		});

		expect(getOctaneRspackBuildInfo(result.module)?.transformKind).toBe('compile');
		expect(result.cacheable).not.toContain(false);
	});

	it('watches a manual-slot manifest that changes a plain TypeScript decision', () => {
		const manifest = write(
			root,
			'src/pkg/package.json',
			'{"name":"nested","octane":{"hookSlots":{"manual":["hooks"]}}}\n',
		);
		const source = `import { useState } from 'octane';\nexport function useValue(): number { return useState(1)[0]; }\n`;
		const resourcePath = write(root, 'src/pkg/hooks/hook.ts', source);
		const manual = transform({ root, resourcePath, source });
		// Provider adaptation still owns the module, while its base-hook call
		// keeps the authored argument list instead of receiving another slot.
		expect(String(manual.content)).toContain('useState(1)[0]');
		expect(manual.dependencies).toContain(realpathSync(manifest));
		expect(manual.module.buildInfo.octane).toMatchObject({ transformKind: 'slots' });

		writeFileSync(manifest, '{"name":"nested","octane":{"hookSlots":{"manual":[]}}}\n');
		const compiled = transform({ root, resourcePath, source });
		expect(String(compiled.content)).toContain('useState(1, _h$0)');
		expect(String(compiled.content)).toContain('const _h$0 = /* @__PURE__ */ Symbol(');
		expect(compiled.dependencies).toContain(realpathSync(manifest));
		expect(compiled.module.buildInfo.octane).toMatchObject({ transformKind: 'slots' });
	});
});
