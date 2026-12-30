import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { decodeMappings } from '../_source-map.js';
import {
	lynxMainThreadRenderer,
	lynxRenderer,
	lynxRenderers,
	lynxRspeedyMainThreadRenderers,
} from '../../../lynx/src/config.js';
import { createOctaneCompiler } from '../../src/compiler/bundler.js';
import { compile } from '../../src/compiler/compile.js';

const { parseModule } = createRequire(import.meta.url)('@tsrx/core') as {
	parseModule(source: string, filename: string): { body: any[] };
};

const baseRenderer = {
	id: 'object',
	module: 'octane/universal',
	target: 'universal',
} as const;

const resolvedLynxRenderer = { id: 'lynx', ...lynxRenderer } as const;
const resolvedLynxMainThreadRenderer = { id: 'lynx', ...lynxMainThreadRenderer } as const;

const threeRenderer = {
	id: 'three',
	module: '@octanejs/three/renderer',
	target: 'universal',
	text: 'ignore',
} as const;

const extendedThreeComponent = `
	import { extend as register } from '@octanejs/three';
	class DisposableObject {}
	const Disposable = register(DisposableObject);
	export function Scene({ items, version }) @{
		@for (const item of items; key item.id) {
			<Disposable args={[item.id, version]} />
		}
	}
`;

const moduleBlockSource = (kind: string) => `
	module ${kind} {
		export function load() { return 1; }
	}
	import { load } from '${kind}';
	export function Scene() @{ <view bindtap={() => load()} /> }
`;

function compiledUniversalForArguments(source: string, options: Record<string, any> = {}): any[] {
	const code = compile(source, '/src/Scene.three.tsrx', {
		renderer: threeRenderer,
		hmr: false,
		...options,
	}).code;
	const ast = parseModule(code, '/dist/Scene.three.js');
	let local: string | undefined;
	for (const statement of ast.body as any[]) {
		if (statement.type !== 'ImportDeclaration') continue;
		for (const specifier of statement.specifiers ?? []) {
			if (
				specifier.type === 'ImportSpecifier' &&
				(specifier.imported.name ?? specifier.imported.value) === 'universalFor'
			) {
				local = specifier.local.name;
			}
		}
	}
	expect(local).toBeDefined();
	const calls: any[] = [];
	const seen = new WeakSet<object>();
	const visit = (node: any) => {
		if (node === null || typeof node !== 'object' || seen.has(node)) return;
		seen.add(node);
		if (Array.isArray(node)) {
			for (const child of node) visit(child);
			return;
		}
		if (node.type === 'CallExpression' && node.callee?.name === local) calls.push(node);
		for (const [key, child] of Object.entries(node)) {
			if (key !== 'loc' && key !== 'metadata' && key !== 'parent') visit(child);
		}
	};
	visit(ast);
	expect(calls).toHaveLength(1);
	return calls[0].arguments;
}

describe('universal compiler renderer capabilities', () => {
	it('passes a sole component expression child with value semantics', () => {
		const output = compile(
			`function Consumer({ children }) @{ children('payload'); null; }
			 export function Scene({ render }) @{ <Consumer>{render}</Consumer> }`,
			'/src/RenderProp.object.tsrx',
			{ renderer: { ...baseRenderer, text: 'host' }, hmr: false },
		).code;

		expect(output).toContain('__octaneUniversalProps([], render)');
		expect(output).not.toContain("__octaneUniversalChildren('object'");
	});

	it('requires an explicit policy for authored host text', () => {
		expect(() =>
			compile(
				'export function Scene() @{ <label>authored text</label> }',
				'/src/Scene.object.tsrx',
				{ renderer: baseRenderer, hmr: false },
			),
		).toThrow(
			/renderer "object" rejects authored text children\. at \/src\/Scene\.object\.tsrx:1:/,
		);
	});

	it('accepts whitespace between elements on a renderer that rejects authored text', () => {
		const output = compile(
			'export function Scene() @{ <group><mesh /> <mesh /></group> }',
			'/src/Scene.object.tsrx',
			{ renderer: baseRenderer, hmr: false },
		).code;

		expect(output).not.toContain('"kind": "text"');
	});

	it('compiles signal reads only for a renderer with the signal-bindings capability', () => {
		const source = `import { signal$ } from 'octane/signals';
			const count$ = signal$(0);
			export function Scene() @{ <label value={count$}>{count$.get()}</label> }`;
		const host = { ...baseRenderer, text: 'host' as const };
		expect(() => compile(source, '/src/Scene.object.tsrx', { renderer: host, hmr: false })).toThrow(
			/native signal reads support only the DOM client and server/,
		);
		const output = compile(source, '/src/Scene.object.tsrx', {
			renderer: { ...host, capabilities: ['signal-bindings'] },
			hmr: false,
		}).code;
		expect(output).toMatch(/enableUniversalNativeReads as (\w+)[\s\S]*\n\1\(1\);/);
		expect(output).toContain('[count$, count$.get()]');
	});

	it('routes the client and server signal hook entries to the universal entry only with signal-bindings', () => {
		const host = { ...baseRenderer, text: 'host' as const };
		for (const entry of ['octane/signals/client', 'octane/signals/server']) {
			const source = `import { useSignal$ } from '${entry}';
				export function Scene() @{ const count$ = useSignal$(0); <label value={count$} /> }`;
			const output = compile(source, '/src/Scene.object.tsrx', {
				renderer: { ...host, capabilities: ['signal-bindings'] },
				hmr: false,
			}).code;
			expect(output).toContain(`from "octane/signals/universal"`);
			expect(output).not.toContain(`"${entry}"`);
			expect(output).toMatch(/enableUniversalNativeReads as (\w+)[\s\S]*\n\1\(1\);/);
			expect(() =>
				compile(source, '/src/Scene.object.tsrx', { renderer: host, hmr: false }),
			).toThrow(/native signal reads support only the DOM client and server/);
		}
	});

	it('keeps the warm plan of a signals module off the DOM runtime', () => {
		const source = `import { use } from 'octane';
			import { signal$ } from 'octane/signals';
			const count$ = signal$(0);
			function Label() @{ <label value={count$} /> }
			export function Scene({ load }) @{
				SCENE_BODY<view><Label /><button onTap={() => count$.set(1)} /></view>
			}`;
		const output = compile(source.replace('SCENE_BODY', ''), '/src/Scene.object.tsrx', {
			renderer: { ...baseRenderer, text: 'host' as const, capabilities: ['signal-bindings'] },
			hmr: false,
		}).code;
		expect(output).toMatch(/warmChild as ([\w$]+)[\s\S]*\1\(Label, \{\}\)/);
		expect(output).not.toContain('octane/internal/client');
		expect(output).not.toMatch(/NativeReadWitness|nativeWarmMemo/);
		// The DOM client keeps witnessing native reads in its warm plan.
		const dom = compile(source.replace('SCENE_BODY', 'use(load());'), '/src/Scene.tsrx', {
			hmr: false,
		}).code;
		expect(dom).toMatch(
			/_\$beginNativeReadWitness\(true\);[\s\S]*_\$nativeWarmMemo\(\(\) => load\(\)/,
		);
	});

	it('memoizes the creations of a signals module with the universal runtime', () => {
		const source = `import { use, useMemo } from 'octane';
			import { signal$ } from 'octane/signals';
			const count$ = signal$(0);
			export function Scene({ load, items }) @{
				const data = use(load());
				const total = useMemo(() => items.length + count$.value);
				<view><label value={count$} /><text>{data}{total}</text></view>
			}`;
		const output = compile(source, '/src/Scene.object.tsrx', {
			renderer: { ...baseRenderer, text: 'host' as const, capabilities: ['signal-bindings'] },
			hmr: false,
		}).code;
		expect(output).not.toContain('octane/internal/client');
		expect(output).not.toContain('nativePuMemo');
		expect(output).toMatch(/useMemo as ([\w$]+)[\s\S]*\1\(\(\) => load\(\), \[load\]/);
		expect(output).toMatch(/useMemo\(\(\) => items\.length \+ count\$\.value, \[items\.length\]/);
		// The DOM client keeps witnessing native reads in its creation caches.
		const dom = compile(source, '/src/Scene.tsrx', { hmr: false }).code;
		expect(dom).toMatch(/_\$nativePuTake1\([\s\S]*\(\) => load\(\)[\s\S]*_\$nativePuPub\(/);
		expect(dom).toMatch(/_\$nativePuMemo\(\(\) => items\.length \+ count\$\.value/);
	});

	it('imports the native warm memo only for a warm plan with creations', () => {
		const source = `import { signal$ } from 'octane/signals';
			import { Label } from './Label.tsrx';
			const count$ = signal$(0);
			export function Scene() @{ <view><Label /><button onClick={() => count$.set(1)} /></view> }`;
		const dom = compile(source, '/src/Scene.tsrx', { hmr: false }).code;
		expect(dom).toMatch(/_\$beginNativeReadWitness\(true\);[\s\S]*_\$warmChild\(Label, \{\}\)/);
		expect(dom).not.toContain('nativeWarmMemo');
	});

	it('keeps a scoped class handle bindable and its pure rows memoized in a signals module', () => {
		const source = `import { signal$ } from 'octane/signals';
			const tone$ = signal$('row');
			export function Scene({ rows }) @{
				<list>
					<style>.row { color: red; }</style>
					@for (const row of rows; key row.id) {
						<item class={row.tone$}>{row.label as string}</item>
					}
				</list>
			}`;
		const output = compile(source, '/src/Scene.object.tsrx', {
			renderer: {
				...baseRenderer,
				text: 'host' as const,
				capabilities: ['scoped-styles', 'signal-bindings'],
				registerUniversalStyles: true,
			},
			hmr: false,
		}).code;
		expect(output).toMatch(/universalScopedClass as (\w+)[\s\S]*\1\(row\.tone\$, "tsrx-\w+"\)/);
		expect(output).not.toContain('NormalizeClass(row.tone$)');
		// The row reads only its item: the memo inputs list stays present (and empty).
		expect(output).toMatch(/\[\],\s*false\s*\)/);
	});

	it('keeps a same-line space between elements only where the host may parent text', () => {
		const source = `export function Scene() @{
			<view><text><raw-text text="a" /> <raw-text text="b" /></text> <text>c</text></view>
		}`;
		const output = compile(source, '/src/Scene.lynx.tsrx', {
			renderer: resolvedLynxRenderer,
			hmr: false,
		}).code;

		expect(output.match(/"kind": "text", "value": " "/g)).toHaveLength(1);
		const host = compile(
			'export function Scene() @{ <group><mesh />\n<mesh /> <mesh /></group> }',
			'/src/Scene.object.tsrx',
			{ renderer: { ...baseRenderer, text: 'host' as const }, hmr: false },
		).code;
		expect(host.match(/"kind": "text", "value": " "/g)).toHaveLength(1);
	});

	it('lowers or omits authored text according to the typed renderer policy', () => {
		const source = 'export function Scene() @{ <label>authored text</label> }';
		const host = compile(source, '/src/Scene.object.tsrx', {
			renderer: { ...baseRenderer, text: 'host' as const },
			hmr: false,
		}).code;
		const ignored = compile(source, '/src/Scene.object.tsrx', {
			renderer: { ...baseRenderer, text: 'ignore' as const },
			hmr: false,
		}).code;

		expect(host).toContain('"kind": "text", "value": "authored text"');
		expect(ignored).not.toContain('"kind": "text"');
	});

	it('enforces legal raw-text topology with the Lynx renderer preset', () => {
		const legal = compile(
			'export function Scene() @{ <text>Hello <raw-text text="world" /></text> }',
			'/src/Scene.lynx.tsrx',
			{ renderer: resolvedLynxRenderer, hmr: false },
		).code;

		expect(legal).toContain('"kind": "text", "value": "Hello "');
		expect(legal).toContain('"type": "raw-text"');
		expect(() =>
			compile('export function Scene() @{ <view>illegal</view> }', '/src/Illegal.lynx.tsrx', {
				renderer: resolvedLynxRenderer,
				hmr: false,
			}),
		).toThrow(
			/renderer "lynx" does not allow authored JSX text under <view>\. at \/src\/Illegal\.lynx\.tsrx:1:/,
		);
		expect(() =>
			compile(
				'export function Scene() @{ <view><raw-text text="illegal" /></view> }',
				'/src/IllegalRawText.lynx.tsrx',
				{ renderer: resolvedLynxRenderer, hmr: false },
			),
		).toThrow(
			/renderer "lynx" does not allow <raw-text> under <view>\. at \/src\/IllegalRawText\.lynx\.tsrx:1:/,
		);

		const componentOwned = compile(
			`function Label({children}) @{ <text>{children}</text> }
			 export function Scene() @{ <Label><raw-text text="component-owned" /></Label> }`,
			'/src/ComponentOwnedRawText.lynx.tsrx',
			{ renderer: resolvedLynxRenderer, hmr: false },
		).code;
		expect(componentOwned).toContain('"type": "raw-text"');
	});

	// Lynx has no web Worker and no server RPC transport.
	it.each([
		['background', lynxRenderers, '/project/src/Scene.lynx.tsrx'],
		['main-thread', lynxRspeedyMainThreadRenderers, '/project/src/Scene.tsrx'],
	])('rejects module blocks with the Lynx %s renderer preset', (_, renderers, id) => {
		const compiler = createOctaneCompiler({ root: '/project', hmr: false, renderers });
		for (const kind of ['server', 'worker']) {
			expect(() => compiler.transform(moduleBlockSource(kind), id)).toThrow(
				expect.objectContaining({
					code: 'OCTANE_RENDERER_VALIDATION',
					message: expect.stringContaining(`renderer "lynx" forbids \`module ${kind}\``),
				}),
			);
		}
	});

	it('keeps module blocks on a universal renderer that does not forbid them', () => {
		for (const kind of ['server', 'worker']) {
			const { code } = compile(moduleBlockSource(kind), '/src/Scene.object.tsrx', {
				renderer: baseRenderer,
				hmr: false,
			});
			const sources = parseModule(code, '/dist/Scene.object.js')
				.body.filter((statement) => statement.type === 'ImportDeclaration')
				.map((statement) => statement.source.value);
			expect(sources).toContain(`octane/internal/${kind}-rpc`);
		}
	});

	it('lowers Activity only for renderers that advertise visibility', () => {
		const source = `
			import { Activity } from 'octane';
			export function Scene({mode}) @{
				<Activity mode={mode}><node /></Activity>
			}
		`;

		expect(() =>
			compile(source, '/src/Scene.object.tsrx', {
				renderer: { ...baseRenderer, text: 'host' },
				hmr: false,
			}),
		).toThrow(/Activity requires an explicit renderer visibility capability/);

		const output = compile(source, '/src/Scene.object.tsrx', {
			renderer: {
				...baseRenderer,
				text: 'host' as const,
				capabilities: ['visibility'],
			},
			hmr: false,
		}).code;

		expect(output).toContain('universalActivity as __octaneUniversalActivity');
		expect(output).toContain('__octaneUniversalActivity(mode, () =>');
		expect(output).not.toContain('<Activity');
	});

	it('diagnoses invalid static Activity modes at the authored source', () => {
		expect(() =>
			compile(
				`import { Activity } from 'octane';
				 export function Scene() @{ <Activity mode="collapsed"><node /></Activity> }`,
				'/src/Scene.object.tsrx',
				{
					renderer: {
						...baseRenderer,
						text: 'host',
						capabilities: ['visibility'],
					},
					hmr: false,
				},
			),
		).toThrow(
			/Activity mode must be either "visible" or "hidden"\. at \/src\/Scene\.object\.tsrx:2:/,
		);
	});

	it('maps each universal sheet to its own authored block', () => {
		const source = `export function A() @{ <><style>view { color: red; }</style><view /></> }
export function B() @{ <><style>view { color: blue; }</style><view /></> }`;
		const options = { renderer: { ...baseRenderer, capabilities: ['scoped-styles'] }, hmr: false };
		const result = compile(source, '/src/Styles.object.tsrx', options);
		const mappings = decodeMappings(result.map.mappings);
		const lines = result.code.split('\n');
		for (const [line, color] of ['red', 'blue'].entries()) {
			const generatedLine = lines.findIndex((text) => text.includes(`color: ${color}`));
			const generatedColumn = lines[generatedLine].lastIndexOf(
				'"',
				lines[generatedLine].indexOf(`color: ${color}`),
			);
			const mapping = mappings[generatedLine]
				.filter((segment) => segment[0] <= generatedColumn)
				.at(-1);
			expect(mapping?.slice(2, 4)).toEqual([line, source.split('\n')[line].indexOf('<style>')]);
		}
	});

	it.each([
		'const theme = <style>.row { color: red }</style>;',
		'const base = <style>.row { color: red }</style>; const theme = base;',
	])('diagnoses owner theme captures across renderer boundaries', (setup) => {
		expect(() =>
			compile(
				`import { Canvas } from 'bridge'; ${setup}
			export function App() @{ <Canvas><view class={theme.row} /></Canvas> }`,
				'/src/Boundary.tsrx',
				{
					hmr: false,
					rendererRegistry: { object: { ...baseRenderer, capabilities: ['scoped-styles'] } },
					rendererBoundaries: {
						bridge: { Canvas: { ownerRenderer: 'dom', childRenderer: 'object', prop: 'children' } },
					},
				},
			),
		).toThrow(/theme.*renderer boundary.*declare.*inside.*universal/i);
	});

	it.each(['<style>{css}</style>', '<style href="a.css" precedence="default" />'])(
		'diagnoses style resources outside the static CSS contract: %s',
		(output) => {
			expect(() =>
				compile(`export function Scene({css}) @{ ${output} }`, '/src/Scene.object.tsrx', {
					renderer: { ...baseRenderer, capabilities: ['scoped-styles'] },
					hmr: false,
				}),
			).toThrow(/supports static raw CSS blocks, not browser <style>/);
		},
	);
	it('keeps scoped styles behind an explicit renderer style/assets capability', () => {
		expect(() =>
			compile(
				`export function Scene() @{
					<><node /><style>.node { color: red; }</style></>
				}`,
				'/src/Scene.object.tsrx',
				{ renderer: { ...baseRenderer, text: 'host' }, hmr: false },
			),
		).toThrow(
			/scoped <style> requires renderer capabilities: \["scoped-styles"\] and a registerUniversalStyles export\. at \/src\/Scene\.object\.tsrx:/,
		);
	});

	it('rejects `<style apply={theme} />` on a renderer without a style capability the same way', () => {
		// RFC tsrx-org/RFCs#1 themes are scoped styles too: applying an imported
		// theme trips the same universal diagnostic as an authored block…
		expect(() =>
			compile(
				`import { theme } from './theme.tsrx';
				export function Scene() @{
					<><node /><style apply={theme} /></>
				}`,
				'/src/Scene.object.tsrx',
				{ renderer: { ...baseRenderer, text: 'host' }, hmr: false },
			),
		).toThrow(
			/scoped <style> requires renderer capabilities: \["scoped-styles"\] and a registerUniversalStyles export\. at \/src\/Scene\.object\.tsrx:/,
		);
		// …and declaring a theme in the universal module itself is rejected before
		// the template is even reached (a module-level `<style>` value cannot be
		// lowered to a universal plan).
		expect(() =>
			compile(
				`export const theme = <style>.node { color: red; }</style>;
				export function Scene() @{
					<><node /><style apply={theme} /></>
				}`,
				'/src/Scene.object.tsrx',
				{ renderer: { ...baseRenderer, text: 'host' }, hmr: false },
			),
		).toThrow(/Octane universal compiler: .* at \/src\/Scene\.object\.tsrx:1:/);
	});
});

describe('component-owned Lynx template rows', () => {
	const source = `
		function Row({ row, selected, onSelect }) @{
			<view class={['row', selected && 'selected']}>
				<text bindtap={() => onSelect(row.id)}>{row.label}</text>
			</view>
		}
		export function Scene({ rows, selected, onSelect }) @{
			@for (const row of rows; key row.id) {
				<Row row={row} selected={selected === row.id} onSelect={onSelect} />
			}
		}
	`;

	it('preserves the real component while proving its ordinary keyed loop scope redundant', () => {
		const args = compiledUniversalForArguments(source, { renderer: resolvedLynxRenderer });

		expect(args[9]).toMatchObject({ type: 'Literal', value: true });
		expect(args[2].body).toMatchObject({ type: 'CallExpression' });
		expect(args[2].body.arguments[2]).toMatchObject({
			type: 'CallExpression',
			arguments: [
				{
					type: 'ObjectExpression',
					properties: [
						{ key: { value: 'row' } },
						{ key: { value: 'selected' } },
						{ key: { value: 'onSelect' } },
					],
				},
				{ type: 'UnaryExpression', operator: 'void' },
				{ type: 'Literal', value: false },
				{ type: 'Literal', value: true },
			],
		});
	});

	it('proves the same component scope for the Lynx main-thread renderer', () => {
		const args = compiledUniversalForArguments(source, {
			renderer: resolvedLynxMainThreadRenderer,
		});

		expect(args[9]).toMatchObject({ type: 'Literal', value: true });
		expect(args[2].body).toMatchObject({ type: 'CallExpression' });
		expect(args[2].body.arguments[2]).toMatchObject({
			type: 'CallExpression',
			arguments: [
				{
					type: 'ObjectExpression',
					properties: [
						{ key: { value: 'row' } },
						{ key: { value: 'selected' } },
						{ key: { value: 'onSelect' } },
					],
				},
				{ type: 'UnaryExpression', operator: 'void' },
				{ type: 'Literal', value: false },
				{ type: 'Literal', value: true },
			],
		});
	});

	it('does not grant host template programs to the narrow main-thread capability', () => {
		const args = compiledUniversalForArguments(
			`export function Scene({ items, select }) @{
				@for (const item of items; key item.id) {
					<view id={item.id}>
						<text bindtap={() => select(item.id)}>{item.label}</text>
					</view>
				}
			}`,
			{ renderer: resolvedLynxMainThreadRenderer },
		);

		// Every optional slot stays empty; only the pure row's memo inputs follow.
		expect(args.slice(3, 11).every((arg) => arg.type === 'UnaryExpression')).toBe(true);
		expect(args.slice(11)).toMatchObject([
			{ type: 'ArrayExpression' },
			{ type: 'Literal', value: false },
		]);
	});

	it.each([
		['HMR', source, { hmr: true }],
		[
			'an unsupported renderer',
			source,
			{ renderer: { ...resolvedLynxRenderer, capabilities: [] } },
		],
		['a ref', source.replace('row={row}', 'ref={onSelect} row={row}'), {}],
		['a spread', source.replace('row={row}', '{...row}'), {}],
		['a prototype-sensitive prop', source.replace('row={row}', '__proto__={row} row={row}'), {}],
		['a duplicate prop', source.replace('row={row}', 'row={row} row={row}'), {}],
		[
			'an arbitrary authored call',
			source.replace('selected={selected === row.id}', 'selected={onSelect(row.id)}'),
			{},
		],
	])('keeps the original loop owner for %s', (_label, candidate, options) => {
		for (const renderer of [resolvedLynxRenderer, resolvedLynxMainThreadRenderer]) {
			const args = compiledUniversalForArguments(candidate, {
				renderer,
				...options,
			});

			expect(args[9]).toBeUndefined();
		}
	});

	it('proves the scope redundant when the row key is written on the root', () => {
		// A key on the row's only root is the row key, so it compiles exactly as
		// the header spelling does rather than as a keyed component.
		const keyed = source.replace('row={row}', 'key={row.id} row={row}');
		for (const renderer of [resolvedLynxRenderer, resolvedLynxMainThreadRenderer]) {
			const args = compiledUniversalForArguments(keyed, { renderer });
			expect(args[9]).toMatchObject({ type: 'Literal', value: true });
			expect(args).toEqual(compiledUniversalForArguments(source, { renderer }));
		}
	});
});

describe('constructor-backed Three components in keyed loops', () => {
	it.each([
		['an aliased import', extendedThreeComponent],
		[
			'a direct import',
			extendedThreeComponent
				.replace('extend as register', 'extend')
				.replace('register(DisposableObject)', 'extend(DisposableObject)'),
		],
		[
			'an exported immutable binding',
			extendedThreeComponent.replace('const Disposable =', 'export const Disposable ='),
		],
	])('elides item owners for %s with a trusted immutable host component', (_label, source) => {
		const args = compiledUniversalForArguments(source);

		expect(args.slice(3, 6).map((argument) => argument.value)).toEqual([null, true, true]);
		expect(args[6]).toMatchObject({ type: 'Identifier', name: 'Disposable' });
		expect(args[2].body).toMatchObject({ type: 'ArrayExpression' });
		expect(args[7]).toMatchObject({
			type: 'CallExpression',
			arguments: [
				{ type: 'Literal', value: 'three' },
				{ type: 'Identifier', name: 'Disposable' },
				{ type: 'Literal', value: '["args"]' },
			],
		});
		expect(args[8]).toMatchObject({ type: 'Literal', value: '["args"]' });
	});

	it('preserves the ordered values of boolean, static, and dynamic host props', () => {
		const source = extendedThreeComponent.replace(
			'<Disposable args={[item.id, version]} />',
			'<Disposable enabled label="retained" args={[item.id, version]} />',
		);
		const args = compiledUniversalForArguments(source);

		expect(JSON.parse(args[8].value)).toEqual(['enabled', 'label', 'args']);
		expect(args[2].body.elements).toMatchObject([
			{ type: 'Literal', value: true },
			{ type: 'Literal', value: 'retained' },
			{ type: 'ArrayExpression' },
		]);
	});

	it.each([
		[
			'a parameter shadows the trusted binding',
			extendedThreeComponent.replace('{ items, version }', '{ items, version, Disposable }'),
		],
		[
			'a component-local binding shadows the trusted binding',
			extendedThreeComponent.replace(
				'export function Scene({ items, version }) @{',
				'export function Scene({ items, version, replacement }) @{\nconst Disposable = replacement;',
			),
		],
		[
			'the loop item shadows the trusted binding',
			extendedThreeComponent
				.replace('const item of items; key item.id', 'const Disposable of items; key Disposable.id')
				.replace('[item.id, version]', '[Disposable.id, version]'),
		],
		[
			'the component binding can be reassigned',
			extendedThreeComponent.replace(
				'const Disposable = register(DisposableObject);',
				'let Disposable = register(DisposableObject); Disposable = replacement;',
			),
		],
		[
			'extend comes from another package',
			extendedThreeComponent.replace("'@octanejs/three'", "'another-three-binding'"),
		],
		[
			'extend is called through an unproven namespace',
			extendedThreeComponent
				.replace(
					"import { extend as register } from '@octanejs/three';",
					"import * as Three from '@octanejs/three';",
				)
				.replace('register(DisposableObject)', 'Three.extend(DisposableObject)'),
		],
		[
			'a generic component wraps extend',
			extendedThreeComponent.replace(
				'const Disposable = register(DisposableObject);',
				'const wrap = (constructor) => register(constructor);\nconst Disposable = wrap(DisposableObject);',
			),
		],
		[
			'the constructor registration has additional arguments',
			extendedThreeComponent.replace(
				'register(DisposableObject)',
				'register(DisposableObject, options)',
			),
		],
	])('preserves component ownership when %s', (_label, source) => {
		expect(compiledUniversalForArguments(source)).toHaveLength(3);
	});

	it.each([
		['a ref', '<Disposable ref={reference} args={[item.id, version]} />'],
		['spread props', '<Disposable {...extra} args={[item.id, version]} />'],
		['an event handler', '<Disposable onClick={handler} args={[item.id, version]} />'],
		['explicit children', '<Disposable children={child} args={[item.id, version]} />'],
		['host attachment', '<Disposable attach="material" args={[item.id, version]} />'],
		['a prototype-sensitive prop', '<Disposable __proto__={prototype} />'],
		['duplicate props', '<Disposable args={first} args={second} />'],
		['children', '<Disposable args={[item.id, version]}><mesh /></Disposable>'],
	])('retains scoped item semantics for %s', (_label, element) => {
		const source = extendedThreeComponent.replace(
			'<Disposable args={[item.id, version]} />',
			element,
		);

		expect(compiledUniversalForArguments(source)).toHaveLength(3);
	});

	it('elides item owners when the row key is written on the root', () => {
		// A key on the row's only root is the row key, not a component key.
		const source = extendedThreeComponent.replace(
			'<Disposable args={[item.id, version]} />',
			'<Disposable key={item.id} args={[item.id, version]} />',
		);
		const args = compiledUniversalForArguments(source);

		expect(args.slice(3, 6).map((argument) => argument.value)).toEqual([null, true, true]);
		expect(args).toEqual(compiledUniversalForArguments(extendedThreeComponent));
	});

	it.each([
		['development compilation', { dev: true }],
		['HMR', { hmr: true }],
		['Webpack HMR', { hmr: 'webpack' }],
		['profiling', { profile: true }],
		['a different renderer', { renderer: { ...threeRenderer, id: 'other' } }],
		['an untrusted renderer module', { renderer: { ...threeRenderer, module: 'other/renderer' } }],
	])('does not elide component ownership with %s enabled', (_label, options) => {
		expect(compiledUniversalForArguments(extendedThreeComponent, options)).toHaveLength(3);
	});
});

describe('compact intrinsic host loops', () => {
	const source = `
		export function Scene({ items }) @{
			@for (const item of items; key item.id) {
				<mesh name={item.name} position={[item.x, 0, 0]} />
			}
		}
	`;

	it('passes one hoisted leaf plan and emits raw authored prop values per item', () => {
		const args = compiledUniversalForArguments(source);

		expect(args.slice(3, 6).map((argument) => argument.value)).toEqual([null, true, true]);
		expect(args[6]).toMatchObject({ type: 'UnaryExpression', operator: 'void' });
		expect(args[7]?.type).toBe('Identifier');
		expect(args[2].body).toMatchObject({
			type: 'ArrayExpression',
			elements: [{ type: 'MemberExpression' }, { type: 'ArrayExpression' }],
		});
	});

	it('keeps an empty raw-value array for static intrinsic props', () => {
		const args = compiledUniversalForArguments(
			source.replace('<mesh name={item.name} position={[item.x, 0, 0]} />', '<mesh visible />'),
		);

		expect(args[2].body).toMatchObject({ type: 'ArrayExpression', elements: [] });
		expect(args[7]?.type).toBe('Identifier');
	});

	it('retains ordinary scoped callbacks while HMR is active', () => {
		const args = compiledUniversalForArguments(source, { hmr: true });

		expect(args).toHaveLength(3);
		expect(args[2].body.type).toBe('BlockStatement');
	});
});

describe('universal @for without an explicit key', () => {
	const unkeyed = `
		export function Scene({ items }) @{
			@for (const item of items) {
				<mesh name={item.name} />
			}
		}
	`;

	it('keys the range by position instead of rejecting the loop', () => {
		const args = compiledUniversalForArguments(unkeyed);

		expect(args[1]).toMatchObject({
			type: 'ArrowFunctionExpression',
			params: [{ type: 'Identifier' }, { type: 'Identifier' }],
		});
		expect(args[1].body).toMatchObject({
			type: 'Identifier',
			name: args[1].params[1].name,
		});
	});

	it('keeps the compact leaf plan that a keyed loop over the same body gets', () => {
		const args = compiledUniversalForArguments(unkeyed);

		expect(args.slice(3, 6).map((argument) => argument.value)).toEqual([null, true, true]);
		expect(args[6]).toMatchObject({ type: 'UnaryExpression', operator: 'void' });
		expect(args[7]?.type).toBe('Identifier');
	});

	it('honours a declared index binding in the positional key', () => {
		const args = compiledUniversalForArguments(
			unkeyed.replace('@for (const item of items)', '@for (const item of items; index i)'),
		);

		expect(args[1].params[1]).toMatchObject({ type: 'Identifier', name: 'i' });
		expect(args[1].body).toMatchObject({ type: 'Identifier', name: 'i' });
	});
});

describe('tree-shakable Three intrinsic registration', () => {
	function compiledModule(source: string, options: Record<string, any> = {}): any {
		return parseModule(
			compile(source, '/src/Scene.three.tsrx', {
				renderer: threeRenderer,
				hmr: false,
				...options,
			}).code,
			'/dist/Scene.three.js',
		);
	}

	function namedThreeImports(ast: any): string[] {
		return ast.body
			.filter((statement: any) => statement.type === 'ImportDeclaration')
			.filter((statement: any) => statement.source.value === 'three')
			.flatMap((statement: any) =>
				(statement.specifiers ?? [])
					.filter((specifier: any) => specifier.type === 'ImportSpecifier')
					.map((specifier: any) => specifier.imported.name ?? specifier.imported.value),
			);
	}

	it('imports and registers only the built-in constructors actually authored', () => {
		const ast = compiledModule(`
			export function Scene() @{
				<group>
					<mesh><boxGeometry /><meshBasicMaterial /></mesh>
					<mesh />
				</group>
			}
		`);

		expect(namedThreeImports(ast).sort()).toEqual(
			['Group', 'Mesh', 'BoxGeometry', 'MeshBasicMaterial'].sort(),
		);
		const rendererImport = ast.body.find(
			(statement: any) =>
				statement.type === 'ImportDeclaration' &&
				statement.source.value === '@octanejs/three/renderer',
		);
		const registration = rendererImport.specifiers.find(
			(specifier: any) =>
				(specifier.imported?.name ?? specifier.imported?.value) === 'registerThreeIntrinsic',
		);
		expect(registration).toBeDefined();
		const registrations = ast.body.filter(
			(statement: any) =>
				statement.type === 'ExpressionStatement' &&
				statement.expression.type === 'CallExpression' &&
				statement.expression.callee.name === registration.local.name,
		);
		expect(
			registrations.map((statement: any) => statement.expression.arguments[0].value).sort(),
		).toEqual(['Group', 'Mesh', 'BoxGeometry', 'MeshBasicMaterial'].sort());
	});

	it('keeps custom and primitive host names on their explicit registration path', () => {
		const ast = compiledModule(`
			export function Scene({ object }) @{
				<group><customObject /><primitive object={object} /></group>
			}
		`);

		expect(namedThreeImports(ast)).toEqual(['Group']);
	});

	it.each([
		['ordinary object key', 'register({ BatchedMesh: Polyfill })'],
		['quoted object key', 'register({ "BatchedMesh": Polyfill })'],
		['statically computed object key', 'register({ ["BatchedMesh"]: Polyfill })'],
		['shorthand object key', 'register({ BatchedMesh })'],
	])('keeps older-Three polyfills with an explicitly registered %s', (_label, registration) => {
		const ast = compiledModule(`
			import { extend as register } from '@octanejs/three';
			class Polyfill {}
			const BatchedMesh = Polyfill;
			${registration};
			export function Scene() @{ <group><batchedMesh /></group> }
		`);

		expect(namedThreeImports(ast)).toEqual(['Group']);
	});

	it('does not mistake a shadowed or conditional extension for a registered built-in', () => {
		const ast = compiledModule(`
			import { extend as register } from '@octanejs/three';
			class Polyfill {}
			function later(register) { register({ BatchedMesh: Polyfill }); }
			if (globalThis.installPolyfill) register({ Matrix2: Polyfill });
			export function Scene() @{ <group><batchedMesh /><matrix2 /></group> }
		`);

		expect(namedThreeImports(ast).sort()).toEqual(['Group', 'BatchedMesh', 'Matrix2'].sort());
	});

	it('registers built-ins before authored extensions so custom overrides remain authoritative', () => {
		const ast = compiledModule(`
			import { Mesh as ExternalMesh } from 'three';
			import { extend } from '@octanejs/three';
			const externalExtensions = { Mesh: ExternalMesh };
			extend(externalExtensions);
			export function Scene() @{ <mesh /> }
		`);
		const rendererImport = ast.body.find(
			(statement: any) =>
				statement.type === 'ImportDeclaration' &&
				statement.source.value === '@octanejs/three/renderer',
		);
		const registration = rendererImport.specifiers.find(
			(specifier: any) =>
				(specifier.imported?.name ?? specifier.imported?.value) === 'registerThreeIntrinsic',
		);
		const registrationIndex = ast.body.findIndex(
			(statement: any) =>
				statement.type === 'ExpressionStatement' &&
				statement.expression.callee?.name === registration.local.name,
		);
		const extensionIndex = ast.body.findIndex(
			(statement: any) =>
				statement.type === 'ExpressionStatement' && statement.expression.callee?.name === 'extend',
		);

		expect(registrationIndex).toBeGreaterThanOrEqual(0);
		expect(extensionIndex).toBeGreaterThan(registrationIndex);
	});

	it('recognizes built-ins available across the advertised minimum and current Three releases', () => {
		const ast = compiledModule(`
			export function Scene() @{
				<group><ambientLightProbe /><batchedMesh /><matrix2 /><webXRController /></group>
			}
		`);

		expect(namedThreeImports(ast).sort()).toEqual(
			['Group', 'AmbientLightProbe', 'BatchedMesh', 'Matrix2', 'WebXRController'].sort(),
		);
	});

	it('resolves historical Three JSX aliases without importing nonexistent named exports', () => {
		const ast = compiledModule(`
			export function Scene() @{
				<group><threeAudio /><threeLine /><threePath /><threeSource /></group>
			}
		`);

		expect(namedThreeImports(ast).sort()).toEqual(
			['Group', 'Audio', 'Line', 'Path', 'Source'].sort(),
		);
	});

	it.each([
		['development', { dev: true }],
		['Vite HMR', { hmr: true }],
		['Webpack HMR', { hmr: 'webpack' }],
		['profiling', { profile: true }],
	])('keeps ordinary Three intrinsics available during %s', (_label, options) => {
		const ast = compiledModule('export function Scene() @{ <mesh /> }', options);

		expect(namedThreeImports(ast)).toEqual(['Mesh']);
	});

	it.each([
		['Vite', true],
		['Webpack', 'webpack'],
	])('registers built-ins before %s HMR host plans are evaluated', (_dialect, hmr) => {
		const ast = compiledModule('export function Scene() @{ <mesh /> }', { hmr });
		const rendererImport = ast.body.find(
			(statement: any) =>
				statement.type === 'ImportDeclaration' &&
				statement.source.value === '@octanejs/three/renderer',
		);
		const registration = rendererImport.specifiers.find(
			(specifier: any) =>
				(specifier.imported?.name ?? specifier.imported?.value) === 'registerThreeIntrinsic',
		);
		const plan = rendererImport.specifiers.find(
			(specifier: any) =>
				(specifier.imported?.name ?? specifier.imported?.value) === 'universalPlan',
		);
		const registrationIndex = ast.body.findIndex(
			(statement: any) =>
				statement.type === 'ExpressionStatement' &&
				statement.expression.callee?.name === registration.local.name,
		);
		const planIndex = ast.body.findIndex(
			(statement: any) =>
				statement.type === 'VariableDeclaration' &&
				statement.declarations.some(
					(declaration: any) => declaration.init?.callee?.name === plan.local.name,
				),
		);

		expect(registrationIndex).toBeGreaterThanOrEqual(0);
		expect(planIndex).toBeGreaterThan(registrationIndex);
	});

	it('does not add a Three dependency to other universal renderers', () => {
		const ast = compiledModule('export function Scene() @{ <mesh /> }', {
			renderer: { ...baseRenderer, text: 'ignore' },
		});

		expect(namedThreeImports(ast)).toEqual([]);
	});

	it('keeps component-only and unknown-host modules free of implicit Three imports', () => {
		const component = compiledModule(`
			import { extend } from '@octanejs/three';
			import { Mesh } from 'three';
			const MeshNode = extend(Mesh);
			export function Scene() @{ <MeshNode /> }
		`);
		const unknown = compiledModule('export function Scene() @{ <customObject /> }');

		expect(namedThreeImports(component)).toEqual(['Mesh']);
		expect(namedThreeImports(unknown)).toEqual([]);
	});
});

describe('universal renderer helper imports', () => {
	// Bundlers reject an import of a missing export even when nothing calls it,
	// and a standalone renderer runtime such as the Lynx main thread exports only
	// the helpers its renderer can emit.
	function unreferencedImports(code: string, module: string): string[] {
		const imported: string[] = [];
		const referenced = new Set<string>();
		const seen = new WeakSet<object>();
		const visit = (node: any) => {
			if (node === null || typeof node !== 'object' || seen.has(node)) return;
			seen.add(node);
			if (Array.isArray(node)) {
				for (const child of node) visit(child);
				return;
			}
			if (node.type === 'Identifier') referenced.add(node.name);
			for (const [key, child] of Object.entries(node)) {
				if (key !== 'loc' && key !== 'metadata' && key !== 'parent') visit(child);
			}
		};
		for (const statement of parseModule(code, '/dist/App.js').body) {
			if (statement.type !== 'ImportDeclaration') {
				visit(statement);
			} else if (statement.source.value === module) {
				for (const specifier of statement.specifiers ?? []) imported.push(specifier.local.name);
			}
		}
		return imported.filter((name) => !referenced.has(name));
	}

	const sources = {
		plain: `export function App() @{ <view id="simple" /> }`,
		setupBlock: `
			export function App(props) @{
				<view>@{
					const value = props.label;
					<text>{value as string}</text>
				}</view>
			}
		`,
		controlFlow: `
			export function App(props) @{
				<view>
					@if (props.show) {
						<text>{'shown'}</text>
					} @else {
						<text>{'hidden'}</text>
					}
					@for (const item of props.items; key item.id) {
						<view id={item.id} />
					}
				</view>
			}
		`,
	};

	it.each([
		[
			'the Lynx main thread',
			resolvedLynxMainThreadRenderer,
			{ runtime: 'lynx', thread: 'main-thread' },
		],
		['Lynx background', resolvedLynxRenderer, { runtime: 'lynx', thread: 'background' }],
		['an object renderer', { ...baseRenderer, text: 'host' }, undefined],
	] as const)(
		'imports from %s only the helpers the compiled module references',
		(_name, renderer, universalRuntime) => {
			for (const [source, text] of Object.entries(sources)) {
				for (const hmr of [false, true]) {
					const { code } = compile(text, '/src/App.lynx.tsrx', { renderer, hmr, universalRuntime });
					expect({ source, hmr, unreferenced: unreferencedImports(code, renderer.module) }).toEqual(
						{ source, hmr, unreferenced: [] },
					);
				}
			}
		},
	);
});

describe('universal named default component expressions', () => {
	// The module-scope runtime bindings a compiled module declares, and the one
	// its default export reads.
	function moduleBindings(code: string) {
		const declared: string[] = [];
		let defaultLocal: string | undefined;
		for (const statement of parseModule(code, '/dist/App.js').body) {
			if (statement.type === 'ImportDeclaration') {
				for (const specifier of statement.specifiers ?? []) declared.push(specifier.local.name);
				continue;
			}
			if (statement.type === 'ExportDefaultDeclaration') {
				defaultLocal = statement.declaration.name;
				continue;
			}
			for (const specifier of statement.specifiers ?? []) {
				if ((specifier.exported.name ?? specifier.exported.value) === 'default') {
					defaultLocal = specifier.local.name;
				}
			}
			const declaration =
				statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
			if (declaration?.type === 'VariableDeclaration') {
				for (const declarator of declaration.declarations) declared.push(declarator.id.name);
			} else if (
				declaration?.type === 'FunctionDeclaration' ||
				declaration?.type === 'ClassDeclaration'
			) {
				declared.push(declaration.id.name);
			}
		}
		return { declared, defaultLocal };
	}

	const component = 'export default (function Counter() @{ <node /> })';

	// `export default (function Counter() @{…})` binds `Counter` only inside the
	// component. Its compiled module binding must neither redeclare a module
	// `Counter` nor capture a read of `Counter` the module leaves unbound.
	it.each([
		['an import of its name', `import Counter from './counter.js';`, 1],
		['a class of its name', 'class Counter {}', 1],
		['an unbound JSX element of its name', 'export function Other() @{ <Counter /> }', 0],
		['an unbound JSX member of its name', 'export function Other() @{ <Counter.Item /> }', 0],
	])('binds the component apart from %s', (_label, prelude, count) => {
		for (const hmr of [false, 'vite', 'webpack'] as const) {
			const { code } = compile(`${prelude}\n${component}`, '/src/App.tsrx', {
				renderer: baseRenderer,
				hmr,
			});
			const { declared, defaultLocal } = moduleBindings(code);
			expect(declared.filter((name) => name === 'Counter')).toHaveLength(count);
			expect(defaultLocal).not.toBe('Counter');
			expect(declared).toContain(defaultLocal);
		}
	});

	it('keeps the component bound by its own name when the module does not claim it', () => {
		const prelude = `
			type Counter = number;
			const read = (): Counter => { const Counter = 2; return Counter; };
			const record = { Counter: read() };
			export const pick = () => record.Counter;
		`;
		for (const source of [component, `${prelude}\n${component}`]) {
			for (const hmr of [false, 'vite'] as const) {
				const { code } = compile(source, '/src/App.tsrx', { renderer: baseRenderer, hmr });
				expect(moduleBindings(code).defaultLocal).toBe('Counter');
			}
		}
	});
});
