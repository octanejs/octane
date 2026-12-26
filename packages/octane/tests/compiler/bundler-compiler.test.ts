import { parseModule } from '@tsrx/core';
import { compile } from 'octane/compiler';
import { parseModule as parseCompilerModule } from '@tsrx/oxc/tsrx-core-compat';
import { describe, expect, it, onTestFinished } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import {
	CLIENT_REFERENCE_MANIFEST_FILENAME,
	CLIENT_REFERENCE_MANIFEST_VERSION,
	OCTANE_RUNTIME_REQUESTS,
	canonicalModuleId,
	createClientReferenceManifest,
	createOctaneCompiler,
	findVoidComponentImports,
	resolveOctaneRuntimeRequest,
} from '../../src/compiler/bundler.js';
import { inspectProfileOutput, uniqueMetadata } from '../_profile-output';
import { decodeMappings } from '../_source-map.js';
import { loadCompiledFixtureSource } from '../_server-fixture.js';
import { renderToString } from 'octane/server';
import * as Bindings from '../../src/dom-bindings.js';
import * as BindingStyles from '../../src/dom-binding-styles.js';
import * as BindingSignals from '../../src/dom-binding-signals.js';
import * as SignalRead from '../../src/signals/read-protocol.js';
import { createScope } from 'octane/signals';
import * as Behavior from 'octane/behavior';

const COMPONENT =
	"import { useState } from 'octane';\n" +
	'export function App() @{\n' +
	'  const [count] = useState(0);\n' +
	'  <p>{count as string}</p>\n' +
	'}\n';

const HOOK =
	"import { useState } from 'octane';\n" + 'export function useCount() { return useState(0); }\n';

const RENDER_STATE_UPDATE =
	"import { useState } from 'octane';\n" +
	'export function App(props) @{\n' +
	'  const [value, setValue] = useState(props.value);\n' +
	'  if (value !== props.value) setValue(props.value);\n' +
	'  <p>{value as string}</p>\n' +
	'}\n';

function profileFiles(code: string | undefined): Set<string> {
	if (code === undefined) return new Set();
	const output = inspectProfileOutput(code);
	return new Set(uniqueMetadata([...output.components, ...output.hooks]).map(({ file }) => file));
}

function emittedHeadKey(code: string | undefined): string | undefined {
	return code?.match(/["'](rnh-[0-9a-f]{8})["']/)?.[1];
}

describe('bundler-neutral compiler integration', () => {
	it('retains TypeScript and maps across renderer-selected components and custom hooks', () => {
		const directory = mkdtempSync(join(tmpdir(), 'octane-ts-handoff-'));
		try {
			writeFileSync(
				join(directory, 'package.json'),
				JSON.stringify({ dependencies: { octane: '*' } }),
			);
			for (const target of ['dom', 'valdi']) {
				const compiler = createOctaneCompiler({
					root: directory,
					output: 'ts',
					hmr: false,
					renderers:
						target === 'valdi'
							? {
									registry: { native: { module: '@fixture/adapter', target: 'valdi' } },
									default: 'native',
								}
							: undefined,
				});
				const component = compiler.transform(
					'export interface Props { label: string }\nexport function App(props: Props) @{ <label value={props.label} /> }',
					join(directory, 'App.tsrx'),
				);
				expect(component?.lang).toBe('ts');
				expect(component?.code).toContain('interface Props');
				const source =
					"import { useState } from 'octane';\nexport function useCount(initial: number) { return useState<number>(initial); }";
				const helper = compiler.transform(source, join(directory, 'useCount.ts'));
				expect(helper?.lang).toBe('ts');
				expect(helper?.map.sourcesContent).toEqual([source]);
				expect(helper?.code).toContain('initial: number');
				expect(helper?.code).toContain(target === 'valdi' ? '@fixture/adapter' : 'octane');
				if (target === 'valdi') expect(helper?.code).not.toMatch(/from ['"]octane['"]/);
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it.each(['online', 'once', 'only', 'onclick', 'onkeydown', 'ONCLICK'])(
		'diagnoses %s as an unsupported binding attribute, not an event handler',
		(name) => {
			for (const dev of [false, true]) {
				for (const mode of ['client', 'server'] as const) {
					for (const extension of ['tsx', 'tsrx']) {
						const source = `export function View(props) ${extension === 'tsrx' ? "@{ 'use dom bindings';" : "{ 'use dom bindings'; return ("}
 <div ${name}={props.value} />
${extension === 'tsrx' ? '}' : '); }'}`;
						const id = `/src/AttributeView.${extension}`;
						const moduleIds =
							mode === 'server'
								? [id]
								: [id, `${id}?octane-bindings=View`, `${id}?octane-bindings=View&octane-mount=1`];
						for (const moduleId of moduleIds) {
							expect(() => compile(source, moduleId, { mode, dev, hmr: false })).toThrow(
								`attribute ${JSON.stringify(name)} is not supported in binding views`,
							);
						}
					}
				}
			}
		},
	);

	// List numbering and row spans are presentation channels. Form values, form
	// identity and a spelling the numeric rule would not match stay outside.
	it.each([
		['<ol start={props.value}><li value={props.value}>A</li></ol>', null],
		['<table><tbody><tr><td rowspan={props.value}>A</td></tr></tbody></table>', null],
		['<svg><text start={props.value}>A</text></svg>', null],
		[
			'<select><option value={props.value}>A</option></select>',
			'native state and identity attribute "value" must be static or explicitly unbound',
		],
		[
			'<data value={props.value}>A</data>',
			'native state and identity attribute "value" must be static or explicitly unbound',
		],
		[
			'<input form={props.value} />',
			'native state and identity attribute "form" must be static or explicitly unbound',
		],
		[
			'<svg><text rowSpan={props.value}>A</text></svg>',
			'attribute "rowSpan" is not supported in binding views',
		],
	])('classifies bound %s as a presentation channel or rejects it', (markup, message) => {
		for (const dev of [false, true]) {
			for (const mode of ['client', 'server'] as const) {
				for (const extension of ['tsx', 'tsrx']) {
					const source = `export function View(props) ${extension === 'tsrx' ? "@{ 'use dom bindings';" : "{ 'use dom bindings'; return ("}
 ${markup}
${extension === 'tsrx' ? '}' : '); }'}`;
					const id = `/src/AttributeView.${extension}`;
					const moduleIds =
						mode === 'server'
							? [id]
							: [id, `${id}?octane-bindings=View`, `${id}?octane-bindings=View&octane-mount=1`];
					for (const moduleId of moduleIds) {
						// Strong reaches only the `.tsrx` view; a Strong `.tsx` module is an error.
						const strong = extension === 'tsrx';
						const result = () => compile(source, moduleId, { mode, dev, hmr: false, strong });
						if (message === null) expect(result).not.toThrow();
						else expect(result).toThrow(message);
					}
				}
			}
		}
	});

	it.each([
		'(external as typeof external)(stylex.attrs(styles))',
		'external!(stylex.attrs(styles))',
		'(external satisfies typeof external)((stylex.attrs(styles) as object))',
		'external((stylex.attrs as typeof stylex.attrs)(styles))',
		'external(stylex.attrs!(styles))',
		'external((stylex as typeof stylex).attrs(styles))',
		'external(stylex!.attrs(styles))',
		'external((stylex satisfies typeof stylex).attrs(styles))',
		'external((((stylex as typeof stylex)!) satisfies typeof stylex).attrs(styles))',
		'external(((stylex as typeof stylex).nested as typeof stylex.nested).attrs(styles))',
		'external(((stylex!.nested)! satisfies typeof stylex.nested).attrs(styles))',
	])('preserves typed unbound provider spreads: %s', (spread) => {
		const styles = { class: 'styled', style: { color: 'red' } };
		const runtimeModules = {
			'@stylexjs/stylex': {
				attrs: (value: unknown) => value,
				nested: { attrs: (value: unknown) => value },
			},
			'octane/behavior': Behavior,
		};
		for (const dev of [false, true]) {
			for (const extension of ['tsx', 'tsrx']) {
				const source = `import { unbound as external } from 'octane/behavior';
import * as stylex from '@stylexjs/stylex';
export function View({ styles, label }) ${extension === 'tsrx' ? "@{ 'use dom bindings';" : "{ 'use dom bindings'; return ("}
 <div {...${spread}} aria-label={label} />
${extension === 'tsrx' ? '}' : '); }'}`;
				const id = `/project/src/TypedSpread.${extension}`;
				const compileOptions = {
					dev,
					hmr: false,
					knownAttributeSpreads: [
						{
							source: '@stylexjs/stylex',
							imported: '*',
							members: spread.includes('.nested') ? ['nested', 'attrs'] : ['attrs'],
							fields: ['class', 'style'],
							style: 'object' as const,
						},
					],
				};
				const server = loadCompiledFixtureSource(source, {
					id,
					mode: 'server',
					compileOptions,
					runtimeModules,
				});
				const html = renderToString(server.View, { styles, label: 'Message' }).html;
				expect(html).toContain('class="styled"');
				expect(html).toContain('color:red');
				expect(html).toContain('aria-label="Message"');
				for (const moduleId of [id, `${id}?octane-bindings=View`])
					expect(() =>
						parseModule(
							compile(source, moduleId, { ...compileOptions, mode: 'client' }).code,
							'TypedSpread.js',
						),
					).not.toThrow();
				// External provider fields have the same ownership boundary as an
				// unbound object, including class/className aliases in either direction.
				for (const providerClass of ['class', 'className']) {
					for (const mode of ['client', 'server'] as const) {
						const options = {
							...compileOptions,
							mode,
							knownAttributeSpreads: [
								{ ...compileOptions.knownAttributeSpreads[0], fields: [providerClass, 'style'] },
							],
						};
						const withAttribute = (attribute: string) =>
							source
								.replace('{ styles, label }', '{ styles, label, owned$ }')
								.replace('aria-label={label}', `${attribute} aria-label={label}`);
						for (const name of ['class', 'className', 'style']) {
							const conflict = withAttribute(
								name === 'style' ? 'style={{ color: owned$ }}' : `${name}={owned$}`,
							);
							for (const moduleId of mode === 'client' ? [id, `${id}?octane-bindings=View`] : [id])
								expect(() => compile(conflict, moduleId, options)).toThrow(
									/unbound spreads must not contribute owned attribute/,
								);
							for (const value of ['"fixed"', '{external(owned$)}'])
								expect(() => compile(withAttribute(`${name}=${value}`), id, options)).not.toThrow();
							expect(() =>
								compile(conflict, id, {
									...options,
									knownAttributeSpreads: [
										{
											...options.knownAttributeSpreads[0],
											fields: name === 'style' ? [providerClass] : ['style'],
											style: name === 'style' ? undefined : 'object',
										},
									],
								}),
							).not.toThrow();
						}
						const provider = `stylex.${spread.includes('.nested') ? 'nested.' : ''}attrs(styles)`;
						expect(() => compile(withAttribute(`{...${provider}}`), id, options)).toThrow(
							/known spread conflicts with attribute/,
						);
						expect(() =>
							compile(
								source.replace(
									`{...${spread}} aria-label={label}`,
									`aria-label={label} {...${spread}}`,
								),
								id,
								options,
							),
						).toThrow(/unbound attribute spreads must precede owned binding attributes/);
					}
				}
				// Transparent receiver syntax must retain the fixed-field contract
				// even without the unbound escape hatch for generic spreads.
				if (spread.startsWith('external(')) {
					const owned = source.replace(spread, spread.slice('external('.length, -1));
					for (const mode of ['client', 'server'] as const)
						expect(() => compile(owned, id, { ...compileOptions, mode })).not.toThrow();
				}
				for (const rejected of [
					source.replace('{ styles, label }', '{ styles, label, external }'),
					source.replace('{ styles, label }', '{ styles, label, stylex }'),
					source.replace(spread, 'external?.(stylex.attrs(styles))'),
					...[
						'(stylex as typeof stylex)["attrs"](styles)',
						'(stylex as typeof stylex)?.attrs(styles)',
						'(stylex as typeof stylex).attrs?.(styles)',
						'((stylex as typeof stylex)["nested"]).attrs(styles)',
						'((stylex as typeof stylex)?.nested).attrs(styles)',
						'(stylex as typeof stylex).other(styles)',
					].map((call) => source.replace(spread, call)),
				])
					expect(() => compile(rejected, id, { ...compileOptions, mode: 'client' })).toThrow(
						/explicitly unbound|pure projections|unbound requires/,
					);
			}
		}
	});

	it('preserves compiler signal capability through client and server runtime-request transforms', () => {
		const cleanupSource = `import { useLayoutEffect } from 'octane';
export function Lifecycle(props) @{
 useLayoutEffect(() => () => props.cleanups.push('cleanup'), []);
 <span>ordinary</span>
}
export function View(props) @{ 'use dom bindings'; <p>{props.label as string}</p> }`;
		for (const mode of ['client', 'server'] as const) {
			for (const dev of [false, true]) {
				const result = compile(cleanupSource, '/project/src/View.tsrx', { mode, dev, hmr: false });
				expect(result.code).not.toBe('');
				expect(() => parseModule(result.code, 'View.js')).not.toThrow();
			}
		}
		const compiler = createOctaneCompiler({
			root: '/project',
			knownAttributeSpreads: [
				{ source: '@stylexjs/stylex', imported: 'attrs', fields: ['class', 'style'] },
				{
					source: '@stylexjs/stylex',
					imported: 'props',
					fields: ['className', 'style'],
					style: 'object',
				},
			],
		});
		const bindingSource = `export function View(props) @{ 'use dom bindings'; <p>{props.label as string}</p> }`;
		for (const query of [
			'octane-props=%5B1%2C%5B%5D%5D',
			'octane-bindings=View&octane-props=not-json',
			'octane-bindings=View&octane-props=%5B2%2C%5B%5D%5D',
			'octane-bindings=View&octane-props=%5B1%2Cnull%5D',
			'octane-bindings=View&octane-props=%5B1%2C%5B1%5D%5D',
			'octane-bindings=View&octane-props=%5B1%2C%5B%5D%2Cnull%5D',
			'octane-bindings=View&octane-props=%5B1%2C%5B%22label%22%2C%22label%22%5D%5D',
			'octane-bindings=View&octane-props=%5B1%2C%5B%5D%5D&octane-props=%5B1%2C%5B%5D%5D',
		]) {
			const id = `/project/src/View.tsrx?${query}`;
			expect(() => compile(bindingSource, id, { mode: 'client', hmr: false })).toThrowError(
				/octane-props/,
			);
			expect(() => compiler.transform(bindingSource, id, { environment: 'client' })).toThrowError(
				/octane-props/,
			);
		}
		const childSource = `export function ClosedChild({ ...rest }) @{ 'use dom bindings'; <button {...rest} /> }`;
		const pairSource = `import { ClosedChild } from './ClosedChild.tsrx';
export function Pair(props) @{
 'use dom bindings';
 <section>
  <ClosedChild title={props.title} data-second={props.second} />
  <ClosedChild data-second={props.second} title={props.title} />
  <ClosedChild title={props.title} data-second={props.second} />
 </section>
}`;
		for (const dev of [false, true]) {
			const pair = compiler.transform(pairSource, '/project/src/Pair.tsrx?octane-bindings=Pair', {
				environment: 'client',
				dev,
				hmr: false,
			})!;
			const requests: string[] = [];
			for (const node of parseModule(pair.code, 'Pair.js').body) {
				if (
					node.type === 'ImportDeclaration' &&
					node.source.value.startsWith('./ClosedChild.tsrx?')
				)
					requests.push(node.source.value);
			}
			expect(requests).toEqual(
				[
					['title', 'data-second'],
					['data-second', 'title'],
				].map(
					(keys) =>
						`./ClosedChild.tsrx?octane-bindings=ClosedChild&octane-mount=1&octane-props=${encodeURIComponent(JSON.stringify([1, keys]))}`,
				),
			);
			// The bundler canonicalizes the file before compiling it. Extraction
			// must still receive each request's complete closed caller shape.
			for (const request of [
				...requests,
				`./ClosedChild.tsrx?octane-bindings=ClosedChild&octane-props=${encodeURIComponent(JSON.stringify([1, []]))}`,
			]) {
				const id = `/project/src/${request.slice(2)}`;
				const selected = compiler.transform(childSource, id, {
					environment: 'client',
					dev,
					hmr: false,
				})!;
				expect(() => parseModule(selected.code, 'ClosedChild.js')).not.toThrow();
				expect(() => compiler.transform(childSource, id, { environment: 'server' })).toThrow(
					/client DOM target/,
				);
			}
			expect(() =>
				compiler.transform(
					childSource,
					'/project/src/ClosedChild.tsrx?octane-bindings=ClosedChild',
					{
						environment: 'client',
						dev,
						hmr: false,
					},
				),
			).toThrow(/spread/);
		}
		for (const environment of ['client', 'server'] as const) {
			for (const extension of ['ts', 'js', 'tsrx']) {
				const result = compiler.transform(
					`import { signal$ } from 'octane/signals'; export const draft$ = signal$('');`,
					`/project/src/state.${extension}`,
					{ environment, explicitRuntimeRequests: true },
				);
				expect(result?.streamedSignals).toBe(true);
			}
			expect(
				compiler.transform(HOOK, '/project/src/useCount.ts', {
					environment,
					explicitRuntimeRequests: true,
				})?.streamedSignals,
			).toBeUndefined();
			const source = `import { attrs as nativeAttrs } from '@stylexjs/stylex';
export function Styled(props) @{ 'use dom bindings'; <div {...nativeAttrs(props.styles)} /> }`;
			expect(
				compiler.transform(source, '/project/src/Styled.tsrx', { environment }),
			).not.toBeNull();
			if (environment === 'client')
				expect(
					compiler.transform(source, '/project/src/Styled.tsrx?octane-bindings=Styled', {
						environment,
					}),
				).not.toBeNull();
			expect(() =>
				createOctaneCompiler({ root: '/project' }).transform(
					source,
					'/project/src/Styled.tsrx?octane-bindings=Styled',
					{ environment },
				),
			).toThrow();
			for (const extension of ['tsx', 'tsrx']) {
				const source = `import { props as styleProps } from '@stylexjs/stylex';
export function Styled(props) ${extension === 'tsrx' ? "@{ 'use dom bindings'; <div {...styleProps(props.styles)} /> }" : "{ 'use dom bindings'; return <div {...styleProps(props.styles)} />; }"}`;
				expect(
					compiler.transform(source, `/project/src/Styled.${extension}`, { environment }),
				).not.toBeNull();
				if (environment === 'client') {
					const selected = compiler.transform(
						source,
						`/project/src/Styled.${extension}?octane-bindings=Styled`,
						{ environment },
					);
					expect(selected?.code).toContain('octane/dom-binding-styles');
					expect(selected?.code).not.toContain('octane/internal/client');
				}
			}
		}
		const factory = (styles: { className: string; style: object }[]) => ({
			...styles[0],
			'data-style-src': 'source',
		});
		const styles = { className: 'styled', style: { color: 'red' } };
		const runtimeModules = {
			'@stylexjs/stylex': { props: factory, default: { props: factory } },
			'octane/dom-bindings': Bindings,
			'octane/dom-binding-styles': BindingStyles,
			'octane/dom-binding-signals': BindingSignals,
		};
		for (const provider of [
			{ imported: 'props', prelude: "import { props as factory } from '@stylexjs/stylex';" },
			{
				imported: '*',
				members: ['props'],
				prelude: "import * as factory from '@stylexjs/stylex';",
			},
			{
				imported: 'default',
				members: ['props'],
				prelude: "import factory from '@stylexjs/stylex';",
			},
			{ imported: 'props', prelude: '' },
		]) {
			const contract = {
				source: '@stylexjs/stylex',
				imported: provider.imported,
				members: provider.members,
				fields: ['className', 'style', 'data-style-src'],
				style: 'object' as const,
				jsxAttribute: 'sx',
			};
			for (const dev of [false, true]) {
				for (const extension of ['tsx', 'tsrx']) {
					// The parameter shadows every authored factory import. A generated
					// import must not capture another authored binding either.
					const source = `${provider.prelude}
const _jsxAttribute = 'untouched';
export function Styled(factory) ${extension === 'tsrx' ? "@{ 'use dom bindings';" : "{ 'use dom bindings'; return ("}
 <div title={_jsxAttribute} sx={[factory.styles]} />
${extension === 'tsrx' ? '}' : '); }'}`;
					const id = `/project/src/Shorthand.${extension}`;
					const compileOptions = { dev, hmr: false, knownAttributeSpreads: [contract] };
					const server = loadCompiledFixtureSource(source, {
						id,
						mode: 'server',
						compileOptions,
						runtimeModules,
					});
					const html = renderToString(server.Styled, { styles }).html;
					expect(html).toContain('class="styled"');
					expect(html).toContain('color:red');
					expect(html).toContain('data-style-src="source"');
					expect(html).toContain('title="untouched"');
					expect(html).not.toContain(' sx=');
					expect(() =>
						parseModule(
							compile(source, id, { ...compileOptions, mode: 'client' }).code,
							'Shorthand.js',
						),
					).not.toThrow();
					const bindings = loadCompiledFixtureSource(source, {
						id: `${id}?octane-bindings=Styled`,
						mode: 'client',
						compileOptions,
						runtimeModules,
					}).default;
					expect(bindings.project({ styles })).toEqual([
						'untouched',
						'styled',
						{ color: 'red' },
						'source',
					]);
				}
			}
			const unchanged = `export function Child(props) { return props.sx; }
export function App() @{ <><Child sx="component"/><div sx="native"/><div sx/></> }`;
			const server = loadCompiledFixtureSource(unchanged, {
				id: '/project/src/Unchanged.tsrx',
				mode: 'server',
				compileOptions: { knownAttributeSpreads: [contract] },
				runtimeModules,
			});
			expect(renderToString(server.App).html).toContain('component');
			expect(renderToString(server.App).html).toContain('sx="native"');
			for (const invalid of ['', 'bad name', 'ns:sx']) {
				expect(() =>
					compile(COMPONENT, '/project/src/Invalid.tsrx', {
						knownAttributeSpreads: [{ ...contract, jsxAttribute: invalid }],
					}),
				).toThrow(/jsxAttribute/);
			}
			expect(() =>
				compile(COMPONENT, '/project/src/Ambiguous.tsrx', {
					knownAttributeSpreads: [contract, { ...contract, source: 'another-provider' }],
				}),
			).toThrow(/jsxAttribute/);
		}
		const scope = createScope({ scopeKey: 'compiler-sx-projection' });
		try {
			const height$ = scope.signal$<number | null>('height', 12);
			const height = (value: number | null) => ({
				className: value === null ? undefined : 'height',
				style: value === null ? undefined : { '--height': `${value}px` },
				'data-style-src': 'height',
			});
			const appearance$ = scope.signal$('appearance', height(12));
			const projectionContract = {
				source: '@stylexjs/stylex',
				imported: '*',
				members: ['props'],
				fields: ['className', 'style', 'data-style-src'],
				style: 'object' as const,
				jsxAttribute: 'sx',
			};
			for (const [expression, initial] of [
				['stylex.height(props.height$)', 12],
				['props.appearance$', 12],
				['stylex.height(props.height$ === null ? null : props.height$ * 2)', 24],
			] as const) {
				const source = `import * as stylex from '@stylexjs/stylex';
export function Styled(props) @{ 'use dom bindings'; <div sx={${expression}}/> }`;
				const server = loadCompiledFixtureSource(source, {
					id: '/project/src/Reactive.tsrx',
					mode: 'server',
					compileOptions: { knownAttributeSpreads: [projectionContract] },
					runtimeModules: {
						'@stylexjs/stylex': { props: (value: unknown) => value, height },
						'octane/internal/signal-read': SignalRead,
						'octane/dom-binding-signals': BindingSignals,
						'octane/dom-binding-styles': BindingStyles,
					},
				});
				expect(renderToString(server.Styled, { height$, appearance$ }).html).toContain(
					`--height:${initial}px`,
				);
				height$.set(null);
				appearance$.set(height(null));
				expect(renderToString(server.Styled, { height$, appearance$ }).html).not.toContain(
					'--height:',
				);
				height$.set(12);
				appearance$.set(height(12));
			}
			for (const sibling of ['className="other"', 'style={{ color: "red" }}', '{...props.extra}']) {
				expect(() =>
					compile(
						`export function Styled(props) @{ <div sx={props.appearance$} ${sibling}/> }`,
						'/project/src/Conflicting.tsrx',
						{ knownAttributeSpreads: [projectionContract] },
					),
				).toThrow(/cannot overlap/);
			}
			const staticCode = compile(
				`export function Styled(props) @{ <div sx={props.appearance}/> }`,
				'/project/src/Static.tsrx',
				{ knownAttributeSpreads: [projectionContract] },
			).code;
			expect(staticCode).not.toContain('octane/internal/signal-read');
		} finally {
			scope.dispose();
		}
	});

	it('keeps descriptor exports consistent across preflight and fallback parsing', () => {
		const authority = Symbol('test descriptor preflight');
		const compiler = createOctaneCompiler({
			_descriptorPreflightAuthority: authority,
			root: '/project',
		} as any);
		const id = '/project/src/App.tsrx';
		const marked = `
			import { descriptorChildren } from 'octane';
			function Impl(props) { return props.children; }
			export const Marked = descriptorChildren(Impl);
		`;
		const ordinary = 'export const Ordinary = 1;';
		const prepare = (source: string, transformedSource = source, ast = parseModule(source, id)) =>
			(compiler as any)._prepareDescriptorChildrenExports(
				authority,
				(compiler as any)._analyzeDescriptorChildrenExports(authority, source, id, ast),
				transformedSource,
				id,
			);
		expect(() =>
			(compiler as any)._analyzeDescriptorChildrenExports(
				Symbol('unowned'),
				marked,
				id,
				parseModule(marked, id),
			),
		).toThrow(/Invalid descriptor-children preflight input/);
		const proof = prepare(marked);

		const mismatched = compiler.transform(ordinary, id, {
			_descriptorChildrenExportsProof: proof,
		} as any);
		expect(mismatched?.descriptorChildrenExports).toEqual([]);

		const matching = compiler.transform(marked, id, {
			_descriptorChildrenExportsProof: prepare(marked),
		} as any);
		expect(matching?.descriptorChildrenExports).toEqual(['Marked']);

		// Both parsers support Unicode-set regular expressions. Reusing a consumed
		// proof or changing the module query must preserve the fallback's exports.
		const unicodeSets = `${marked}\nconst unicodeSets = /[a&&b]/v;`;
		expect(compiler.transform(unicodeSets, id)?.descriptorChildrenExports).toEqual(['Marked']);
		const oneShotProof = prepare(unicodeSets, unicodeSets, parseCompilerModule(unicodeSets, id));
		const firstUse = compiler.transform(unicodeSets, id, {
			_descriptorChildrenExportsProof: oneShotProof,
		} as any);
		expect(firstUse?.descriptorChildrenExports).toEqual(['Marked']);
		const reused = compiler.transform(unicodeSets, id, {
			_descriptorChildrenExportsProof: oneShotProof,
		} as any);
		expect(reused?.descriptorChildrenExports).toEqual(['Marked']);
		const changedSource = compiler.transform(ordinary, id, {
			_descriptorChildrenExportsProof: oneShotProof,
		} as any);
		expect(changedSource?.descriptorChildrenExports).toEqual([]);

		const idProof = prepare(unicodeSets, unicodeSets, parseCompilerModule(unicodeSets, id));
		const mismatchedId = compiler.transform(unicodeSets, `${id}?changed`, {
			_descriptorChildrenExportsProof: idProof,
		} as any);
		expect(mismatchedId?.descriptorChildrenExports).toEqual(['Marked']);
	});

	it('reuses a descriptor-export analysis only for its compiler, exact source, and module id', () => {
		const authority = Symbol('test descriptor preflight');
		const options = { _descriptorPreflightAuthority: authority, root: '/project' } as any;
		const compiler = createOctaneCompiler(options);
		const id = '/project/src/App.tsrx';
		const source = 'export const Ordinary = 1;';
		// The trusted authority supplies the AST. Classifying a marked module under
		// this ordinary source makes a used proof report Marked, while the
		// compiler's own string fallback reports nothing.
		const marked = `
			import { descriptorChildren } from 'octane';
			function Impl(props) { return props.children; }
			export const Marked = descriptorChildren(Impl);
		`;
		const receipt = (compiler as any)._analyzeDescriptorChildrenExports(
			authority,
			source,
			id,
			parseModule(marked, id),
		);
		const prepare = (target = compiler, preparedSource = source, preparedId = id) =>
			(target as any)._prepareDescriptorChildrenExports(
				authority,
				receipt,
				preparedSource,
				preparedId,
			);
		const exportsWith = (proof: unknown) =>
			(
				compiler.transform(source, id, { _descriptorChildrenExportsProof: proof } as any) as {
					descriptorChildrenExports?: string[];
				} | null
			)?.descriptorChildrenExports;

		expect(() =>
			(compiler as any)._prepareDescriptorChildrenExports(Symbol('unowned'), receipt, source, id),
		).toThrow(/Invalid descriptor-children preflight input/);
		expect(exportsWith(null)).toEqual([]);

		// One receipt can serve every environment, but each transform consumes its
		// own proof.
		const first = prepare();
		const second = prepare();
		expect(second).not.toBe(first);
		expect(exportsWith(first)).toEqual(['Marked']);
		expect(exportsWith(first)).toEqual([]);
		expect(exportsWith(second)).toEqual(['Marked']);

		expect(prepare(createOctaneCompiler(options))).toBeNull();
		expect(prepare(compiler, `${source}\n`)).toBeNull();
		expect(prepare(compiler, source, `${id}?hydrate=Island`)).toBeNull();
	});

	it('enforces project-wide Strong mode on both client and server without claiming dependencies', () => {
		const compiler = createOctaneCompiler({ root: '/project', strong: true });

		for (const environment of ['client', 'server'] as const) {
			expect(() =>
				compiler.transform(RENDER_STATE_UPDATE, '/project/src/App.tsrx', { environment }),
			).toThrow(/OCTANE_STRONG_RENDER_STATE_UPDATE|useLinkedState/);
			expect(() =>
				compiler.transform(RENDER_STATE_UPDATE, '/project/node_modules/example/App.tsrx', {
					environment,
				}),
			).not.toThrow();
			expect(() =>
				compiler.transform(RENDER_STATE_UPDATE, '/linked/example/App.tsrx', { environment }),
			).not.toThrow();
		}
	});

	it('does not apply application Strong mode to a separate package inside the project root', () => {
		const root = mkdtempSync(join(tmpdir(), 'octane-strong-package-boundary-'));
		try {
			writeFileSync(
				join(root, 'package.json'),
				JSON.stringify({ name: 'application', private: true }),
			);
			const appDirectory = join(root, 'src');
			const dependencyDirectory = join(root, 'packages', 'compatibility-binding');
			mkdirSync(appDirectory, { recursive: true });
			mkdirSync(dependencyDirectory, { recursive: true });
			writeFileSync(
				join(dependencyDirectory, 'package.json'),
				JSON.stringify({ name: '@example/compatibility-binding', dependencies: { octane: '*' } }),
			);
			const compiler = createOctaneCompiler({ root, strong: true });

			expect(() => compiler.transform(RENDER_STATE_UPDATE, join(appDirectory, 'App.tsrx'))).toThrow(
				/OCTANE_STRONG_RENDER_STATE_UPDATE|useLinkedState/,
			);
			expect(() =>
				compiler.transform(RENDER_STATE_UPDATE, join(dependencyDirectory, 'Binding.tsrx')),
			).not.toThrow();
			expect(() =>
				compiler.transform(
					`'use strong';\n${RENDER_STATE_UPDATE}`,
					join(dependencyDirectory, 'Strong.tsrx'),
				),
			).toThrow(/OCTANE_STRONG_RENDER_STATE_UPDATE|useLinkedState/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('honors Strong directives in dependency modules that manage their own hook slots', () => {
		const root = mkdtempSync(join(tmpdir(), 'octane-strong-manual-hook-slots-'));
		try {
			writeFileSync(
				join(root, 'package.json'),
				JSON.stringify({ name: 'application', private: true }),
			);
			const packageDirectory = join(root, 'packages', 'manual-binding');
			const sourceDirectory = join(packageDirectory, 'src');
			mkdirSync(sourceDirectory, { recursive: true });
			writeFileSync(
				join(packageDirectory, 'package.json'),
				JSON.stringify({
					name: '@example/manual-binding',
					dependencies: { octane: '*' },
					octane: { hookSlots: { manual: ['src'] } },
				}),
			);
			const source =
				"import { useState } from 'octane';\n" +
				'export function useBroken() { const [value, update] = useState(0); update(value); }';
			const compiler = createOctaneCompiler({ root, strong: true });
			const filename = join(sourceDirectory, 'use-broken.ts');

			expect(() => compiler.transform(source, filename)).not.toThrow();
			expect(() => compiler.transform(`'use strong';\n${source}`, filename)).toThrow(
				/OCTANE_STRONG_RENDER_STATE_UPDATE|useLinkedState/,
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('lets each module opt into Strong mode independently of the project setting', () => {
		const compiler = createOctaneCompiler({ root: '/project', strong: false });
		const optedIn = `'use strong';\n${RENDER_STATE_UPDATE}`;

		expect(() => compiler.transform(RENDER_STATE_UPDATE, '/project/src/Legacy.tsrx')).not.toThrow();
		expect(() => compiler.transform(optedIn, '/project/src/Strong.tsrx')).toThrow(
			/OCTANE_STRONG_RENDER_STATE_UPDATE|useLinkedState/,
		);
		expect(() => compiler.transform(optedIn, '/project/node_modules/example/Strong.tsrx')).toThrow(
			/OCTANE_STRONG_RENDER_STATE_UPDATE|useLinkedState/,
		);
	});

	it('shares literal-label child requests by default and bounds opted-in facts', () => {
		const source = `import { FixedChild } from './FixedChild.tsrx';
export function Pair(props) @{ 'use dom bindings'; <section>
 <FixedChild variant="ghost" radius="full" label="First" title={props.title} />
 <FixedChild variant="ghost" radius="full" label="Second" title={props.title} />
</section> }`;
		const id = '/src/Pair.tsrx?octane-bindings=Pair';
		const keys = ['variant', 'radius', 'label', 'title'];
		for (const dev of [false, true]) {
			const options = { mode: 'client' as const, hmr: false, dev };
			const generic = compile(source, id, options).code;
			expect(compile(source, id, { ...options, domBindingFixedProps: [] }).code).toBe(generic);
			for (const [code, shape] of [
				[generic, [1, keys]],
				[createOctaneCompiler({ hmr: false }).transform(source, id, { dev })!.code, [1, keys]],
				[
					compile(source, id, { ...options, domBindingFixedProps: ['variant', 'radius'] }).code,
					[
						2,
						keys,
						[
							['variant', 'ghost'],
							['radius', 'full'],
						],
					],
				],
				[
					createOctaneCompiler({
						hmr: false,
						domBindingFixedProps: ['variant', 'radius'],
					}).transform(source, id, { dev })!.code,
					[
						2,
						keys,
						[
							['variant', 'ghost'],
							['radius', 'full'],
						],
					],
				],
			] as const) {
				const requests = parseModule(code, 'Pair.js').body.filter(
					(node) =>
						node.type === 'ImportDeclaration' && node.source.value.startsWith('./FixedChild.tsrx?'),
				);
				expect(requests).toHaveLength(1);
				expect(requests[0].source.value).toBe(
					'./FixedChild.tsrx?octane-bindings=FixedChild&octane-mount=1&octane-props=' +
						encodeURIComponent(JSON.stringify(shape)),
				);
			}
		}
	});

	it('rejects malformed fixed child values before transforming a binding view', () => {
		const compiler = createOctaneCompiler({ hmr: false });
		const source = `export function Fixed({ value }) @{ 'use dom bindings'; <span title={value} /> }`;
		for (const shape of [
			[2, ['value'], []],
			[2, ['value'], [['missing', 'x']]],
			[2, ['value'], [['value', {}]]],
			[2, ['value'], [['value', ['x']]]],
			[
				2,
				['value'],
				[
					['value', 'x'],
					['value', false],
				],
			],
			[2, ['value'], [['value', 1, 2]]],
		]) {
			const id =
				'/src/fixed.tsrx?octane-bindings=Fixed&octane-props=' +
				encodeURIComponent(JSON.stringify(shape));
			expect(() => compile(source, id, { mode: 'client', hmr: false })).toThrow(/fixed values/);
			expect(() => compiler.transform(source, id, { environment: 'client' })).toThrow(
				/fixed values/,
			);
		}
	});

	it('applies Strong mode to project-owned custom hooks without restricting deferred callbacks', () => {
		const compiler = createOctaneCompiler({ root: '/project', strong: true });
		const eagerHook =
			"import { useState } from 'octane';\n" +
			'export function useCount(value) { const [current, update] = useState(value); update(value); return current; }';
		const deferredHook =
			"import { useState } from 'octane';\n" +
			'export function useCount(value) { const [current, update] = useState(value); return [current, () => update(value)]; }';

		expect(() => compiler.transform(eagerHook, '/project/src/use-count.ts')).toThrow(
			/OCTANE_STRONG_RENDER_STATE_UPDATE|useLinkedState/,
		);
		expect(() => compiler.transform(deferredHook, '/project/src/use-count.js')).not.toThrow();
	});

	it('reports the same Strong decision for a module as transform enforces', () => {
		const root = mkdtempSync(join(tmpdir(), 'octane-strong-module-status-'));
		try {
			writeFileSync(
				join(root, 'package.json'),
				JSON.stringify({ name: 'application', private: true }),
			);
			const nested = join(root, 'packages', 'nested');
			mkdirSync(join(root, 'src'), { recursive: true });
			mkdirSync(nested, { recursive: true });
			writeFileSync(
				join(nested, 'package.json'),
				JSON.stringify({ name: '@example/nested', dependencies: { octane: '*' } }),
			);
			// One package declares Strong for `src`, one for the whole package.
			const declared = join(root, 'packages', 'declared');
			mkdirSync(declared, { recursive: true });
			writeFileSync(
				join(declared, 'package.json'),
				JSON.stringify({
					name: '@example/declared',
					dependencies: { octane: '*' },
					octane: { strong: ['src'] },
				}),
			);
			const whole = join(root, 'packages', 'whole');
			mkdirSync(whole, { recursive: true });
			writeFileSync(
				join(whole, 'package.json'),
				JSON.stringify({
					name: '@example/whole',
					dependencies: { octane: '*' },
					octane: { strong: true },
				}),
			);
			const app = createOctaneCompiler({ root, strong: true });
			const perModule = createOctaneCompiler({ root, strong: false });
			const hook =
				"import { useState } from 'octane';\n" +
				'export function useBroken() { const [value, update] = useState(0); update(value); }\n';
			const cases = [
				[app, RENDER_STATE_UPDATE, join(root, 'src/App.tsrx'), true, false, true],
				[app, RENDER_STATE_UPDATE, join(nested, 'App.tsrx'), false, false, false],
				[app, `'use strong';\n${RENDER_STATE_UPDATE}`, join(nested, 'App.tsrx'), true, true, false],
				[app, RENDER_STATE_UPDATE, join(root, 'node_modules/x/App.tsrx'), false, false, false],
				[perModule, RENDER_STATE_UPDATE, join(root, 'src/App.tsrx'), false, false, false],
				[
					perModule,
					`// note\n'use client';\n"use strong";\n${RENDER_STATE_UPDATE}`,
					join(root, 'src/App.tsrx'),
					true,
					true,
					false,
				],
				[
					perModule,
					`${RENDER_STATE_UPDATE}export const label = 'use strong';\n`,
					join(root, 'src/App.tsrx'),
					false,
					false,
					false,
				],
				[perModule, `'use strong';\n${hook}`, join(root, 'src/use-broken.ts'), true, true, false],
				[perModule, RENDER_STATE_UPDATE, join(declared, 'src/App.tsrx'), true, false, false, true],
				[perModule, hook, join(declared, 'src/use-broken.ts'), true, false, false, true],
				[perModule, RENDER_STATE_UPDATE, join(declared, 'compat/App.tsrx'), false, false, false],
				[perModule, RENDER_STATE_UPDATE, join(declared, 'src-extra/App.tsrx'), false, false, false],
				[perModule, RENDER_STATE_UPDATE, join(whole, 'tests/App.tsrx'), true, false, false, true],
				[
					perModule,
					hook.replace('{ const', "{ 'use strong'; const"),
					join(root, 'src/use-broken.ts'),
					false,
					false,
					false,
				],
			] as const;

			for (const [compiler, source, filename, strong, directive, config, declaration] of cases) {
				expect(compiler.strongModuleStatus(source, filename)).toEqual({
					strong,
					directive,
					config,
					package: declaration ?? false,
				});
				let message = '';
				try {
					compiler.transform(source, filename);
				} catch (error) {
					message = String(error);
				}
				expect(/OCTANE_STRONG_RENDER_STATE_UPDATE|useLinkedState/.test(message)).toBe(strong);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('rejects Strong application imports that reach non-Strong packages under strongDependencies.require', () => {
		const root = mkdtempSync(join(tmpdir(), 'octane-strong-require-'));
		try {
			const write = (file: string, text: string) => {
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, text);
			};
			const card = (name: string) => `export function ${name}() @{\n  <div />\n}\n`;
			write(
				join(root, 'package.json'),
				JSON.stringify({ name: 'app', dependencies: { octane: '*' } }),
			);
			const kit = join(root, 'node_modules', '@example', 'kit');
			write(
				join(kit, 'package.json'),
				JSON.stringify({
					name: '@example/kit',
					exports: './src/index.ts',
					peerDependencies: { octane: '*' },
				}),
			);
			write(join(kit, 'src/index.ts'), "export { Card } from './Card.tsrx';\n");
			write(join(kit, 'src/Card.tsrx'), card('Card'));
			// Strong for `src`, whose Card renders a compatibility module of its own.
			const split = join(root, 'node_modules', '@example', 'split');
			write(
				join(split, 'package.json'),
				JSON.stringify({
					name: '@example/split',
					exports: { '.': './src/Card.tsrx', './clean': './src/Clean.tsrx' },
					peerDependencies: { octane: '*' },
					octane: { strong: ['src'] },
				}),
			);
			write(
				join(split, 'src/Card.tsrx'),
				"import { Legacy } from '../compat/Legacy.tsrx';\n" + card('Card'),
			);
			write(join(split, 'src/Clean.tsrx'), card('Clean'));
			write(join(split, 'compat/Legacy.tsrx'), card('Legacy'));
			const plain = join(root, 'node_modules', 'plain');
			write(join(plain, 'package.json'), JSON.stringify({ name: 'plain', main: 'index.js' }));
			write(join(plain, 'index.js'), 'export const size = 1;\n');

			const app = (allow: string[] = []) =>
				createOctaneCompiler({ root, strong: true, strongDependencies: { require: true, allow } });
			const failure = (compiler: ReturnType<typeof app>, source: string) => {
				try {
					compiler.transform(source, join(root, 'src/App.tsrx'));
					return null;
				} catch (error) {
					return error as Error & { code?: string; loc?: { line: number; column: number } };
				}
			};
			const body = card('App');

			const kitError = failure(
				app(),
				`import { size } from 'plain';\nimport { Card } from '@example/kit';\n${body}`,
			);
			expect(kitError?.code).toBe('OCTANE_STRONG_DEPENDENCY');
			expect(kitError?.message).toContain('@example/kit (src/Card.tsrx)');
			expect(kitError?.message).toContain('compiler.strongDependencies.allow');
			expect(kitError?.loc).toMatchObject({ line: 2, column: 21 });
			expect(failure(app(['@example/kit']), `import { Card } from '@example/kit';\n${body}`)).toBe(
				null,
			);
			expect(failure(app(), `import type { Card } from '@example/kit';\n${body}`)).toBe(null);
			// A declared package is checked past its own Strong layer.
			expect(failure(app(), `import { Card } from '@example/split';\n${body}`)?.message).toContain(
				'@example/split (compat/Legacy.tsrx)',
			);
			expect(failure(app(), `import { Clean } from '@example/split/clean';\n${body}`)).toBe(null);
			expect(
				failure(app(), `import { createRoot } from 'octane/react';\n${body}`)?.message,
			).toContain('octane/react (ReactCompat) boundary');
			expect(
				failure(app(['octane/react']), `import { createRoot } from 'octane/react';\n${body}`),
			).toBe(null);
			// Without `require`, the same import compiles.
			expect(() =>
				createOctaneCompiler({ root, strong: true }).transform(
					`import { Card } from '@example/kit';\n${body}`,
					join(root, 'src/App.tsrx'),
				),
			).not.toThrow();
			// The walk's modules are watched, so an edit there re-runs the check.
			const passed = app(['@example/kit']).transform(
				`import { Card } from '@example/kit';\n${body}`,
				join(root, 'src/App.tsrx'),
			);
			expect(passed?.dependencies).toContain(realpathSync(join(kit, 'src/Card.tsrx')));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('checks Strong calls through modules that only re-export or alias a built-in hook', () => {
		const root = mkdtempSync(join(tmpdir(), 'octane-strong-builtin-aliases-'));
		try {
			const write = (file: string, text: string) => {
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, text);
			};
			write(
				join(root, 'package.json'),
				JSON.stringify({ name: 'app', dependencies: { octane: '*' } }),
			);
			const utils = join(root, 'node_modules', '@example', 'utils');
			write(
				join(utils, 'package.json'),
				JSON.stringify({
					name: '@example/utils',
					exports: {
						'.': './src/index.ts',
						'./iso': './src/iso.ts',
						'./ambiguous': './src/ambiguous.ts',
						'./mixed': './src/mixed.ts',
					},
					peerDependencies: { octane: '*' },
				}),
			);
			// The SSR guard: the server takes a function that does nothing.
			const iso = join(utils, 'src/iso.ts');
			write(
				iso,
				"import * as React from 'octane';\nconst noop = () => {};\n" +
					"export const useIsoLayoutEffect = typeof document !== 'undefined' ? React.useLayoutEffect : noop;\n" +
					"export const useTrackedEffect = typeof document !== 'undefined' ? React.useEffect : (fn: () => void) => { fn(); };\n",
			);
			write(
				join(utils, 'src/renamed.ts'),
				"export { useLayoutEffect as useRenamedLayoutEffect } from 'octane';\n",
			);
			write(
				join(utils, 'src/custom.ts'),
				"import { useEffect } from 'octane';\n" +
					'export function useCustomEffect(fn: () => void, deps: unknown[]) { useEffect(fn, deps); }\n',
			);
			write(
				join(utils, 'src/index.ts'),
				"export * from './renamed';\nexport { useIsoLayoutEffect } from './iso';\nexport { useCustomEffect } from './custom';\n",
			);
			// Stars the walk cannot read do not hide a proven alias, but two that
			// both provide a name leave it ambiguous.
			write(
				join(utils, 'src/mixed.ts'),
				"export * from 'octane';\nexport * from 'not-installed';\nexport * from './iso';\n",
			);
			write(
				join(utils, 'src/ambiguous.ts'),
				"export * from './renamed';\nexport * from './shadow';\n",
			);
			write(
				join(utils, 'src/shadow.ts'),
				"import { useEffect } from 'octane';\n" +
					'export function useRenamedLayoutEffect(fn: () => void) { useEffect(fn); }\n',
			);
			write(
				join(root, 'src/hooks.ts'),
				"import { useEffect } from 'octane';\nexport const useLocalEffect = useEffect;\n",
			);

			const compiler = createOctaneCompiler({ root, strong: true });
			const app = join(root, 'src/App.tsrx');
			const component = (request: string, name: string) =>
				`import { ${name} } from '${request}';\n` +
				"import { useState } from 'octane';\n" +
				'export function App(props: { a: number; b: number }) @{\n' +
				'  const [x, setX] = useState(0);\n' +
				`  ${name}(() => { setX(props.a); }, [props.b]);\n` +
				'  <div>{x as unknown as string}</div>\n' +
				'}\n';
			const failure = (source: string, file = app) => {
				try {
					compiler.transform(source, file);
					return null;
				} catch (error) {
					return (error as Error & { code?: string }).code;
				}
			};
			const EFFECT_STATE_UPDATE = 'OCTANE_STRONG_EFFECT_STATE_UPDATE';
			expect(failure(component('octane', 'useLayoutEffect'))).toBe(EFFECT_STATE_UPDATE);
			// A package subpath, a package index through `export *` and a named
			// re-export, and a const alias in the application itself.
			expect(failure(component('@example/utils/iso', 'useIsoLayoutEffect'))).toBe(
				EFFECT_STATE_UPDATE,
			);
			expect(failure(component('@example/utils', 'useIsoLayoutEffect'))).toBe(EFFECT_STATE_UPDATE);
			expect(failure(component('@example/utils', 'useRenamedLayoutEffect'))).toBe(
				EFFECT_STATE_UPDATE,
			);
			expect(failure(component('./hooks', 'useLocalEffect'))).toBe(EFFECT_STATE_UPDATE);
			expect(failure(component('@example/utils/mixed', 'useIsoLayoutEffect'))).toBe(
				EFFECT_STATE_UPDATE,
			);
			// A plain Strong hook module is checked the same way.
			expect(
				failure(
					"import { useIsoLayoutEffect } from '@example/utils/iso';\n" +
						"import { useState } from 'octane';\n" +
						'export function usePanel(a: number, b: number) {\n' +
						'  const [x, setX] = useState(0);\n' +
						'  useIsoLayoutEffect(() => { setX(a); }, [b]);\n' +
						'  return x;\n' +
						'}\n',
					join(root, 'src/usePanel.ts'),
				),
			).toBe(EFFECT_STATE_UPDATE);
			// A hook with a body of its own stays trusted, and so does a branch
			// that does something.
			expect(failure(component('@example/utils', 'useCustomEffect'))).toBe(null);
			expect(failure(component('@example/utils/iso', 'useTrackedEffect'))).toBe(null);
			expect(failure(component('@example/utils/ambiguous', 'useRenamedLayoutEffect'))).toBe(null);
			// Outside Strong mode nothing is checked.
			expect(() =>
				createOctaneCompiler({ root }).transform(
					component('@example/utils/iso', 'useIsoLayoutEffect'),
					app,
				),
			).not.toThrow();

			// The walk's modules are watched, so an edit there re-runs the check. A
			// failed transform registers none, so the walk reads each module's
			// current text rather than waiting for `invalidate`.
			const valid = component('@example/utils/iso', 'useIsoLayoutEffect').replace(
				'setX(props.a); }, [props.b]',
				'console.log(props.a); }',
			);
			expect(compiler.transform(valid, app)?.dependencies).toContain(realpathSync(iso));
			write(
				iso,
				"import * as React from 'octane';\n" +
					'export function useIsoLayoutEffect(fn: () => void) { React.useLayoutEffect(fn); }\n',
			);
			expect(failure(component('@example/utils/iso', 'useIsoLayoutEffect'))).toBe(null);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	describe('strongImports', () => {
		const IMPURE = 'OCTANE_STRONG_RENDER_IMPURE_CALL';
		const AMBIENT = 'OCTANE_STRONG_RENDER_AMBIENT_READ';
		const project = (
			files: Record<string, string>,
			run: (root: string, write: (file: string, text: string) => void) => void | Promise<void>,
		) => {
			const root = realpathSync(mkdtempSync(join(tmpdir(), 'octane-strong-imports-')));
			onTestFinished(() => rmSync(root, { recursive: true, force: true }));
			const write = (file: string, text: string) => {
				mkdirSync(dirname(join(root, file)), { recursive: true });
				writeFileSync(join(root, file), text);
			};
			write('package.json', JSON.stringify({ name: 'app', dependencies: { octane: '*' } }));
			for (const [file, text] of Object.entries(files)) write(file, text);
			return run(root, write);
		};
		const failure = (
			root: string,
			source: string,
			options: object = { strongImports: true },
			compiler = createOctaneCompiler({ root, strong: true, ...options }),
		) => {
			try {
				compiler.transform(source, join(root, 'src/App.tsrx'));
				return null;
			} catch (error) {
				const failed = error as Error & { code?: string; loc?: { line: number } };
				// Without a code the compiler itself broke, which is no verdict.
				if (failed.code === undefined) throw error;
				return failed;
			}
		};
		const view = (setup: string, output = 'String(value)') =>
			`export function App(props: { at: number; item: { name: string } }) @{\n  ${setup}\n  <div>{${output} as string}</div>\n}\n`;

		it.each([
			['a clock', 'export function read() { return Date.now(); }', 'read()', IMPURE],
			['new Date()', 'export const read = () => new Date();', 'read()', IMPURE],
			['randomness', 'export const read = () => Math.random();', 'read()', IMPURE],
			['a browser global', 'export const read = () => window.innerWidth;', 'read()', AMBIENT],
			[
				'a local helper chain',
				'const now = () => Date.now();\nexport function read() { return now(); }',
				'read()',
				IMPURE,
			],
			[
				'an omitted argument whose default is impure',
				'export const read = (at: number, now = Date.now()) => now - at;',
				'read(props.at)',
				IMPURE,
			],
			[
				'a supplied argument whose default is impure',
				'export const read = (at: number, now = Date.now()) => now - at;',
				'read(props.at, 5)',
				null,
			],
			[
				'a literal that skips the impure branch',
				'export const read = (live: boolean) => live ? Date.now() : 0;',
				'read(false)',
				null,
			],
			[
				'a literal that takes the impure branch',
				'export const read = (live: boolean) => live ? Date.now() : 0;',
				'read(true)',
				IMPURE,
			],
			[
				'spread arguments that may take the impure branch',
				'export const read = (live?: unknown) => live ? Date.now() : 0;',
				'read(...[props.at].slice())',
				IMPURE,
			],
			['a pure helper', 'export const read = (at: number) => at + 1;', 'read(props.at)', null],
			[
				'work the helper only defers',
				'export const read = () => () => Date.now();',
				'typeof read()',
				null,
			],
		])('reports %s as it does in one file', (_name, helper, call, code) => {
			project({ 'src/read.ts': `${helper}\n` }, (root) => {
				const body = view(`const value = ${call};`);
				const same = failure(root, `${helper.replaceAll('export ', '')}\n${body}`);
				const imported = failure(root, `import { read } from './read';\n${body}`);
				expect(same?.code ?? null).toBe(code);
				expect(imported?.code ?? null).toBe(code);
				// Off by default, an import stays trusted.
				expect(failure(root, `import { read } from './read';\n${body}`, {})).toBe(null);
			});
		});

		it('points at the call and names the source of the finding', () => {
			project(
				{
					'src/lib/clock.ts': '// The clock.\nexport const now = () =>\n  Date.now();\n',
					'src/lib/index.ts':
						"export * from './format';\nexport { now as default } from './clock';\n",
					'src/lib/format.ts':
						"import { now } from './clock';\nexport function ago(at: number) { return now() - at; }\n",
				},
				(root) => {
					const error = failure(
						root,
						`import { ago } from './lib';\n${view('const value = ago(props.at);')}`,
					);
					expect(error?.code).toBe(IMPURE);
					expect(error?.loc?.line).toBe(3);
					expect(error?.message).toContain(
						'`ago()` from "./lib" reaches `Date.now` at src/lib/clock.ts:3.',
					);
					for (const [imports, call] of [
						["import now from './lib';", 'now()'],
						["import * as lib from './lib';", 'lib.ago(props.at)'],
						["import { ago as since } from './lib';", 'since(props.at)'],
					]) {
						expect(failure(root, `${imports}\n${view(`const value = ${call};`)}`)?.code).toBe(
							IMPURE,
						);
					}
				},
			);
		});

		it.each([
			['a function', 'export default function read() { return Date.now(); }', IMPURE],
			['an unnamed function', 'export default function () { return Date.now(); }', IMPURE],
			['an arrow', 'export default () => window.innerWidth;', AMBIENT],
			['a local', 'const read = () => Math.random();\nexport default read;', IMPURE],
			['an import', "import { now } from './clock';\nexport default now;", IMPURE],
			[
				'a namespace member',
				"import * as clock from './clock';\nexport default clock.now;",
				IMPURE,
			],
			['a pure function', 'export default function read() { return 1; }', null],
			['nothing: `export *` leaves it out', "export * from './clock';", null],
		])('follows a default export of %s', (_name, helper, code) => {
			project(
				{
					'src/clock.ts': 'export const now = () => Date.now();\nexport default now;\n',
					'src/read.ts': `${helper}\n`,
					'src/index.ts': "export { default as read } from './read';\n",
				},
				(root) => {
					const body = view('const value = read();');
					for (const imports of ["import read from './read';", "import { read } from './index';"])
						expect(failure(root, `${imports}\n${body}`)?.code ?? null).toBe(code);
				},
			);
		});

		it('checks a built-in hook that a module re-exports from a default export', () => {
			project(
				{
					'src/state.ts': "import { useState } from 'octane';\nexport default useState;\n",
					'src/index.ts': "export { default as useValue } from './state';\n",
				},
				(root) => {
					const body = (hook: string) => view(`const [value] = ${hook}(props.at);`);
					const direct = failure(root, `import { useState } from 'octane';\n${body('useState')}`);
					const renamed = failure(root, `import { useValue } from './index';\n${body('useValue')}`);
					expect(direct?.code).toBe('OCTANE_STRONG_READ_ONLY_STATE');
					expect(renamed?.code).toBe(direct?.code);
				},
			);
		});

		it('checks imported calls only where the call runs during render', () => {
			project(
				{
					'src/clock.ts': 'export const now = () => Date.now();\n',
					'src/hook.ts':
						"import { useState } from 'octane';\nimport { now } from './clock';\n" +
						'export function useStart() { const [at] = useState(() => now()); return at; }\n' +
						'export function useNow() { return now(); }\n',
				},
				(root) => {
					const imports =
						"import { useEffect, useInitialValue, useState } from 'octane';\nimport { now } from './clock';\nimport { useNow, useStart } from './hook';\n";
					const code = (setup: string) => failure(root, imports + view(setup))?.code ?? null;
					expect(code('const value = useInitialValue(() => now());')).toBe(null);
					expect(code('const value = 1; useEffect(() => { console.log(now()); });')).toBe(null);
					expect(code('const value = 1; const log = () => now(); console.log(log);')).toBe(null);
					expect(code('const value = useStart();')).toBe(null);
					expect(code('const value = useNow();')).toBe(IMPURE);
					expect(code('const value = ((now: () => number) => now())(() => 1);')).toBe(null);
					const updater = failure(
						root,
						imports +
							'export function App() @{\n  const [value, set] = useState(0);\n' +
							'  <button onClick={() => set((n) => n + now())}>{String(value) as string}</button>\n}\n',
					);
					expect(updater?.code).toBe('OCTANE_STRONG_IMPURE_UPDATER');
					expect(updater?.message).toContain('src/clock.ts:1');
				},
			);
		});

		it.each([
			['a useMemo factory', 'const value = useMemo(read);', IMPURE],
			['an array callback', 'const value = props.list.map(read).length;', IMPURE],
			['a namespace member', 'const value = props.list.map(source.read).length;', IMPURE],
			[
				'a linked state source',
				'const [value, set] = useLinkedState(props.at, read); set;',
				IMPURE,
			],
			[
				'a linked state comparator',
				'const [value, set] = useLinkedState(props.at, (at) => at, { valueEqual: read }); set;',
				IMPURE,
			],
			[
				'an updater',
				'const [value, set] = useState(0); const next = () => set(read); next;',
				'OCTANE_STRONG_IMPURE_UPDATER',
			],
			[
				'a reducer',
				'const [value, send] = useReducer(read, 0); send;',
				'OCTANE_STRONG_IMPURE_UPDATER',
			],
			['a promise executor', 'const value = new Promise(read);', IMPURE],
			[
				'one of two choices',
				'const value = props.list.map(props.at > 1 ? read : () => 1).length;',
				IMPURE,
			],
			[
				'a fallback',
				'const value = props.list.map((props.at > 1 && read) || (() => 1)).length;',
				IMPURE,
			],
			[
				'a choice never taken',
				'const value = props.list.map(false ? read : () => 1).length;',
				null,
			],
			['a template tag', 'const value = read`x`;', IMPURE],
			['a lazy initializer', 'const [value, set] = useState(read); set;', null],
			['an event callback', 'const value = 1; const log = () => props.list.map(read); log;', null],
			['an effect', 'const value = 1; useEffect(read);', null],
		])('reports an imported function passed as %s as it does in one file', (_name, setup, code) => {
			const hooks =
				"import { useEffect, useLinkedState, useMemo, useReducer, useState } from 'octane';\n";
			const read = 'export const read = (...args: any[]): any => Date.now();\n';
			project({ 'src/read.ts': read }, (root) => {
				const body = view(setup).replace('at: number', 'at: number; list: number[]');
				const same = failure(
					root,
					`${hooks}${read}${body}`.replace('source.read', 'read').replace('export const', 'const'),
				);
				const imported = failure(
					root,
					`${hooks}import * as source from './read';\nimport { read } from './read';\n${body}`,
				);
				expect(same?.code ?? null).toBe(code);
				expect(imported?.code ?? null).toBe(code);
				if (code !== null) expect(imported?.message).toContain('at src/read.ts:1');
			});
		});

		const RENDER_UPDATE = 'OCTANE_STRONG_RENDER_STATE_UPDATE';
		const EFFECT_UPDATE = 'OCTANE_STRONG_EFFECT_STATE_UPDATE';
		const TOGGLE = `import { useCallback, useEffectEvent, useRef, useState, useTransition, flushSync } from 'octane';
let count = 0;
export function useOpen() { const [on, setOn] = useState(false); String(on); return () => setOn(true); }
export function useToggle(start = false) {
  const [on, setOn, getOn] = useState(start);
  const [, begin] = useTransition();
  const toggle = () => setOn(!on);
  const open = useCallback(() => { setOn(true); }, []);
  const event = useEffectEvent(() => setOn(true));
  const read = () => Date.now();
  const later = () => { setTimeout(() => setOn(true), 10); };
  const measure = () => setOn(document.body.getBoundingClientRect().height > 1);
  const box = useRef(0);
  const maybe = (update: boolean) => { if (update) setOn(true); };
  const add = (list: number[]) => { list.push(1); };
  const commit = () => { flushSync(() => {}); };
  const give = (fn: any) => fn(1);
  const flipPair = (pair: any) => pair[1](() => Math.random());
  const pushPair = (pair: any) => pair[1]((list: number[]) => { list.push(1); return list; });
  const mark = (seen: any) => { seen.add(1); };
  const markPair = (pair: any) => { pair[0].add(1); };
  const tag = (item: any) => { item.tags.push('x'); };
  const givePair = (pair: any) => pair[1](1);
  const look = (target: { current: unknown }) => target.current;
  const name = (item: { name: string }) => { item.name = 'x'; };
  const peek = () => box.current;
  const poke = () => { box.current = 1; };
  const tick = () => { count = 1; };
  return { on, setOn, getOn, begin, toggle, open, event, read, later, measure, maybe, add, commit, flipPair, pushPair, mark, markPair, tag, give, givePair, look, name, peek, poke, tick };
}
export function usePair() { return useState(0); }
export function useItems() { return useState<number[]>([]); }
export function useChoice(first: boolean) {
  const [value, set] = useState(0);
  if (first) return { value, set, extra: set };
  return { value, set };
}
`;
		it.each([
			['a setter called in render', 'const { setOn } = useToggle(); setOn(true);', RENDER_UPDATE],
			['a member setter', 'const state = useToggle(); state.setOn(true);', RENDER_UPDATE],
			[
				'an updating callback in render',
				'const { toggle } = useToggle(); toggle();',
				RENDER_UPDATE,
			],
			['a useCallback callback', 'const { open } = useToggle(); open();', RENDER_UPDATE],
			['a state tuple', 'const [n, set] = usePair(); set(n + 1);', RENDER_UPDATE],
			['a setter every return has', 'const { set } = useChoice(true); set(1);', RENDER_UPDATE],
			['a setter one return lacks', 'const { extra } = useChoice(props.at > 1); extra?.(1);', null],
			[
				'a mutated state value',
				'const [items] = useItems(); items.push(1);',
				'OCTANE_STRONG_RENDER_SNAPSHOT_MUTATION',
			],
			[
				'a setter in an effect',
				'const { setOn } = useToggle(); useEffect(() => setOn(true));',
				EFFECT_UPDATE,
			],
			[
				'a callback in an effect',
				'const { toggle } = useToggle(); useEffect(() => { toggle(); });',
				EFFECT_UPDATE,
			],
			['a callback as the effect', 'const { open } = useToggle(); useEffect(open);', EFFECT_UPDATE],
			[
				'an Effect Event in an effect',
				'const { event } = useToggle(); useEffect(() => { event(); });',
				EFFECT_UPDATE,
			],
			[
				'a transition start in an effect',
				'const { begin, open } = useToggle(); useEffect(() => { begin(open); });',
				EFFECT_UPDATE,
			],
			[
				'a measuring callback in an effect',
				'const { measure } = useToggle(); useEffect(() => { measure(); });',
				EFFECT_UPDATE,
			],
			[
				'a constant argument that updates',
				'const { maybe } = useToggle(); maybe(true);',
				RENDER_UPDATE,
			],
			['a constant argument that does not', 'const { maybe } = useToggle(); maybe(false);', null],
			[
				'a state value it mutates',
				'const { add } = useToggle(); const [items] = useItems(); add(items);',
				'OCTANE_STRONG_RENDER_SNAPSHOT_MUTATION',
			],
			[
				'a state value it mutates in an event',
				'const { add } = useToggle(); const [items] = useItems(); const click = () => add(items); click;',
				'OCTANE_STRONG_SNAPSHOT_MUTATION',
			],
			['a function called at once', 'useOpen()();', RENDER_UPDATE],
			['a function passed at once', 'useEffect(useOpen());', EFFECT_UPDATE],
			[
				'flushSync in an effect',
				'const { commit } = useToggle(); useEffect(() => { commit(); });',
				'OCTANE_STRONG_FLUSH_SYNC',
			],
			[
				'flushSync in cleanup',
				'const { commit } = useToggle(); useEffect(() => () => commit());',
				'OCTANE_STRONG_FLUSH_SYNC',
			],
			[
				'flushSync as cleanup',
				'const { commit } = useToggle(); useEffect(() => commit);',
				'OCTANE_STRONG_FLUSH_SYNC',
			],
			[
				'flushSync as conditional cleanup',
				'const { commit } = useToggle(); useEffect(() => (props.at > 1 ? commit : undefined));',
				'OCTANE_STRONG_FLUSH_SYNC',
			],
			[
				'flushSync as cleanup behind a condition',
				'const { commit } = useToggle(); useEffect(() => { return props.at > 1 && commit; });',
				'OCTANE_STRONG_FLUSH_SYNC',
			],
			[
				'a setter it calls',
				'const { give } = useToggle(); const [n, set] = usePair(); n; give(set);',
				RENDER_UPDATE,
			],
			[
				'a setter it calls in an effect',
				'const { give } = useToggle(); const [n, set] = usePair(); n; useEffect(() => { give(set); });',
				EFFECT_UPDATE,
			],
			[
				'a setter it calls in an event',
				'const { give } = useToggle(); const [n, set] = usePair(); n; const click = () => give(set); click;',
				null,
			],
			[
				'a state tuple it updates',
				'const { givePair } = useToggle(); const pair = usePair(); givePair(pair);',
				RENDER_UPDATE,
			],
			[
				'an impure updater it gives a state tuple',
				'const { flipPair } = useToggle(); const pair = useState(0); String(pair[0]); const click = () => flipPair(pair); click;',
				'OCTANE_STRONG_IMPURE_UPDATER',
			],
			[
				'an updater it gives a state tuple that mutates',
				'const { pushPair } = useToggle(); const pair = useState([] as number[]); String(pair[0]); const click = () => pushPair(pair); click;',
				'OCTANE_STRONG_SNAPSHOT_MUTATION',
			],
			[
				'a Set in state it mutates',
				'const { mark } = useToggle(); const pair = useState(new Set()); String(pair[0]); const click = () => mark(pair[0]); click;',
				'OCTANE_STRONG_SNAPSHOT_MUTATION',
			],
			[
				'a Set in a state tuple it mutates',
				'const { markPair } = useToggle(); const pair = useState(new Set()); String(pair[0]); const click = () => markPair(pair); click;',
				'OCTANE_STRONG_SNAPSHOT_MUTATION',
			],
			[
				'an array inside state it mutates',
				'const { tag } = useToggle(); const pair = useState({ tags: [] as string[] }); String(pair[0]); const click = () => tag(pair[0]); click;',
				'OCTANE_STRONG_SNAPSHOT_MUTATION',
			],
			[
				'a ref it reads',
				'const { look } = useToggle(); const own = useRef(0); look(own);',
				'OCTANE_STRONG_RENDER_REF_READ',
			],
			[
				'a prop it mutates',
				'const { name } = useToggle(); name(props.item);',
				'OCTANE_STRONG_RENDER_PROP_MUTATION',
			],
			[
				'flushSync in an event',
				'const { commit } = useToggle(); const click = () => commit(); click;',
				null,
			],
			[
				'a ref read in render',
				'const { peek } = useToggle(); peek();',
				'OCTANE_STRONG_RENDER_REF_READ',
			],
			[
				'a ref write in render',
				'const { poke } = useToggle(); poke();',
				'OCTANE_STRONG_RENDER_REF_WRITE',
			],
			[
				'a ref write in an effect',
				'const { poke } = useToggle(); useEffect(() => { poke(); });',
				null,
			],
			[
				'a module write in render',
				'const { tick } = useToggle(); tick();',
				'OCTANE_STRONG_RENDER_MODULE_STATE_WRITE',
			],
			[
				'scheduling in render',
				'const { later } = useToggle(); later();',
				'OCTANE_STRONG_RENDER_SIDE_EFFECT',
			],
			[
				'an update inside derived$',
				'const { open } = useToggle(); const twice$ = derived$(() => { open(); return 1; }); twice$;',
				'OCTANE_STRONG_DERIVED_WRITE',
			],
			[
				'a clock inside derived$',
				'const { read } = useToggle(); const twice$ = derived$(() => read()); twice$;',
				null,
			],
			[
				'an Effect Event in render',
				'const { event } = useToggle(); event();',
				'OCTANE_STRONG_RENDER_EFFECT_EVENT_CALL',
			],
			[
				'a getter in render',
				'const { getOn } = useToggle(); getOn();',
				'OCTANE_STRONG_RENDER_STATE_GETTER_CALL',
			],
			['a clock callback in render', 'const { read } = useToggle(); read();', IMPURE],
			[
				'a clock callback in useState',
				'const { read } = useToggle(); const [at, setAt] = useState(() => read()); const s = [at, setAt]; s;',
				null,
			],
			[
				'an impure updater',
				'const { setOn } = useToggle(); const flip = () => setOn(() => Math.random() > 1); flip;',
				'OCTANE_STRONG_IMPURE_UPDATER',
			],
			[
				'an updating callback in an updater',
				'const { open } = useToggle(); const [n, set] = usePair(); const next = () => set((v) => { open(); return v; }); next; n;',
				'OCTANE_STRONG_IMPURE_UPDATER',
			],
			[
				'a setter in an event',
				'const { setOn } = useToggle(); const click = () => setOn(true); click;',
				null,
			],
			[
				'a callback in an event',
				'const { toggle } = useToggle(); const click = () => toggle(); click;',
				null,
			],
			[
				'a deferred update in render',
				'const { later } = useToggle(); const run = () => later(); run;',
				null,
			],
			[
				'a subscription in an effect',
				"const { open } = useToggle(); useEffect(() => { window.addEventListener('x', open); return () => window.removeEventListener('x', open); });",
				null,
			],
			[
				'a callback returned as cleanup',
				'const { later } = useToggle(); useEffect(() => later);',
				null,
			],
			['a hook that forwards the result', 'const { flip } = useForward(); flip();', RENDER_UPDATE],
		])('checks %s from a custom hook as it does in one file', (_name, setup, code) => {
			const forward =
				'function useForward() { const { toggle } = useToggle(); return { flip: toggle }; }\n';
			const body = `${forward}${view(`${setup} const value = 1;`)}`;
			project({ 'src/hooks.ts': TOGGLE }, (root) => {
				const same = failure(
					root,
					`import { derived$ } from 'octane/signals';\n${TOGGLE.replaceAll('export ', '').replace('useCallback,', 'useCallback, useEffect,')}${body}`,
				);
				const imported = failure(
					root,
					`import { useEffect, useRef, useState } from 'octane';\nimport { derived$ } from 'octane/signals';\nimport { useChoice, useItems, useOpen, usePair, useToggle } from './hooks';\n${body}`,
				);
				expect(same?.code ?? null).toBe(code);
				expect(imported?.code ?? null).toBe(code);
			});
		});

		const UPDATER = 'OCTANE_STRONG_IMPURE_UPDATER';
		it.each<[string, string, string | null, (string | null)?]>([
			['an updater', 'useEffect(() => { set(() => window.innerWidth); });', UPDATER],
			[
				'an updater in a layout effect',
				'useLayoutEffect(() => { set(() => window.innerWidth); });',
				UPDATER,
			],
			[
				'an updater in a timer',
				'useEffect(() => { const id = setInterval(() => set(() => Date.now()), 9); return () => clearInterval(id); });',
				UPDATER,
			],
			[
				'an updater in a callback it subscribes',
				"const go = () => set(() => Date.now()); useEffect(() => { window.addEventListener('x', go); return () => window.removeEventListener('x', go); });",
				UPDATER,
			],
			['an updater in a hook it calls', 'useTick(set);', UPDATER],
			[
				'an updater a helper gives a state tuple',
				'const pair = useState(0); String(pair[0]); useEffect(() => { roll(pair); });',
				UPDATER,
			],
			[
				'a pure updater',
				"const go = () => set((n) => n + 1); useEffect(() => { window.addEventListener('x', go); return () => window.removeEventListener('x', go); });",
				null,
			],
			['a clock', 'useEffect(() => { console.log(Date.now()); });', null],
			// The effect's own mistakes are for its module's check to report.
			['a state update', 'useEffect(() => { set(1); });', EFFECT_UPDATE, null],
			[
				'a listener with no cleanup',
				"useEffect(() => { window.addEventListener('x', () => {}); });",
				'OCTANE_STRONG_EFFECT_RESOURCE_LEAK',
				null,
			],
		])('checks %s in the effect of an imported hook', (_name, effect, code, across = code) => {
			const helpers = `import { useEffect } from 'octane';
export const roll = (pair: any) => { pair[1](() => Math.random()); };
export function useTick(set: any) { useEffect(() => { set(() => Date.now()); }); }
`;
			const hook = `import { useEffect, useLayoutEffect, useState } from 'octane';
export function useValue() { const [value, set] = useState(0); const own = set; own; ${effect} return value; }
`;
			const body = view('const value = useValue();');
			const local = (source: string) => source.replaceAll('export ', '');
			project(
				{
					'src/helpers.ts': helpers,
					'src/hook.ts': `import { roll, useTick } from './helpers';\n${hook}`,
				},
				(root) => {
					const same = failure(
						root,
						`${local(hook)}${local(helpers).replace(/^import.*\n/, '')}${body}`,
					);
					const imported = failure(root, `import { useValue } from './hook';\n${body}`);
					expect(same?.code ?? null).toBe(code);
					expect(imported?.code ?? null).toBe(across);
					if (across !== null)
						expect(imported?.message).toMatch(
							/`useValue\(\)` from ".\/hook" reaches `.+` at src\//,
						);
				},
			);
		});

		const LEAK = 'OCTANE_STRONG_EFFECT_RESOURCE_LEAK';
		const SNAPSHOT = 'OCTANE_STRONG_RENDER_SNAPSHOT_MUTATION';
		const HELPERS = `import { useCallback, useEffect, useMemo, useRef, flushSync } from 'octane';
type Fn = () => unknown;
export const run = (fn: Fn) => fn();
export const twice = (fn: Fn) => { run(fn); run(fn); };
export const runIf = (on: boolean, fn?: Fn) => { if (on) fn?.(); };
export const pass = (value: number, fn: (value: number) => unknown) => fn(value);
export const hold = (fn: Fn) => ({ fn });
export const same = (fn: Fn) => fn;
export const reset = (pair: any) => pair[1](0);
export const settle = () => () => { flushSync(() => {}); };
export function usePick(on: boolean) { return on ? () => { window.addEventListener('x', noop); } : () => { window.addEventListener('y', noop); }; }
export function useAttach() { return { attach: () => () => { flushSync(() => {}); }, quiet: () => () => {} }; }
export const peekPair = (pair: any) => pair[2]();
export const mark = (seen: any) => { seen.add(1); };
export const roll = (pair: any) => { pair[1](() => Math.random()); };
export function useQuiet(fn: Fn) { useEffect(() => { fn(); return () => {}; }); }
export function useReturned(fn: Fn) { useEffect(() => fn()); }
export function useSubscribe() { return { attach: () => { window.addEventListener('x', noop); }, watch: () => { window.addEventListener('x', noop); return unlisten; } }; }
export const push = (pair: any) => pair[0].push(1);
export const sort = (list: number[]) => list.sort();
export const first = (list: number[]) => list[0];
export const each = (list: number[], fn: (list: number[]) => unknown) => fn(list);
export const since = (at: number) => Date.now() - at;
export const rename = (item: { name: string }) => { item.name = 'x'; };
export function useMount(effect: () => unknown) { useEffect(effect, []); }
export function useSync(fn: Fn) { useEffect(() => { fn(); }); }
export function useKey(fn: Fn) { useEffect(() => { window.addEventListener('keydown', fn); return () => window.removeEventListener('keydown', fn); }); }
export function useValue(fn: Fn) { return useMemo(() => fn()); }
export function useLatest(fn: Fn) { const ref = useRef(fn); useEffect(() => { ref.current = fn; }); return useCallback(() => ref.current()); }
export function useStable(fn: Fn) { return useCallback(() => fn()); }
export function usePair(pair: any) { return pair; }
export function useNamed(pair: any) { const own = usePair(pair); return { own }; }
export const commit = () => { flushSync(() => {}); };
const noop = () => {};
export const listen = () => { window.addEventListener('x', noop); };
export const unlisten = () => { window.removeEventListener('x', noop); };
export const subscribe = (fn: Fn) => { window.addEventListener('x', fn); return () => window.removeEventListener('x', fn); };
export const forget = (fn: Fn) => { window.addEventListener('x', fn); return () => {}; };
export const poll = (fn: Fn) => setInterval(fn, 10);
export const start = () => listen();
export const load = async (fn: Fn) => { await fetch('/x'); fn(); };
`;
		it.each<[string, string, string | null, (string | null)?]>([
			['a state tuple it updates', 'const pair = useState(0); reset(pair);', RENDER_UPDATE],
			[
				'a state tuple it updates in an effect',
				'const pair = useState(0); useEffect(() => { reset(pair); });',
				EFFECT_UPDATE,
			],
			[
				'a state tuple it updates in an event',
				'const pair = useState(0); String(pair[0]); const click = () => reset(pair); click;',
				null,
			],
			['a state tuple it mutates', 'const pair = useState<number[]>([]); push(pair);', SNAPSHOT],
			[
				'a getter in a state tuple it calls',
				'const pair = useState(0); String(pair[0]); peekPair(pair);',
				'OCTANE_STRONG_RENDER_STATE_GETTER_CALL',
			],
			[
				'a getter in a state tuple it calls in an event',
				'const pair = useState(0); String(pair[0]); const click = () => peekPair(pair); click;',
				null,
			],
			[
				'a Set in state it mutates',
				'const [seen] = useState(() => new Set()); const click = () => mark(seen); click;',
				'OCTANE_STRONG_SNAPSHOT_MUTATION',
			],
			[
				'an impure updater it gives a state tuple',
				'const pair = useState(0); String(pair[0]); const click = () => roll(pair); click;',
				'OCTANE_STRONG_IMPURE_UPDATER',
			],
			[
				'a prop it mutates in a lazy initializer',
				'const [made, remake] = useState(() => { rename(props.item); return 1; }); String(made); remake;',
				'OCTANE_STRONG_RENDER_PROP_MUTATION',
			],
			[
				'a clock in a lazy initializer that gets a prop',
				'const [made, remake] = useState(() => since(props.at)); String(made); remake;',
				null,
			],
			['flushSync as the cleanup', 'useEffect(() => commit);', 'OCTANE_STRONG_FLUSH_SYNC'],
			[
				'flushSync as a conditional cleanup',
				'useEffect(() => (props.at > 1 ? commit : undefined));',
				'OCTANE_STRONG_FLUSH_SYNC',
			],
			[
				'flushSync as a cleanup in a const',
				'useEffect(() => { const off = commit; return off; });',
				'OCTANE_STRONG_FLUSH_SYNC',
			],
			[
				'flushSync in the cleanup it returns',
				'useEffect(() => settle());',
				'OCTANE_STRONG_FLUSH_SYNC',
			],
			['flushSync in a cleanup an effect drops', 'useEffect(() => { settle(); });', null],
			[
				'flushSync in a cleanup an effect keeps',
				'useEffect(() => { box.current = settle() as any; });',
				null,
			],
			[
				'a leak in one of two functions a hook returned',
				'const pick = usePick(props.at > 1); useEffect(() => { pick(); });',
				LEAK,
			],
			[
				'a leak in one of two callbacks a hook runs',
				"const one = () => {}; const two = () => { window.addEventListener('x', () => {}); }; useSync(props.at > 1 ? one : two);",
				LEAK,
			],
			[
				'two callbacks without a leak that a hook runs',
				'const one = () => {}; const two = () => {}; useSync(props.at > 1 ? one : two);',
				null,
			],
			[
				'flushSync in the cleanup of a helper as the effect',
				'useEffect(settle);',
				'OCTANE_STRONG_FLUSH_SYNC',
			],
			[
				'flushSync in a cleanup a hook returns',
				'useReturned(() => () => flushSync(() => {}));',
				'OCTANE_STRONG_FLUSH_SYNC',
			],
			['flushSync in a cleanup a hook drops', 'useSync(() => () => flushSync(() => {}));', null],
			[
				'a leak in a callback a hook runs beside another setup call',
				"useEffect(() => { useSync(() => { window.addEventListener('x', () => {}); }); listen(); });",
				LEAK,
			],
			[
				'flushSync in a cleanup behind two consts',
				'const first = commit; useEffect(() => { const off = first; return off; });',
				'OCTANE_STRONG_FLUSH_SYNC',
			],
			[
				'flushSync in a conditional cleanup in a const',
				'useEffect(() => { const off = props.at > 1 ? commit : undefined; return off; });',
				'OCTANE_STRONG_FLUSH_SYNC',
			],
			[
				'flushSync in a cleanup whose name an inner block reuses',
				'useEffect(() => { const off = props.at > 1 ? commit : undefined; { const commit = () => {}; commit(); return off; } });',
				'OCTANE_STRONG_FLUSH_SYNC',
			],
			[
				'a cleanup whose name an outer block reuses',
				'useEffect(() => { const commit = () => {}; const off = props.at > 1 ? commit : undefined; return off; });',
				null,
			],
			['a clock behind a const', 'const read = since; String(read(1));', IMPURE],
			[
				'flushSync in a helper cleanup a hook returns',
				'useReturned(() => settle());',
				'OCTANE_STRONG_FLUSH_SYNC',
			],
			[
				'flushSync in the cleanup of a ref a hook returned',
				'const { attach } = useAttach(); const view = <p ref={attach} />; view;',
				'OCTANE_STRONG_FLUSH_SYNC',
			],
			[
				'a cleanup of a ref a hook returned',
				'const { quiet } = useAttach(); const view = <p ref={quiet} />; view;',
				null,
			],
			['a plain function as the cleanup', 'useEffect(() => unlisten);', null],
			[
				'a cleanup an async effect returns',
				'useEffect(async () => { return subscribe(() => {}); });',
				LEAK,
			],
			[
				'a cleanup an async effect keeps',
				'useEffect(async () => { const off = subscribe(() => {}); box.current = off as any; });',
				null,
				LEAK,
			],
			[
				'a leak in a callback a hook runs in its effect',
				"useSync(() => { window.addEventListener('x', () => {}); });",
				LEAK,
			],
			[
				'a cleanup a hook drops',
				"useSync(() => { const on = () => {}; window.addEventListener('x', on); return () => window.removeEventListener('x', on); });",
				LEAK,
			],
			[
				'a cleanup a hook returns',
				"useReturned(() => { const on = () => {}; window.addEventListener('x', on); return () => window.removeEventListener('x', on); });",
				null,
			],
			[
				'a leak in a callback of a hook with its own cleanup',
				"useQuiet(() => { window.addEventListener('x', () => {}); });",
				null,
				LEAK,
			],
			[
				'a leak in a function a hook returned',
				'const { attach } = useSubscribe(); useEffect(() => { attach(); });',
				LEAK,
			],
			[
				'a cleanup from a function a hook returned',
				'const { watch } = useSubscribe(); useEffect(() => watch());',
				null,
			],
			['a callback it runs in render', 'run(() => setN(1));', RENDER_UPDATE],
			['a setter it runs in render', 'run(setN as any);', RENDER_UPDATE],
			['a callback two helpers run', 'twice(() => setN(1));', RENDER_UPDATE],
			['a clock in a callback', 'run(() => Date.now());', IMPURE],
			['a ref read in a callback', 'run(() => box.current);', 'OCTANE_STRONG_RENDER_REF_READ'],
			['a nested callback', 'run(() => run(() => setN(1)));', null],
			['a callback for a pure result', 'run(() => n + 1);', null],
			['a callback behind a true flag', 'runIf(true, () => setN(1));', RENDER_UPDATE],
			['a callback behind a false flag', 'runIf(false, () => setN(1));', null],
			['a callback it only holds', 'hold(() => setN(1));', null],
			['a callback it returns', 'same(() => setN(1))();', RENDER_UPDATE],
			['a callback an event runs', 'const click = () => run(() => setN(1)); click;', null],
			['a callback given a constant', 'pass(1, (v) => { if (v) setN(v); });', RENDER_UPDATE],
			['a state value it mutates', 'sort(items);', SNAPSHOT],
			['a state value it reads', 'first(items);', null],
			['a copy it mutates', 'sort([...items]);', null],
			[
				'a state value it mutates in an event',
				'const click = () => sort(items); click;',
				'OCTANE_STRONG_SNAPSHOT_MUTATION',
			],
			['a state value it hands back', 'each(items, (list) => list.sort());', SNAPSHOT],
			['a state tuple a hook returns', 'const [v, set] = usePair(useState(0)); v; set;', null],
			[
				'state a hook hands back to update in render',
				'const [v, set] = usePair(useState(0)); v; set(1);',
				RENDER_UPDATE,
			],
			[
				'state a hook hands back to update after an await',
				"const pair = useState(0); const [v] = usePair(pair); const click = async () => { await fetch('/x'); pair[1](v + 1); }; click;",
				'OCTANE_STRONG_STALE_STATE_UPDATE',
			],
			[
				'state a hook hands back through a hook of its own',
				'const { own } = useNamed(useState(0)); const [v, set] = own; useEffect(() => { set(v + 1); });',
				EFFECT_UPDATE,
			],
			['a prop it mutates', 'rename(props.item);', 'OCTANE_STRONG_RENDER_PROP_MUTATION'],
			['a callback a hook uses as its effect', 'useMount(() => { setN(1); });', EFFECT_UPDATE],
			['a callback a hook runs in its effect', 'useSync(() => setN(1));', EFFECT_UPDATE],
			['a setter a hook runs in its effect', 'useSync(setN as any);', EFFECT_UPDATE],
			['a callback a hook subscribes', 'useKey(() => setN(1));', null],
			['a callback a hook memoizes', 'useValue(() => setN(1));', RENDER_UPDATE],
			['a callback a hook keeps in a ref', 'useLatest(() => setN(1));', null],
			['a callback a hook returns', 'const go = useStable(() => setN(1)); go();', RENDER_UPDATE],
			[
				'a returned callback in an event',
				'const go = useStable(() => setN(1)); const click = () => go(); click;',
				null,
			],
			[
				'a leak in a hook callback',
				"useMount(() => { window.addEventListener('x', () => {}); });",
				LEAK,
			],
			[
				'a released resource in a hook callback',
				"useMount(() => { const f = () => {}; window.addEventListener('x', f); return () => window.removeEventListener('x', f); });",
				null,
				'OCTANE_STRONG_EXPLICIT_DEPENDENCIES',
			],
			['a callback in an effect', 'useEffect(() => { run(() => setN(1)); });', EFFECT_UPDATE],
			['a subscribed update in an effect', 'useEffect(() => subscribe(() => setN(1)));', null],
			['flushSync in an effect', 'useEffect(() => { commit(); });', 'OCTANE_STRONG_FLUSH_SYNC'],
			['flushSync in cleanup', 'useEffect(() => () => commit());', 'OCTANE_STRONG_FLUSH_SYNC'],
			['a listener with no cleanup', 'useEffect(() => { listen(); });', LEAK],
			['a listener a second helper adds', 'useEffect(() => { start(); });', LEAK],
			['a listener with no cleanup to return', 'useEffect(() => listen());', LEAK],
			['a helper as the effect', 'useEffect(listen);', LEAK],
			['a helper with cleanup as the effect', 'useEffect(subscribe as any);', null],
			[
				'a listener another helper removes',
				'useEffect(() => { listen(); return () => unlisten(); });',
				null,
			],
			['a returned cleanup', 'useEffect(() => subscribe(() => {}));', null],
			[
				'a stored and returned cleanup',
				'useEffect(() => { const off = subscribe(() => {}); return off; });',
				null,
			],
			[
				'a cleanup called from another',
				'useEffect(() => { const off = subscribe(() => {}); return () => off(); });',
				null,
				LEAK,
			],
			['a dropped cleanup', 'useEffect(() => { subscribe(() => {}); });', LEAK],
			['a cleanup that releases nothing', 'useEffect(() => forget(() => {}));', null, LEAK],
			['a dropped timer', 'useEffect(() => { poll(() => {}); });', LEAK],
			[
				'a cleared timer',
				'useEffect(() => { const id = poll(() => {}); return () => clearInterval(id); });',
				null,
				LEAK,
			],
			['a listener in an event', 'const click = () => listen(); click;', null],
		])(
			'checks %s in an imported function as it does in one file',
			(_name, setup, code, one = code) => {
				const body = `export function App(props: { at: number; item: { name: string } }) @{
  const [n, setN] = useState(0);
  const [items, setItems] = useState<number[]>([]);
  const box = useRef(0);
  n; items; box;
  ${setup}
  <button onClick={() => { setN(2); setItems([]); }}>{'x'}</button>
}
`;
				// Only a module that is not Strong may write this dependency array.
				const strict = setup.includes('useMount')
					? HELPERS
					: HELPERS.replace(/^export function useMount.*\n/m, '');
				const names = [...HELPERS.matchAll(/^export (?:const|function) (\w+)/gm)].map((m) => m[1]);
				const octane = 'useCallback, useEffect, useMemo, useRef, useState, flushSync';
				project({ 'src/helpers.ts': HELPERS }, (root) => {
					const same = failure(
						root,
						`import { ${octane} } from 'octane';\n${strict.slice(strict.indexOf('\n')).replaceAll('export ', '')}${body}`,
					);
					const imported = failure(
						root,
						`import { ${octane} } from 'octane';\nimport { ${names.join(', ')} } from './helpers';\n${body}`,
					);
					expect(same?.code ?? null).toBe(one);
					expect(imported?.code ?? null).toBe(code);
				});
			},
		);

		it('reports a passed function in its own body, through every module that passes it on', () => {
			project(
				{
					'src/run.ts': 'export const run = (fn: () => unknown) => fn();\n',
					'src/batch.ts':
						"import { run } from './run';\nexport const batch = (fn: () => unknown) => run(() => fn());\n",
					'src/loop.ts':
						"import { back } from './back';\nexport const loop = (fn: () => unknown): unknown => back(() => fn());\n",
					'src/back.ts':
						"import { loop } from './loop';\nexport const back = (fn: () => unknown): unknown => { loop(fn); return fn(); };\n",
				},
				(root) => {
					const run = (call: string) =>
						failure(
							root,
							`import { useState } from 'octane';\nimport { batch } from './batch';\nimport { loop } from './loop';\nexport function App() @{\n  const [n, setN] = useState(0);\n  ${call}(() => {\n    setN(1);\n  });\n  <div>{n as string}</div>\n}\n`,
						);
					for (const call of ['batch', 'loop']) {
						const error = run(call);
						expect(error?.code).toBe(RENDER_UPDATE);
						expect(error?.loc?.line).toBe(7);
						expect(error?.message).not.toContain('reaches');
						expect(error?.message).toContain(
							`The function passed to \`${call}()\` from "./${call}" runs during render.`,
						);
					}
				},
			);
		});

		it.each([
			['a callback the import runs now', 'watch((n) => setN(n))', true],
			['a setter passed directly', 'watch(setN)', true],
			['a callback that reaches an import', 'watch(() => stamp(setN))', true],
			['a callback given to a function it hands over', 'hand((run) => run(() => setN(1)))', true],
			['a call in the effect itself', 'watch(() => {}); setN(1)', false],
		])('says which import runs %s in effect setup', (_name, body, named) => {
			project(
				{
					'src/tool.ts':
						'export const watch = (fn: (n: number) => void) => fn(1);\nexport const stamp = (fn: (n: number) => void) => fn(2);\nexport const hand = (fn: (run: (inner: () => void) => void) => void) => fn((inner) => inner());\n',
				},
				(root) => {
					const error = failure(
						root,
						`import { useEffect, useState } from 'octane';\nimport { hand, stamp, watch } from './tool';\nexport function App() @{\n  const [n, setN] = useState(0);\n  useEffect(() => { ${body}; });\n  <div>{n as string}</div>\n}\n`,
					);
					expect(error?.code).toBe('OCTANE_STRONG_EFFECT_STATE_UPDATE');
					const note = 'runs during effect setup.';
					if (named) expect(error?.message).toContain(`from "./tool" ${note}`);
					else expect(error?.message).not.toContain(note);
				},
			);
		});

		it('names the import that handed a function over, not one between', () => {
			project(
				{
					'src/tool.ts':
						'export const hand = (fn: (run: (inner: () => void) => void) => void) => fn((inner) => inner());\n',
					'src/other.ts': 'export const now = (fn: () => void) => fn();\n',
				},
				(root) => {
					const error = failure(
						root,
						`import { useState } from 'octane';\nimport { hand } from './tool';\nimport { now } from './other';\nexport function App() @{\n  const [n, setN] = useState(0);\n  hand((run) => now(() => run(() => setN(1))));\n  <div>{n as string}</div>\n}\n`,
					);
					expect(error?.message).toContain(
						'The function passed to `run()` from "./tool" runs during render.',
					);
				},
			);
		});

		it('names the resource an imported call leaves acquired', () => {
			project({ 'src/helpers.ts': HELPERS }, (root) => {
				const error = failure(
					root,
					`import { useEffect } from 'octane';\nimport { start } from './helpers';\nexport function App() @{\n  useEffect(() => {\n    start();\n  });\n  <div>{'x'}</div>\n}\n`,
				);
				expect(error?.code).toBe(LEAK);
				expect(error?.loc?.line).toBe(5);
				expect(error?.message).toContain('`start()` from "./helpers" reaches `window.addEvent');
			});
		});

		it.each([
			[
				'module state a helper in a lazy initializer writes for itself',
				'let count = 0; export const useTool = (fn: () => number) => { count = 1; return fn(); };',
				'const [value, setValue] = useState(() => useTool(() => 1)); const bump = () => setValue(2); bump;',
			],
			[
				'state the hook mutates for itself',
				'export function useTool(props: object) { const [list] = useState<number[]>([]); list.push(1); return props; }',
				'const value = String(useTool(props));',
			],
			[
				'a resource a callback ref acquires',
				"export function useTool() { return useCallback((node: Element) => { if (node) window.addEventListener('x', () => {}); }); }",
				'const value = 1; const tool = useTool();',
				'<div ref={tool}>{value as string}</div>',
			],
			[
				'an update after an await the helper guards',
				'export async function useTool(live: { on: boolean }, fn: (v: unknown) => void) { const v = await fetch("/x"); if (live.on) fn(v); }',
				'const [value, setValue] = useState<unknown>(0); const live = useRef({ on: true });\n  useEffect(() => { useTool(live.current, (v) => setValue(v)); return () => { live.current.on = false; }; });',
			],
		])(
			'does not report %s',
			(_name, tool, setup, output = '<div>{String(value) as string}</div>') => {
				const octane = "import { useCallback, useEffect, useRef, useState } from 'octane';\n";
				project({ 'src/tool.ts': `${octane}${tool}\n` }, (root) => {
					const source = `${octane}import { useTool } from './tool';\nexport function App(props: object) @{\n  ${setup}\n  ${output}\n}\n`;
					expect(failure(root, source)).toBe(null);
				});
			},
		);

		it('leaves the effects of a returned hook to its own module', () => {
			project(
				{
					'src/create.ts':
						"import { useEffect, useState } from 'octane';\n" +
						'export const createHook = (start: number) => function useValue() {\n' +
						'  const [value, set] = useState(start);\n  useEffect(() => set(1));\n  return value;\n};\n',
				},
				(root) => {
					const source = `import { createHook } from './create';\nconst useValue = createHook(1);\nexport const useNow = () => createHook(2)();\n${view('const value = useValue();')}`;
					expect(failure(root, source)).toBe(null);
				},
			);
		});

		it('keeps what a hook in an import cycle returns', () => {
			project(
				{
					'src/a.ts':
						"import { useB } from './b';\nexport function useA(n: number) { if (n > 1) useB(n); return n; }\n",
					'src/b.ts':
						"import { useState } from 'octane';\nimport { useA } from './a';\nimport { useC } from './c';\n" +
						'export function useB(n: number) { useA(n); return useC(n); }\n',
					'src/c.ts':
						"import { useState } from 'octane';\nimport { useB } from './b';\n" +
						'export function useC(n: number) { const [, set] = useState(0); if (n > 9) useB(n); return set; }\n' +
						'export function useD(n: number) { return useB(n); }\n',
				},
				(root) => {
					const code = (setup: string) =>
						failure(
							root,
							`import { useA } from './a';\nimport { useB } from './b';\nimport { useC, useD } from './c';\n${view(`${setup} const value = 1;`)}`,
						)?.code ?? null;

					expect(code('const set = useB(props.at); set(1);')).toBe(RENDER_UPDATE);
					expect(code('useC(props.at); const set = useB(props.at); set(1);')).toBe(RENDER_UPDATE);
					expect(code('useA(props.at); useD(props.at); const set = useB(props.at); set(1);')).toBe(
						RENDER_UPDATE,
					);
				},
			);
		});

		it('reports what an updater inside a called hook reaches', () => {
			project(
				{
					'src/time.ts':
						"import { useReducer } from 'octane';\nexport function useNow() { const [at] = useReducer(() => Date.now(), 0); return at; }\n",
				},
				(root) => {
					const source = `import { useNow } from './time';\n${view('const value = useNow();')}`;
					expect(failure(root, source)?.code).toBe(UPDATER);
				},
			);
		});

		it('names what a returned callback reaches, through every module that passes it on', () => {
			project(
				{
					'src/lib/toggle.ts': TOGGLE,
					'src/lib/menu.ts':
						"import { useToggle } from './toggle';\n" +
						'export function useMenu() { const { toggle, setOn, open, read } = useToggle(); return { toggle, setOn, open, read }; }\n',
					'src/lib/index.ts': "export { useMenu as default } from './menu';\n",
				},
				(root) => {
					const run = (setup: string) =>
						failure(root, `import useMenu from './lib';\n${view(`${setup} const value = 1;`)}`);
					const error = run('const { toggle } = useMenu(); toggle();');
					expect(error?.code).toBe(RENDER_UPDATE);
					expect(error?.loc?.line).toBe(3);
					expect(error?.message).toContain(
						'`toggle()` from "./lib" reaches `setOn` at src/lib/toggle.ts:7.',
					);
					expect(run('const { setOn } = useMenu(); setOn(true);')?.code).toBe(RENDER_UPDATE);
					const clock = run('const { read } = useMenu(); read();');
					expect(clock?.code).toBe(IMPURE);
					expect(clock?.message).toContain('reaches `Date.now` at src/lib/toggle.ts:10.');
					const ref = failure(
						root,
						`import useMenu from './lib';\nexport function App() @{\n  const { open } = useMenu();\n  <div ref={open}>{'x'}</div>\n}\n`,
					);
					expect(ref?.code).toBe('OCTANE_STRONG_REF_STATE_UPDATE');
				},
			);
		});

		it('trusts what a package hook returns, and forgets what an edited hook no longer returns', () => {
			project(
				{
					'node_modules/kit/package.json': JSON.stringify({ name: 'kit', exports: './index.ts' }),
					'node_modules/kit/index.ts': TOGGLE,
					'src/toggle.ts': TOGGLE,
					'src/menu.ts':
						"import { useToggle } from './toggle';\n" +
						'function useInner() { return useToggle(); }\n' +
						'export function useMenu() { const { toggle } = useInner(); return { toggle }; }\n',
				},
				(root, write) => {
					const compiler = createOctaneCompiler({ root, strong: true, strongImports: true });
					const code = (hook: string, request: string) =>
						failure(
							root,
							`import { ${hook} } from '${request}';\n${view(`const { toggle } = ${hook}(); toggle(); const value = 1;`)}`,
							{},
							compiler,
						)?.code ?? null;
					expect(code('useToggle', 'kit')).toBe(null);
					expect(code('useMenu', './menu')).toBe(RENDER_UPDATE);
					write(
						'src/toggle.ts',
						'export const useToggle = () => ({ toggle: globalThis.toggle });\n',
					);
					expect(code('useMenu', './menu')).not.toBe(RENDER_UPDATE);
					write('src/toggle.ts', TOGGLE);
					expect(code('useMenu', './menu')).toBe(RENDER_UPDATE);
				},
			);
		});

		it('ends at import cycles without hiding what they reach', () => {
			project(
				{
					'src/a.ts':
						"import { b } from './b';\nexport function a(n: number): number { return n > 0 ? b(n) : 0; }\n",
					'src/b.ts':
						"import { a } from './a';\nimport { now } from './clock';\n" +
						'export function b(n: number): number { return a(n - 1) + now(); }\n',
					'src/clock.ts': 'export const now = () => Date.now();\n',
					'src/pure-a.ts':
						"import { pureB } from './pure-b';\nexport const pureA = (n: number): number => n > 0 ? pureB(n) : 0;\n",
					'src/pure-b.ts':
						"import { pureA } from './pure-a';\nexport const pureB = (n: number): number => pureA(n - 1);\n",
				},
				(root) => {
					const code = (name: string, file: string) =>
						failure(
							root,
							`import { ${name} } from './${file}';\n${view(`const value = ${name}(props.at);`)}`,
						)?.code ?? null;
					expect(code('a', 'a')).toBe(IMPURE);
					expect(code('b', 'b')).toBe(IMPURE);
					expect(code('pureA', 'pure-a')).toBe(null);
				},
			);
		});

		it('follows application source and trusts packages and unreadable imports', () => {
			const clock = 'export const now = () => Date.now();\n';
			project(
				{
					'node_modules/kit/package.json': JSON.stringify({
						name: 'kit',
						exports: './index.ts',
						peerDependencies: { octane: '*' },
					}),
					'node_modules/kit/index.ts': clock,
					'node_modules/plain/package.json': JSON.stringify({ name: 'plain', main: 'index.js' }),
					'node_modules/plain/index.js': clock,
					'src/broken.ts': 'export const now = () => {;\n',
					'src/clock.ts': clock,
					'src/kit.ts': "export { now } from 'kit';\n",
				},
				(root) => {
					const code = (request: string) =>
						failure(root, `import { now } from '${request}';\n${view('const value = now();')}`)
							?.code ?? null;
					expect(code('./clock')).toBe(IMPURE);
					expect(code('./kit')).toBe(null);
					expect(code('kit')).toBe(null);
					expect(code('plain')).toBe(null);
					expect(code('not-installed')).toBe(null);
					expect(code('./broken')).toBe(null);
					// A package answers for the calls its own Strong modules make.
					const kit = join(root, 'node_modules/kit/Panel.tsrx');
					const compiler = createOctaneCompiler({ root, strong: true, strongImports: true });
					expect(() =>
						compiler.transform(
							`'use strong';\nimport { now } from './index';\n${view('const value = now();')}`,
							kit,
						),
					).not.toThrow();
				},
			);
		});

		it('re-reads an edited helper, watches it, and leaves compiled output unchanged', () => {
			project({ 'src/clock.ts': 'export const now = (at: number) => at;\n' }, (root, write) => {
				const compiler = createOctaneCompiler({ root, strong: true, strongImports: true });
				const source = `import { now } from './clock';\n${view('const value = now(props.at);')}`;
				const app = join(root, 'src/App.tsrx');
				const result = compiler.transform(source, app);
				expect(result?.dependencies).toContain(join(root, 'src/clock.ts'));
				expect(result?.code).toBe(
					createOctaneCompiler({ root, strong: true }).transform(source, app)?.code,
				);
				write('src/clock.ts', 'export const now = (at: number) => Date.now() - at;\n');
				expect(failure(root, source, {}, compiler)?.code).toBe(IMPURE);
				write('src/clock.ts', 'export const now = (at: number) => at;\n');
				expect(failure(root, source, {}, compiler)).toBe(null);
			});
		});

		it('follows application source when the project root is a link', () => {
			project({ 'app/src/clock.ts': 'export const now = () => Date.now();\n' }, (root, write) => {
				write(
					'app/package.json',
					JSON.stringify({ name: 'linked', dependencies: { octane: '*' } }),
				);
				const link = join(root, 'link');
				symlinkSync(join(root, 'app'), link, 'dir');
				const source = `import { now } from './clock';\n${view('const value = now();')}`;
				expect(failure(link, source)?.code).toBe(IMPURE);
			});
		});

		it('resolves application imports with the bundler, asking again for ones it reaches', async () => {
			const files = {
				'node_modules/kit/package.json': JSON.stringify({ name: 'kit', main: 'index.js' }),
				'node_modules/kit/index.js': 'export const now = () => Date.now();\n',
				'src/clock.ts': 'export const now = () => Date.now();\n',
				'src/format.ts': "import { now } from '@/clock';\nexport const ago = () => now();\n",
				'src/idle.ts': "import { now } from '@/unused';\nexport const idle = () => 1;\n",
			};
			await project(files, async (root) => {
				const app = join(root, 'src/App.tsrx');
				const compiler = createOctaneCompiler({ root, strong: true, strongImports: true });
				const asked: [string, string][] = [];
				const answers = new Map<string, string | null>();
				const compile = async (request: string, name: string) => {
					const source = `import { ${name} } from '${request}';\n${view(`const value = ${name}();`)}`;
					asked.length = 0;
					let compiles = 0;
					let error: (Error & { code?: string }) | null = null;
					try {
						await compiler.resolvingImports(
							source,
							app,
							async (request, importer) => {
								asked.push([request, relative(root, importer)]);
								if (request === 'throws') throw new Error('unresolved');
								if (request === '@/kit') return join(root, 'node_modules/kit/index.js');
								return request.startsWith('@/') ? join(root, 'src', request.slice(2)) : null;
							},
							(resolveImport) => {
								compiles++;
								return compiler.transform(source, app, { resolveImport });
							},
							answers,
						);
					} catch (thrown) {
						error = thrown as Error;
					}
					return { code: error?.code ?? null, message: error?.message, compiles };
				};

				const deep = await compile('@/format', 'ago');
				expect(deep.code).toBe(IMPURE);
				expect(deep.message).toContain('from "@/format" reaches `Date.now` at src/clock.ts:1');
				expect(asked).toEqual([
					['@/format', 'src/App.tsrx'],
					['@/clock', 'src/format.ts'],
				]);
				// The answers are kept, so a repeated import costs neither a question
				// nor a second compile.
				expect(await compile('@/format', 'ago')).toEqual({ ...deep, compiles: 1 });
				expect(asked).toEqual([]);
				// Render never calls what `idle.ts` imports, so nobody resolves it.
				expect(await compile('@/idle', 'idle')).toMatchObject({ code: null, compiles: 1 });
				expect(asked).toEqual([['@/idle', 'src/App.tsrx']]);
				// A package stays trusted however the bundler reaches it, and an import
				// it cannot resolve is its own error to report.
				expect(await compile('@/kit', 'now')).toMatchObject({ code: null, compiles: 1 });
				expect(await compile('throws', 'now')).toMatchObject({ code: null, compiles: 1 });
			});
		});

		it('watches the manifest that makes an aliased module a package', () => {
			const manifest = JSON.stringify({ name: 'kit', dependencies: { octane: '*' } });
			const files = {
				'kit/package.json': manifest,
				'kit/clock.ts': 'export const now = () => Date.now();\n',
			};
			project(files, (root) => {
				const compiler = createOctaneCompiler({ root, strong: true, strongImports: true });
				const app = join(root, 'src/App.tsrx');
				const run = () =>
					compiler.transform(
						`import { now } from '@kit/clock';\n${view('const value = now();')}`,
						app,
						{ resolveImport: () => join(root, 'kit/clock.ts') },
					);
				expect(run()?.dependencies).toContain(join(root, 'kit/package.json'));
				// Without its own package, the module is application source.
				rmSync(join(root, 'kit/package.json'));
				compiler.invalidate(join(root, 'kit/package.json'));
				expect(run).toThrow(IMPURE);
			});
		});

		it('compiles at once, without a resolver, when there are no import checks to make', () => {
			project({}, (root) => {
				const resolve = () => {
					throw new Error('asked');
				};
				const run = (options: object, id: string) =>
					createOctaneCompiler({ root, ...options }).resolvingImports(
						"import { now } from '@/clock';",
						id,
						resolve,
						(resolveImport) => resolveImport ?? 'compiled',
					);
				const app = join(root, 'src/App.tsrx');
				expect(run({ strong: true }, app)).toBe('compiled');
				expect(run({ strongImports: true }, app)).toBe('compiled');
				expect(
					run({ strong: true, strongImports: true }, join(root, 'node_modules/kit/A.tsrx')),
				).toBe('compiled');
			});
		});

		it('validates the option', () => {
			expect(() => createOctaneCompiler({ strongImports: 'yes' as never })).toThrow(
				/`strongImports` must be a boolean/,
			);
		});
	});

	it('validates strongDependencies', () => {
		expect(() => createOctaneCompiler({ strongDependencies: { require: true } })).toThrow(
			/needs `strong: true`/,
		);
		expect(() =>
			createOctaneCompiler({ strong: true, strongDependencies: { allow: 'x' as never } }),
		).toThrow(/array of package names/);
		expect(() =>
			createOctaneCompiler({ strong: true, strongDependencies: { require: 'yes' as never } }),
		).toThrow(/must be a boolean/);
	});

	it('reports the package that owns a module and whether transform compiles it', () => {
		const root = mkdtempSync(join(tmpdir(), 'octane-module-package-'));
		try {
			const manifest = (directory: string, body: object) => {
				mkdirSync(directory, { recursive: true });
				writeFileSync(join(directory, 'package.json'), JSON.stringify(body));
			};
			manifest(root, { name: 'application', dependencies: { octane: '*' } });
			const kit = join(root, 'node_modules', '@example', 'kit');
			manifest(kit, { name: '@example/kit', peerDependencies: { octane: '*' } });
			const plain = join(root, 'node_modules', 'plain');
			manifest(plain, { name: 'plain' });
			const compiler = createOctaneCompiler({ root });
			const card = 'export function Card() { return <div />; }\n';
			const constant = 'export const size = 1;\n';
			const cases = [
				[COMPONENT, join(root, 'src/App.tsrx'), 'application', root, true],
				[card, join(kit, 'src/Card.tsx'), '@example/kit', kit, true],
				[HOOK, join(kit, 'src/use-count.ts'), '@example/kit', kit, true],
				[constant, join(kit, 'src/size.ts'), '@example/kit', kit, false],
				[card, join(plain, 'Card.tsx'), 'plain', plain, false],
			] as const;

			for (const [source, filename, name, packageRoot, compiled] of cases) {
				expect(compiler.modulePackage(source, filename)).toEqual({
					name,
					root: packageRoot,
					compiled,
				});
				expect((compiler.transform(source, filename)?.kind ?? 'none') !== 'none').toBe(compiled);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("slots custom-hook calls in the application's plain modules without an Octane import", () => {
		const root = mkdtempSync(join(tmpdir(), 'octane-application-hooks-'));
		try {
			const manifest = (directory: string, body: object) => {
				mkdirSync(directory, { recursive: true });
				writeFileSync(join(directory, 'package.json'), JSON.stringify(body));
			};
			manifest(root, { name: 'application', dependencies: { octane: '*' } });
			const kit = join(root, 'node_modules', 'kit');
			manifest(kit, { name: 'kit', peerDependencies: { octane: '*' } });
			const workspace = join(root, 'packages', 'ui');
			manifest(workspace, { name: 'ui', dependencies: { octane: '*' } });
			// Unslotted, both calls would share the store hook's one instance.
			const composed =
				"import { useStore } from './store';\n" +
				'export function usePair() { return [useStore((s) => s.a), useStore((s) => s.b)]; }\n';
			const kind = (
				compiler: ReturnType<typeof createOctaneCompiler>,
				code: string,
				id: string,
				options = {},
			) => compiler.transform(code, id, options)?.kind ?? 'none';
			const compiler = createOctaneCompiler({ root });
			for (const options of [
				{ environment: 'client' },
				{ environment: 'client', hmr: 'vite', dev: true },
				{ environment: 'server' },
			] as const) {
				expect(kind(compiler, composed, join(root, 'src/usePair.ts'), options)).toBe('slots');
				expect(kind(compiler, composed, join(root, 'src/usePair.js'), options)).toBe('slots');
				// A package's plain modules may implement hooks with authored slots,
				// so an import or pragma stays their signal, nested in the root or not.
				expect(kind(compiler, composed, join(kit, 'src/usePair.ts'), options)).toBe('none');
				expect(kind(compiler, composed, join(workspace, 'src/usePair.ts'), options)).toBe('none');
			}
			expect(kind(compiler, '// octane-no-slot\n' + composed, join(root, 'src/useOptOut.ts'))).toBe(
				'none',
			);
			// Under requireDirective an unmarked application module stays the host's.
			const gated = createOctaneCompiler({ root, requireDirective: true });
			expect(kind(gated, composed, join(root, 'src/usePair.ts'))).toBe('none');
			expect(
				kind(gated, '/** @jsxImportSource octane */\n' + composed, join(root, 'src/usePair.ts')),
			).toBe('slots');
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('keeps Strong directives subordinate to mixed-toolchain ownership', () => {
		const compiler = createOctaneCompiler({
			root: '/project',
			strong: true,
			requireDirective: true,
		});
		const unowned = `'use strong';\n${RENDER_STATE_UPDATE}`;
		const owned = `/** @jsxImportSource octane */\n${unowned}`;

		expect(() => compiler.transform(unowned, '/project/src/Host.tsx')).not.toThrow();
		expect(() => compiler.transform(owned, '/project/src/Island.tsx')).toThrow(
			'OCTANE_STRONG_TSX_MODULE',
		);
	});

	it('normalizes the canonical cross-adapter client-reference manifest', () => {
		const first = {
			id: 'octane-client-reference-v1:object:/src/First.object.tsrx',
			moduleId: '/src/First.object.tsrx',
			renderer: 'object',
		};
		const second = {
			id: 'octane-client-reference-v1:object:/src/Second.object.tsrx',
			moduleId: '/src/Second.object.tsrx',
			renderer: 'object',
		};
		expect(CLIENT_REFERENCE_MANIFEST_FILENAME).toBe('octane-client-references.json');
		expect(
			createClientReferenceManifest([
				{ reference: second, chunks: ['assets/z.js'] },
				{ reference: first, chunks: ['assets/b.js', 'assets/a.js'] },
				{ reference: first, chunks: ['assets/a.js', 'assets/c.js'] },
				{ reference: second, chunks: [] },
			]),
		).toEqual({
			version: CLIENT_REFERENCE_MANIFEST_VERSION,
			references: {
				[first.id]: {
					moduleId: first.moduleId,
					renderer: first.renderer,
					chunks: ['assets/a.js', 'assets/b.js', 'assets/c.js'],
				},
				[second.id]: {
					moduleId: second.moduleId,
					renderer: second.renderer,
					chunks: ['assets/z.js'],
				},
			},
		});
		expect(() =>
			createClientReferenceManifest([
				{ reference: first, chunks: ['one.js'] },
				{
					reference: { ...first, moduleId: '/src/Conflicting.object.tsrx' },
					chunks: ['two.js'],
				},
			]),
		).toThrow(/Conflicting Octane client-reference metadata/);
	});

	it('canonicalizes root files and strips bundler queries', () => {
		const root = resolve('/project');
		expect(canonicalModuleId(resolve(root, 'src/App.tsrx') + '?v=1#used', root)).toBe(
			'/src/App.tsrx',
		);
		expect(canonicalModuleId(resolve('/external/App.tsrx') + '?raw', root)).toBe(
			'../external/App.tsrx',
		);
		expect(canonicalModuleId(String.raw`D:\external\App.tsrx`, String.raw`C:\project`)).toBe(
			'D:/external/App.tsrx',
		);
		expect(canonicalModuleId('#nitro/virtual/polyfills', root)).toBe('#nitro/virtual/polyfills');
	});

	// A checkout-path-dependent ID changed every component site hash in files
	// outside the Vite root, so identical source built to different bytes.
	it('compiles files outside the root identically from any checkout location', () => {
		const source =
			"function Inner() @{ <span>{'inner'}</span> }\nexport function Card() @{ <div><Inner /></div> }";
		const build = (checkout: string) =>
			createOctaneCompiler({ root: `${checkout}/apps/web` }).transform(
				source,
				`${checkout}/packages/ui/src/Card.tsrx`,
				{ environment: 'client' },
			)?.code;

		expect(build('/checkout-a')).toContain('c:');
		expect(build('/checkout-a')).toBe(build('/tmp/elsewhere/checkout-b'));
	});

	it('uses the shared canonical module id for client/server head ownership', () => {
		const compiler = createOctaneCompiler({ root: '/project' });
		const source = 'export function Page() @{ <title>module title</title> }';
		const client = compiler.transform(source, '/project/src/Page.tsrx?client=1', {
			environment: 'client',
		});
		const server = compiler.transform(source, '/project/src/Page.tsrx?server=1', {
			environment: 'server',
		});
		const otherModule = compiler.transform(source, '/project/src/OtherPage.tsrx', {
			environment: 'client',
		});

		expect(emittedHeadKey(client?.code)).toBe(emittedHeadKey(server?.code));
		expect(emittedHeadKey(otherModule?.code)).not.toBe(emittedHeadKey(client?.code));
	});

	it('compiles the same source for client and server with maps', () => {
		const compiler = createOctaneCompiler({ root: '/project' });
		const client = compiler.transform(COMPONENT, '/project/src/App.tsrx?v=1', {
			environment: 'client',
			hmr: 'vite',
		});
		expect(client?.kind).toBe('compile');
		expect(client?.code).toContain('import.meta.hot.accept');
		expect(client?.code).toContain('octane:/src/App.tsrx:App.useState#0');
		expect(client?.map.sourcesContent).toEqual([COMPONENT]);

		const server = compiler.transform(COMPONENT, '/project/src/App.tsrx?ssr', {
			environment: 'server',
			hmr: 'webpack',
		});
		expect(server?.kind).toBe('compile');
		expect(server?.code).toContain("from 'octane/server'");
		expect(server?.code).not.toContain('webpackHot');
	});

	it('selects a universal renderer by canonical filename without changing DOM output', () => {
		const legacy = createOctaneCompiler({ root: '/project', hmr: false, dev: false });
		const configured = createOctaneCompiler({
			root: '/project',
			hmr: false,
			dev: false,
			renderers: {
				registry: { object: '/src/object-renderer.js' },
				boundaries: {
					'/src/object-boundaries.js': {
						Canvas: {
							ownerRenderer: 'dom',
							childRenderer: 'object',
							prop: 'children',
						},
					},
				},
				rules: [{ include: 'src/**/*.object.tsrx', renderer: 'object' }],
			},
		});

		const legacyDom = legacy.transform(COMPONENT, '/project/src/App.tsrx');
		const configuredDom = configured.transform(COMPONENT, '/project/src/App.tsrx');
		expect(configuredDom?.renderer).toEqual({
			id: 'dom',
			module: 'octane',
			target: 'dom',
			server: 'render',
			text: 'host',
			capabilities: [],
		});
		// DOM output identity is an explicit compatibility gate for renderer selection.
		expect(configuredDom?.code).toBe(legacyDom?.code);

		const objectSource = 'export function Scene() @{ <node label="object" /> }\n';
		const object = configured.transform(objectSource, '/project/src/scenes/Scene.object.tsrx?used');
		expect(object?.renderer).toEqual({
			id: 'object',
			module: '/src/object-renderer.js',
			target: 'universal',
			server: 'unsupported',
			text: 'reject',
			capabilities: [],
		});
		expect(object?.code).toMatch(/from ["']\/src\/object-renderer\.js["']/);
	});

	it('preserves universal runtime specialization on bundler transform metadata', () => {
		const compiler = createOctaneCompiler({
			root: '/project',
			hmr: false,
			dev: false,
			universalRuntime: { runtime: 'lynx', thread: 'background' },
			renderers: {
				registry: { lynx: '@octanejs/lynx/renderer' },
				default: 'lynx',
			},
		});
		const source = 'export function App() @{ <view /> }\n';
		const result = compiler.transform(source, '/project/src/App.tsrx');

		expect(result).toMatchObject({
			kind: 'compile',
			renderer: { id: 'lynx', target: 'universal' },
			universalRuntime: { runtime: 'lynx', thread: 'background' },
		});
		expect(result?.code).not.toContain('main-thread');
		expect(result?.code).not.toContain('background');
	});

	it('validates renderer-selected project helpers without claiming their output', () => {
		const renderers = {
			registry: {
				native: {
					module: '@renderers/native',
					validation: {
						forbiddenGlobals: ['document'],
						forbiddenImports: ['browser-only'],
					},
				},
			},
			default: 'native',
		};
		const compiler = createOctaneCompiler({ root: '/project', renderers });

		expect(() =>
			compiler.transform('export const title = document.title;', '/project/src/environment.ts'),
		).toThrow(/renderer "native" forbids unbound global "document".*environment\.ts:1:/);
		expect(() =>
			compiler.transform("import runtime from 'browser-only';", '/project/src/runtime.js'),
		).toThrow(/renderer "native" forbids static import "browser-only".*runtime\.js:1:/);
		expect(
			compiler.transform('export const platform = "native";', '/project/src/platform.ts'),
		).toBeNull();

		const excluded = createOctaneCompiler({
			root: '/project',
			exclude: ['/generated/'],
			renderers,
		});
		expect(() =>
			excluded.transform(
				'export const title = document.title;',
				'/project/generated/environment.ts',
			),
		).not.toThrow();
		expect(() =>
			compiler.transform(
				'export const title = document.title;',
				'/project/node_modules/example/environment.js',
			),
		).not.toThrow();

		const hostOwned = createOctaneCompiler({
			root: '/project',
			renderers,
			requireDirective: true,
		});
		expect(() =>
			hostOwned.transform('export const title = document.title;', '/project/src/host.ts'),
		).not.toThrow();
	});

	it('emits identical client-reference identity and an inert server stub for client-only modules', async () => {
		const compiler = createOctaneCompiler({
			root: '/project',
			hmr: false,
			renderers: {
				registry: {
					object: {
						module: '/src/object-renderer.js',
						server: 'client-only',
					},
				},
				rules: [{ include: 'src/**/*.object.tsrx', renderer: 'object' }],
			},
		});
		const source = `
import './authored-setup.js';
globalThis.__clientOnlyAuthoredSetup = true;
export const metadata = 'client';
export default function Scene() @{ <node /> }
export function Named() @{ <node /> }
`;
		const id = '/project/src/scenes/Scene.object.tsrx';
		const client = compiler.transform(source, id, { environment: 'client' });
		const server = compiler.transform(source, id, { environment: 'server' });

		expect(client).toMatchObject({
			kind: 'compile',
			clientReference: {
				moduleId: '/src/scenes/Scene.object.tsrx',
				renderer: 'object',
			},
		});
		expect(server).toMatchObject({
			kind: 'client-only-stub',
			clientOnlyExports: ['Named', 'default', 'metadata'],
			clientReference: client?.clientReference,
		});
		expect(server?.ast).toMatchObject({ type: 'Program', sourceType: 'module' });
		expect(server?.map).toMatchObject({
			version: 3,
			sources: ['/src/scenes/Scene.object.tsrx'],
			sourcesContent: [source],
		});
		expect(server?.map?.mappings.length).toBeGreaterThan(0);
		for (const line of decodeMappings(server!.map.mappings)) {
			for (const segment of line) {
				if (segment.length < 4) continue;
				expect(segment[2], 'client-only stub source line').toBeGreaterThanOrEqual(0);
				expect(segment[3], 'client-only stub source column').toBeGreaterThanOrEqual(0);
			}
		}
		expect(server?.code).not.toContain('authored-setup');
		expect(server?.code).not.toContain('__clientOnlyAuthoredSetup');
		expect(server?.code).not.toContain("'client'");

		// The exposed Program is the exact stub AST used by the one esrap print.
		// Assert the complete fail-closed Proxy contract structurally instead of
		// pinning the printer's indentation/trailing-comma choices.
		let proxy: any = null;
		let generatedNodeCount = 0;
		const seen = new WeakSet<object>();
		const visit = (value: unknown): void => {
			if (!value || typeof value !== 'object' || seen.has(value as object)) return;
			seen.add(value as object);
			if (Array.isArray(value)) {
				for (const item of value) visit(item);
				return;
			}
			const node = value as any;
			if (typeof node.type === 'string') {
				generatedNodeCount++;
				expect(node.loc).toBeDefined();
			}
			if (node.type === 'NewExpression' && node.callee?.name === 'Proxy') proxy = node;
			for (const [key, child] of Object.entries(node)) {
				if (key !== 'loc' && key !== 'metadata') visit(child);
			}
		};
		visit(server?.ast);
		expect(generatedNodeCount).toBeGreaterThan(0);
		const traps = new Set(
			proxy?.arguments?.[1]?.properties?.map((property: any) => property.key?.name),
		);
		expect(traps).toEqual(
			new Set([
				'apply',
				'construct',
				'defineProperty',
				'deleteProperty',
				'get',
				'getOwnPropertyDescriptor',
				'getPrototypeOf',
				'has',
				'isExtensible',
				'ownKeys',
				'preventExtensions',
				'set',
				'setPrototypeOf',
			]),
		);

		const stubUrl = `data:text/javascript;base64,${Buffer.from(server!.code).toString('base64')}`;
		const execution = spawnSync(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				`const stub = await import(${JSON.stringify(stubUrl)}); try { stub.default(); } catch (error) { console.log(JSON.stringify({ keys: Object.keys(stub).sort(), code: error.code, filename: error.filename, message: error.message })); }`,
			],
			{ encoding: 'utf8' },
		);
		expect(execution.status).toBe(0);
		const useError = JSON.parse(execution.stdout.trim());
		expect(useError).toMatchObject({
			keys: ['Named', 'default', 'metadata'],
			code: 'OCTANE_CLIENT_ONLY_SERVER_USE',
			filename: '/src/scenes/Scene.object.tsrx',
		});
		expect(useError.message).toMatch(/client-only export "default".*renderer "object"/i);
	});

	it('omits client-only server scaffolding when there are no runtime exports', () => {
		const compiler = createOctaneCompiler({
			root: '/project',
			renderers: {
				registry: {
					object: {
						module: '/src/object-renderer.js',
						server: 'client-only',
					},
				},
				rules: [{ include: 'src/**/*.object.tsrx', renderer: 'object' }],
			},
		});
		const source = '\n';
		const server = compiler.transform(source, '/project/src/scenes/Empty.object.tsrx', {
			environment: 'server',
		});

		expect(server).toMatchObject({
			kind: 'client-only-stub',
			clientOnlyExports: [],
			code: '',
			ast: { type: 'Program', sourceType: 'module', body: [] },
			map: {
				version: 3,
				sources: ['/src/scenes/Empty.object.tsrx'],
				sourcesContent: [source],
				mappings: '',
			},
		});
	});

	it('preserves quoted runtime export names in the client-only stub AST and module', async () => {
		const compiler = createOctaneCompiler({
			root: '/project',
			renderers: {
				registry: {
					object: {
						module: '/src/object-renderer.js',
						server: 'client-only',
					},
				},
				rules: [{ include: 'src/**/*.object.tsrx', renderer: 'object' }],
			},
		});
		const source = 'const internal = 1;\nexport { internal as "scene-name" };\n';
		const server = compiler.transform(source, '/project/src/Quoted.object.tsrx', {
			environment: 'server',
		});
		expect(server).toMatchObject({
			kind: 'client-only-stub',
			clientOnlyExports: ['scene-name'],
		});
		const exportDeclaration = (server?.ast as any).body.at(-1);
		expect(exportDeclaration.specifiers[0].exported).toMatchObject({
			type: 'Literal',
			value: 'scene-name',
		});

		const stubUrl = `data:text/javascript;base64,${Buffer.from(server!.code).toString('base64')}`;
		const namespace = await import(stubUrl);
		expect(Object.keys(namespace)).toEqual(['scene-name']);
	});

	it('fails closed when a client-only renderer rule selects source outside the stub contract', () => {
		const compiler = createOctaneCompiler({
			root: '/project',
			renderers: {
				registry: {
					object: {
						module: '/src/object-renderer.js',
						server: 'client-only',
					},
				},
				rules: [{ include: 'src/scenes/**', renderer: 'object' }],
			},
		});
		for (const classify of [
			() => compiler.clientReferenceForFile('/project/src/scenes/setup.ts'),
			() =>
				compiler.transform('export const setup = true;\n', '/project/src/scenes/setup.ts', {
					environment: 'server',
				}),
		]) {
			let error: any;
			try {
				classify();
			} catch (cause) {
				error = cause;
			}
			expect(error).toMatchObject({
				code: 'OCTANE_CLIENT_ONLY_SOURCE_UNSUPPORTED',
				filename: '/src/scenes/setup.ts',
			});
			expect(error.message).toMatch(/server: "client-only".*\.tsrx.*\.tsx/s);
		}
	});

	it('preserves runtime TypeScript namespace and export-import names without type-only exports', () => {
		const compiler = createOctaneCompiler({
			root: '/project',
			renderers: {
				registry: {
					object: { module: '/src/object-renderer.js', server: 'client-only' },
				},
				rules: [{ include: 'src/**/*.object.tsrx', renderer: 'object' }],
			},
		});
		const source = `
export namespace RuntimeNamespace { export const value = 1 }
export import RuntimeAlias = require('./authored-runtime.js');
export default interface ErasedShape { value: string }
`;
		const server = compiler.transform(source, '/project/src/Scene.object.tsrx', {
			environment: 'server',
		});
		expect(server).toMatchObject({
			kind: 'client-only-stub',
			clientOnlyExports: ['RuntimeAlias', 'RuntimeNamespace'],
		});
		expect(server?.code).not.toContain('authored-runtime');

		let error: any;
		try {
			compiler.transform('const value = 1; export = value;\n', '/project/src/Legacy.object.tsrx', {
				environment: 'server',
			});
		} catch (cause) {
			error = cause;
		}
		expect(error).toMatchObject({ code: 'OCTANE_CLIENT_ONLY_EXPORT_ASSIGNMENT_UNSUPPORTED' });
	});

	it('rejects client-only bindings that remain live in ordinary server modules', () => {
		const compiler = createOctaneCompiler({ root: '/project' });
		const clientOnlyImports = [
			{
				request: './Scene.object.tsrx',
				resolvedId: '/project/src/Scene.object.tsrx',
				reference: {
					id: 'octane-client-reference-v1:object:/src/Scene.object.tsrx',
					moduleId: '/src/Scene.object.tsrx',
					renderer: 'object',
				},
			},
		];
		let error: any;
		try {
			compiler.transform(
				"import Scene from './Scene.object.tsrx';\nexport const live = Scene as unknown;\n",
				'/project/src/leak.ts',
				{ environment: 'server', clientOnlyImports },
			);
		} catch (cause) {
			error = cause;
		}
		expect(error).toMatchObject({
			code: 'OCTANE_CLIENT_ONLY_SERVER_USE',
			filename: '/src/leak.ts',
			loc: { line: 2 },
		});
		expect(error.message).toMatch(/Scene\.object\.tsrx.*server: "omit-child"/s);
	});

	it.each([
		['enum initializer', 'enum Value { SceneValue = Scene }'],
		['namespace initializer', 'namespace Value { export const scene = Scene }'],
		['export assignment', 'export = Scene'],
		['import-equals alias', 'import Alias = Scene.Member'],
		['parameter-property default', 'class Value { constructor(public scene = Scene) {} }'],
		['computed parameter key', 'function read({ [Scene]: value }) { return value }'],
		[
			'parameter default before body var',
			'function read(value = Scene) { var Scene; return value }',
		],
		[
			'body use outside a nested class static var',
			'function read() { class Local { static { var Scene } } return Scene }',
		],
	])('rejects a client-only binding in a runtime TypeScript %s', (_name, statement) => {
		const compiler = createOctaneCompiler({ root: '/project' });
		expect(() =>
			compiler.transform(
				`import Scene from './Scene.object.tsrx';\n${statement}\n`,
				'/project/src/leak.ts',
				{
					environment: 'server',
					clientOnlyImports: [
						{
							request: './Scene.object.tsrx',
							resolvedId: '/project/src/Scene.object.tsrx',
							reference: {
								id: 'octane-client-reference-v1:object:/src/Scene.object.tsrx',
								moduleId: '/src/Scene.object.tsrx',
								renderer: 'object',
							},
						},
					],
				},
			),
		).toThrow(/Client-only export "default".*server: "omit-child"/s);
	});

	it('rejects a client-only binding in a .tsrx enum initializer', () => {
		const compiler = createOctaneCompiler({ root: '/project' });
		expect(() =>
			compiler.transform(
				"import Scene from './Scene.object.tsrx';\nenum Value { SceneValue = Scene }\nexport function App() @{\n\t<p>{String(Value.SceneValue) as string}</p>\n}\n",
				'/project/src/leak.tsrx',
				{
					environment: 'server',
					clientOnlyImports: [
						{
							request: './Scene.object.tsrx',
							resolvedId: '/project/src/Scene.object.tsrx',
							reference: {
								id: 'octane-client-reference-v1:object:/src/Scene.object.tsrx',
								moduleId: '/src/Scene.object.tsrx',
								renderer: 'object',
							},
						},
					],
				},
			),
		).toThrow(/Client-only export "default".*server: "omit-child"/s);
	});

	it('lets an enum member shadow a client-only import in later initializers', () => {
		const compiler = createOctaneCompiler({ root: '/project' });
		const enumSource = 'export enum Value { Scene = 1, Next = Scene + 1 }\n';
		for (const [filename, body] of [
			['/project/src/member.ts', enumSource],
			[
				'/project/src/member.tsrx',
				`${enumSource}export function App() @{\n\t<p>{String(Value.Next) as string}</p>\n}\n`,
			],
		]) {
			expect(() =>
				compiler.transform(`import Scene from './Scene.object.tsrx';\n${body}`, filename, {
					environment: 'server',
					clientOnlyImports: [
						{
							request: './Scene.object.tsrx',
							resolvedId: '/project/src/Scene.object.tsrx',
							reference: {
								id: 'octane-client-reference-v1:object:/src/Scene.object.tsrx',
								moduleId: '/src/Scene.object.tsrx',
								renderer: 'object',
							},
						},
					],
				}),
			).not.toThrow();
		}
	});

	it('allows a named class expression to shadow a client-only import in its own body', () => {
		const compiler = createOctaneCompiler({ root: '/project' });
		expect(() =>
			compiler.transform(
				"import Scene from './Scene.object.tsrx';\nexport const Local = class Scene { static current = Scene };\n",
				'/project/src/shadow.ts',
				{
					environment: 'server',
					clientOnlyImports: [
						{
							request: './Scene.object.tsrx',
							resolvedId: '/project/src/Scene.object.tsrx',
							reference: {
								id: 'octane-client-reference-v1:object:/src/Scene.object.tsrx',
								moduleId: '/src/Scene.object.tsrx',
								renderer: 'object',
							},
						},
					],
				},
			),
		).not.toThrow();
	});

	it('classifies TypeScript import-equals requests and rejects their live server aliases', () => {
		const compiler = createOctaneCompiler({ root: '/project' });
		const source = "import Scene = require('./Scene.object.tsrx');\nexport const live = Scene;\n";
		expect(compiler.findServerImportRequests(source, '/project/src/leak.ts')).toEqual([
			'./Scene.object.tsrx',
		]);
		expect(() =>
			compiler.transform(source, '/project/src/leak.ts', {
				environment: 'server',
				clientOnlyImports: [
					{
						request: './Scene.object.tsrx',
						resolvedId: '/project/src/Scene.object.tsrx',
						reference: {
							id: 'octane-client-reference-v1:object:/src/Scene.object.tsrx',
							moduleId: '/src/Scene.object.tsrx',
							renderer: 'object',
						},
					},
				],
			}),
		).toThrow(/Client-only export "\*".*server: "omit-child"/s);
	});

	it('preserves void exports through exact local memo alias chains in either declaration order', () => {
		const compiler = createOctaneCompiler({ root: '/project', hmr: false, dev: false });
		const declarations = [
			'export const App = cache(Middle);',
			'const Middle = cache(Inner);',
			'const Inner = cache(Leaf);',
		];
		const sourceFor = (dependencyFirst: boolean) =>
			[
				"import { memo as cache } from 'octane';",
				'function Leaf() @{ <main /> }',
				...(dependencyFirst ? declarations.toReversed() : declarations),
			].join('\n');

		for (const [name, dependencyFirst] of [
			['dependent-first', false],
			['dependency-first', true],
		] as const) {
			const result = compiler.transform(sourceFor(dependencyFirst), `/project/src/${name}.tsrx`, {
				collectVoidComponentExports: true,
			});
			expect(result?.voidComponentExports).toEqual(['App']);
		}

		const compared = compiler.transform(
			"import { memo } from 'octane';\nfunction Leaf() @{ <main /> }\nexport const App = memo(Leaf, () => true);",
			'/project/src/comparator.tsrx',
			{ collectVoidComponentExports: true },
		);
		expect(compared?.voidComponentExports).toEqual([]);
	});

	it('specializes only disposable production roots with proven void imports', () => {
		const root = mkdtempSync(join(tmpdir(), 'octane-void-root-'));
		try {
			const src = join(root, 'src');
			mkdirSync(src);
			writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', private: true }));
			const component = join(src, 'Main.tsrx');
			const entry = join(src, 'main.js');
			const defaultEntry =
				"import { createRoot } from 'octane';\n" +
				"import Main from './Main.tsrx';\n" +
				'createRoot(document.body).render(Main);\n';
			const defaultComponent = 'export default function Main() @{ <main>ready</main> }\n';
			writeFileSync(component, defaultComponent);
			writeFileSync(entry, defaultEntry);

			const compiler = createOctaneCompiler({ root, hmr: false, dev: false });
			// The neutral compiler cannot know what a bundler alias or virtual load
			// makes this request mean, so an on-disk lookalike is never proof.
			const unproven = compiler.transform(defaultEntry, entry);
			expect(unproven?.kind).toBe('slots');
			expect(unproven?.code).toContain('__createRootDefaultOptions as');
			expect(unproven?.code).not.toContain('__createVoidRoot');
			expect(unproven?.dependencies).not.toContain(component);

			const compiledDefault = compiler.transform(defaultComponent, component, {
				hmr: false,
				dev: false,
				collectVoidComponentExports: true,
			});
			expect(compiledDefault?.voidComponentExports).toEqual(['default']);
			const memoComponent =
				"import { memo as cache } from 'octane';\n" +
				'function MainImpl(p) @{ if (!p.ready) return null; <main>ready</main> }\n' +
				'export const Main = cache(MainImpl);\n';
			const compiledMemo = compiler.transform(memoComponent, component, {
				hmr: false,
				dev: false,
				collectVoidComponentExports: true,
			});
			expect(compiledMemo?.voidComponentExports).toEqual(['Main']);
			expect(compiledMemo?.code).toContain('_$ifBlock');
			expect(compiledMemo?.code).not.toContain('componentSlot');
			const constComponent =
				"export const fixtureKind = 'guarded',\n" +
				'  Main = function (p) @{ if (!p.ready) return null; <main>ready</main> },\n' +
				'  fixtureAfter = fixtureKind;\n';
			const compiledConst = compiler.transform(constComponent, component, {
				hmr: false,
				dev: false,
				collectVoidComponentExports: true,
			});
			expect(compiledConst?.voidComponentExports).toEqual(['Main']);
			expect(
				compiler.transform(constComponent, component, {
					environment: 'server',
					hmr: false,
					dev: false,
				}),
			).toMatchObject({ kind: 'compile' });
			const proveDefault = (request: string, imported: string) =>
				request === './Main.tsrx' && imported === 'default';
			const specialized = compiler.transform(defaultEntry, entry, {
				isVoidComponentImport: proveDefault,
			});
			expect(specialized?.kind).toBe('slots');
			expect(specialized?.code).toContain('__createVoidRoot');
			expect(specialized?.code).not.toContain('hookSlots');
			const server = compiler.transform(defaultEntry, entry, {
				environment: 'server',
				dev: false,
				hmr: false,
				isVoidComponentImport: proveDefault,
			});
			expect(server).toMatchObject({ kind: 'none', code: defaultEntry });
			expect(server?.code).not.toContain('__createVoidRoot');

			// Dev/HMR keeps the public generic root because a hot replacement can
			// change the component's return contract without changing its identity.
			expect(
				compiler.transform(defaultEntry, entry, {
					dev: true,
					hmr: false,
					isVoidComponentImport: proveDefault,
				}),
			).toMatchObject({ kind: 'none', code: defaultEntry });
			expect(
				compiler.transform(defaultEntry, entry, {
					hmr: 'vite',
					isVoidComponentImport: proveDefault,
				}),
			).toMatchObject({ kind: 'none', code: defaultEntry });

			// A renderable component-owned return stays ineligible. Null-only guards
			// lower to template control flow above; nested function returns remain a
			// separate scope and stay safe.
			writeFileSync(
				component,
				"export default function Main(p) @{ if (p.early) return 'early'; <main>ready</main> }\n",
			);
			const valueReturning = compiler.transform(
				"export default function Main(p) @{ if (p.early) return 'early'; <main>ready</main> }\n",
				component,
				{ collectVoidComponentExports: true },
			);
			expect(valueReturning?.voidComponentExports).toEqual([]);

			const modularSource =
				"import { Main as Child } from './Main.tsrx';\n" +
				'export function Parent(p) @{ <section><Child ready={p.ready} /></section> }\n';
			expect(findVoidComponentImports(modularSource, join(src, 'Parent.tsrx'))).toEqual([
				{ request: './Main.tsrx', imported: 'Main' },
			]);
			const modular = compiler.transform(modularSource, join(src, 'Parent.tsrx'), {
				hmr: false,
				dev: false,
				isVoidComponentImport: (request, imported) =>
					request === './Main.tsrx' && imported === 'Main',
			});
			expect(modular?.code).toContain('_$componentSlotVoid(');
			expect(modular?.code).not.toContain('_$componentSlot(');

			const shadowed = compiler.transform(
				"import { Main as Child } from './Main.tsrx';\n" +
					'export function Parent(Child) @{ <section><Child /></section> }\n',
				join(src, 'Shadowed.tsrx'),
				{
					hmr: false,
					dev: false,
					isVoidComponentImport: () => true,
				},
			);
			expect(shadowed?.code).toContain('_$componentSlot(');
			expect(shadowed?.code).not.toContain('_$componentSlotVoid(');

			const namedEntry =
				"import { createRoot as root } from 'octane';\n" +
				"import { Main as Entry } from './Main.tsrx';\n" +
				'root(document.body).render(Entry);\n';
			writeFileSync(
				component,
				"export function Main() @{ const nested = () => { return 'nested'; }; <main>{nested() as string}</main> }\n",
			);
			const named = compiler.transform(namedEntry, entry, {
				isVoidComponentImport: (request, imported) =>
					request === './Main.tsrx' && imported === 'Main',
			});
			expect(named?.kind).toBe('slots');
			expect(named?.code).toContain('__createVoidRoot');

			// The unproven import keeps generic returned-value reconciliation while
			// omitting options; the escaped root keeps generic returned-value handling.
			const unknown = join(src, 'Unknown.js');
			writeFileSync(unknown, 'export function Unknown() { return null; }\n');
			const mixedEntry =
				"import { createRoot } from 'octane';\n" +
				"import { Main } from './Main.tsrx';\n" +
				"import { Unknown } from './Unknown.js';\n" +
				'createRoot(document.body).render(Main);\n' +
				'createRoot(document.documentElement).render(Unknown);\n' +
				'export const retained = createRoot(document.body);\n' +
				'retained.render(Main);\n';
			const mixed = compiler.transform(mixedEntry, entry, {
				isVoidComponentImport: (request, imported) =>
					request === './Main.tsrx' && imported === 'Main',
			});
			expect(mixed?.kind).toBe('slots');
			expect(mixed?.code.match(/_\$createVoidRootDefaultOptions\(/g)).toHaveLength(1);
			expect(mixed?.code).toContain(
				'_$createRootDefaultOptions(document.documentElement).render(Unknown)',
			);
			expect(mixed?.code).toContain(
				'export const retained = _$createRootDefaultOptions(document.body)',
			);

			// A module-private root whose every use is proven has a closed lifetime.
			const privateRoot = compiler.transform(
				mixedEntry.replace('export const retained', 'const retained'),
				entry,
				{
					isVoidComponentImport: (request: string, imported: string) =>
						request === './Main.tsrx' && imported === 'Main',
				},
			);
			expect(privateRoot?.code.match(/_\$createVoidRootDefaultOptions\(/g)).toHaveLength(2);
			expect(privateRoot?.code).toContain(
				'_$createRootDefaultOptions(document.documentElement).render(Unknown)',
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('keeps mixed conditional-return reference positions conservatively classified', () => {
		const compiler = createOctaneCompiler({ root: '/project', hmr: false, dev: false });
		const source =
			"import { lazy as defer, memo as cache } from 'octane';\n" +
			'export function Allowed(p) { if (p.flip) return <main>yes</main>; return <aside>no</aside>; }\n' +
			'export const AllowedMemo = cache(Allowed);\n' +
			'const AllowedLazy = defer(Allowed);\n' +
			'export function Direct(p) { if (p.flip) return <main>yes</main>; return <aside>no</aside>; }\n' +
			'export function PropValue(p) { if (p.flip) return <main>yes</main>; return <aside>no</aside>; }\n' +
			'export function Receiver(p) { if (p.flip) return <main>yes</main>; return <aside>no</aside>; }\n' +
			'export function Ambiguous(p) { if (p.flip) return <main>yes</main>; return <aside>no</aside>; }\n' +
			'function shadow(Ambiguous) { return Ambiguous; }\n' +
			'function Sink(p) { return <div>{p.item}</div>; }\n' +
			'export function Host(p) { const called = Direct(p); const kind = Receiver.kind; return <section data-kind={kind}><Allowed flip={p.flip} /><AllowedLazy flip={p.flip} /><Sink item={PropValue} />{called}</section>; }\n';

		const result = compiler.transform(source, '/project/src/Mixed.tsrx', {
			collectVoidComponentExports: true,
		});

		expect(result?.voidComponentExports).toEqual(['Allowed', 'AllowedMemo']);
		expect(result?.code.match(/_\$ifBlock\(/g)).toHaveLength(1);
	});

	it('lowers statically compilable ErrorBoundary JSX without retaining the builtin', () => {
		const compiler = createOctaneCompiler({ root: '/project', hmr: false, dev: false });
		const source = `
import { ErrorBoundary as Boundary } from 'octane';
function Thrower(p) @{ if (p.fail) throw new Error('boom'); <span>ok</span> }
export function App(p) @{
  <Boundary fallback={(error, reset) => <button onClick={reset}>{(error as Error).message}</button>}>
    <Thrower fail={p.fail} />
  </Boundary>
}`;
		const client = compiler.transform(source, '/project/src/App.tsrx', {
			hmr: false,
			dev: false,
		});
		expect(client?.code).toContain('_$errorBlock(');
		expect(client?.code).not.toContain('_$tryBlock(');
		expect(client?.code).not.toContain('ErrorBoundary');

		const server = compiler.transform(source, '/project/src/App.tsrx', {
			environment: 'server',
			dev: false,
		});
		expect(server?.code).toContain('_$ssrTry(');
		expect(server?.code).toContain('button');
		expect(server?.code).not.toContain('ErrorBoundary');

		const dynamic = compiler.transform(
			`import { ErrorBoundary as Boundary } from 'octane';
export function App(p) @{ <Boundary fallback={p.fallback}><span>ok</span></Boundary> }`,
			'/project/src/Dynamic.tsrx',
			{ hmr: false, dev: false },
		);
		expect(dynamic?.code).toContain('ErrorBoundary as Boundary');
		expect(dynamic?.code).toContain('_$componentSlot(');
		expect(dynamic?.code).not.toContain('_$errorBlock(');
		expect(dynamic?.code).not.toContain('_$tryBlock(');

		const mixedSource = `import { ErrorBoundary as Boundary } from 'octane';
export function App(p) @{ <><Boundary fallback={<span>static</span>}><span>ok</span></Boundary><Boundary fallback={p.fallback}><span>dynamic</span></Boundary></> }`;
		const mixed = compiler.transform(mixedSource, '/project/src/MixedBoundary.tsrx', {
			hmr: false,
			dev: false,
		});
		expect(mixed?.code).toContain('ErrorBoundary as Boundary');
		expect(mixed?.code).toContain('_$errorBlock(');
		expect(mixed?.code).toContain('_$componentSlot(');

		const mixedServer = compiler.transform(mixedSource, '/project/src/MixedBoundary.tsrx', {
			environment: 'server',
			dev: false,
		});
		expect(mixedServer?.code).toContain('ErrorBoundary as Boundary');
		expect(mixedServer?.code).toContain('_$ssrTry(');
		expect(mixedServer?.code).toContain('_$ssrEnterComponent(');

		const asyncFallback = compiler.transform(
			`import { ErrorBoundary as Boundary } from 'octane';
export function App() @{ <Boundary fallback={async (error) => String(error)}><span>ok</span></Boundary> }`,
			'/project/src/AsyncFallback.tsrx',
			{ hmr: false, dev: false },
		);
		expect(asyncFallback?.code).toContain('ErrorBoundary as Boundary');
		expect(asyncFallback?.code).toContain('_$componentSlot(');
		expect(asyncFallback?.code).not.toContain('_$errorBlock(');
		expect(asyncFallback?.code).not.toContain('_$tryBlock(');

		const blockFallback = compiler.transform(
			`import { ErrorBoundary as Boundary } from 'octane';
export function App() @{ <Boundary fallback={@{ <em>failed</em> }}><span>ok</span></Boundary> }`,
			'/project/src/BlockFallback.tsrx',
			{ hmr: false, dev: false },
		);
		expect(blockFallback?.code).toContain('_$errorBlock(');
		expect(blockFallback?.code).not.toContain('ErrorBoundary');
	});

	it('lowers compiled Suspense with block or empty fallback to __Suspense without retaining generic Suspense', () => {
		const compiler = createOctaneCompiler({ root: '/project', hmr: false, dev: false });
		const source = `"use strong";
import { Suspense as S } from 'octane';
function Content() @{ <span>ready</span> }
export function App() @{
	<div>
		<S fallback={@{ <em>loading</em> }}><Content /></S>
		<S fallback=""><Content /></S>
		<S fallback={null}><Content /></S>
		<S><Content /></S>
	</div>
}`;
		const client = compiler.transform(source, '/project/src/App.tsrx', { hmr: false, dev: false });
		expect(client?.code).toContain('_$__Suspense');
		expect(client?.code).toContain('_$componentSlotVoid(');
		expect(client?.code).not.toContain('_$componentSlot(');
		expect(client?.code).not.toContain('_$componentSlotFunction(');

		// Non-empty string, dynamic fallback, and value-position JSX stay on generic Suspense.
		const stringFallback = compiler.transform(
			`"use strong";
import { Suspense } from 'octane';
export function App() @{ <Suspense fallback="wait"><span>ok</span></Suspense> }`,
			'/project/src/StringSuspense.tsrx',
			{ hmr: false, dev: false },
		);
		expect(stringFallback?.code).not.toContain('_$__Suspense');

		const dynamic = compiler.transform(
			`import { Suspense } from 'octane';
export function App(p) @{ <Suspense fallback={p.fallback}><span>ok</span></Suspense> }`,
			'/project/src/DynamicSuspense.tsrx',
			{ hmr: false, dev: false },
		);
		expect(dynamic?.code).not.toContain('_$__Suspense');

		const valuePos = compiler.transform(
			`import { Suspense } from 'octane';
export function makeEl() { return <Suspense fallback={<span>wait</span>}><span>ok</span></Suspense>; }`,
			'/project/src/ValueSuspense.tsrx',
			{ hmr: false, dev: false },
		);
		expect(valuePos?.code).not.toContain('_$__Suspense');
	});

	it('lowers direct ViewTransition, void lazy imports, and compiled portals to descriptor-free slots', () => {
		const compiler = createOctaneCompiler({ root: '/project', hmr: false, dev: false });
		const vtDirect = compiler.transform(
			`import { ViewTransition } from 'octane';
export function App(p: { label: string }) @{ <ViewTransition><span>{p.label}</span></ViewTransition> }`,
			'/project/src/Vt.tsrx',
			{ hmr: false, dev: false },
		);
		expect(vtDirect?.code).toContain('_$__ViewTransition');
		expect(vtDirect?.code).toContain('_$componentSlotVoid(');
		expect(vtDirect?.code).toContain('__childrenBody');

		const vtDev = compiler.transform(
			`import { ViewTransition } from 'octane';
export function App(p: { label: string }) @{ <ViewTransition><span>{p.label}</span></ViewTransition> }`,
			'/project/src/VtDev.tsrx',
			{ hmr: false, dev: true },
		);
		expect(vtDev?.code).toContain('_$__ViewTransition');
		expect(vtDev?.code).toContain('__childrenBody');

		const vtSpread = compiler.transform(
			`import { ViewTransition } from 'octane';
export function App(p: { props: Record<string, unknown> }) @{ <ViewTransition {...p.props}><span>hi</span></ViewTransition> }`,
			'/project/src/VtSpread.tsrx',
			{ hmr: false, dev: false },
		);
		expect(vtSpread?.code).not.toContain('_$__ViewTransition');

		const vtExplicitChildren = compiler.transform(
			`import { ViewTransition } from 'octane';
export function App(p: { body: unknown }) @{ <ViewTransition children={p.body} /> }`,
			'/project/src/VtChildren.tsrx',
			{ hmr: false, dev: false },
		);
		expect(vtExplicitChildren?.code).not.toContain('_$__ViewTransition');

		const lazySource = `import { lazy } from 'octane';
const VoidPage = lazy(() => import('./VoidPage.tsrx'));
const ValuePage = lazy(() => import('./ValuePage.tsx'));
export function App() @{ <div><VoidPage /><ValuePage /></div> }`;
		expect(findVoidComponentImports(lazySource, '/project/src/Lazy.tsrx')).toEqual([
			{ request: './VoidPage.tsrx', imported: 'default' },
			{ request: './ValuePage.tsx', imported: 'default' },
		]);
		const lazyOut = compiler.transform(lazySource, '/project/src/Lazy.tsrx', {
			hmr: false,
			dev: false,
			isVoidComponentImport: (request, imported) =>
				request === './VoidPage.tsrx' && imported === 'default',
		});
		expect(lazyOut?.code).toContain('_$componentSlotVoid(');
		expect(lazyOut?.code).toContain('VoidPage');
		expect(lazyOut?.code).toContain('_$componentSlotFunction(');
		expect(lazyOut?.code).toContain('ValuePage');

		const portalOut = compiler.transform(
			`import { createPortal } from 'octane';
export function App(p: { target: Element; dynamic: unknown }) @{
	<div>
		{createPortal(() => @{ <span>compiled</span> }, p.target)}
		{createPortal(<span>inline</span>, p.target)}
		{createPortal(p.dynamic, p.target)}
	</div>
}`,
			'/project/src/Portal.tsrx',
			{ hmr: false, dev: false },
		);
		expect(portalOut?.code).toContain('_$portalVoid(');
		expect(portalOut?.code).toContain('_$portal(');
	});

	// A @try without @pending passes suspension on, so it is the same catch-only
	// boundary as ErrorBoundary and must not retain the Suspense implementation.
	it('lowers a @try without @pending to the catch-only boundary', () => {
		const compiler = createOctaneCompiler({ root: '/project', hmr: false, dev: false });
		const client = (source: string) =>
			compiler.transform(source, '/project/src/App.tsrx', { hmr: false, dev: false })?.code;

		const catchOnly = client(
			`export function App(p) @{ @try { <span>ok</span> } @catch (error) { <span>{String(error)}</span> } }`,
		);
		expect(catchOnly).toContain('_$errorBlock(');
		expect(catchOnly).not.toContain('_$tryBlock(');
		expect(catchOnly).not.toContain('_$suspenseBlock(');

		const pendingOnly = client(
			`export function App(p) @{ @try { <span>ok</span> } @pending { <span>wait</span> } }`,
		);
		expect(pendingOnly).toContain('_$suspenseBlock(');
		expect(pendingOnly).not.toContain('_$tryBlock(');
		expect(pendingOnly).not.toContain('_$errorBlock(');

		const pending = client(
			`export function App(p) @{ @try { <span>ok</span> } @pending { <span>wait</span> } @catch (error) { <span>{String(error)}</span> } }`,
		);
		expect(pending).toContain('_$tryBlock(');
		expect(pending).not.toContain('_$errorBlock(');
		expect(pending).not.toContain('_$suspenseBlock(');

		// A presentation-binding view's server render owns its catch-only
		// suspension, so its client keeps the boundary that can claim that arm.
		const binding = client(`export function App(p) @{
  'use dom bindings';
  <section>
    @try { <span>{p.label as string}</span> } @catch (error) { <span>{String(error) as string}</span> }
  </section>
}`);
		expect(binding).toContain('_$tryBlock(');
		expect(binding).not.toContain('_$errorBlock(');
	});

	it('applies profiling metadata only to client transforms', () => {
		const compiler = createOctaneCompiler({ root: '/project', profile: true });
		const client = compiler.transform(COMPONENT, '/project/src/App.tsrx', {
			environment: 'client',
			hmr: false,
			dev: false,
		});
		const clientProfile = inspectProfileOutput(client!.code);
		expect(uniqueMetadata(clientProfile.components)).toEqual([
			expect.objectContaining({ name: 'App', file: '/src/App.tsrx', kind: 'component' }),
		]);

		const disabled = compiler.transform(COMPONENT, '/project/src/App.tsrx', {
			environment: 'client',
			profile: false,
		});
		expect(inspectProfileOutput(disabled!.code).profileImports).toEqual(new Set());

		const server = compiler.transform(COMPONENT, '/project/src/App.tsrx', {
			environment: 'server',
			profile: true,
		});
		expect(inspectProfileOutput(server!.code).profileImports).toEqual(new Set());
	});

	it('exposes exact client/server runtime request mapping', () => {
		expect(OCTANE_RUNTIME_REQUESTS).toEqual({ client: 'octane', server: 'octane/server' });
		expect(resolveOctaneRuntimeRequest('octane', 'client')).toBe('octane');
		expect(resolveOctaneRuntimeRequest('octane', 'server')).toBe('octane/server');
		expect(resolveOctaneRuntimeRequest('octane/server', 'server')).toBeNull();
	});

	it('targets runtime requests independently of hook slotting', () => {
		const source = [
			`// octane-no-slot`,
			`import { createContext } from 'octane';`,
			`export { createRoot } from "octane";`,
			`export type { OctaneNode } from 'octane';`,
			`const runtime = import('octane');`,
			`const untouched = 'octane';`,
			`export { ReactCompat } from 'octane/react';`,
			`const compat = import('octane/react');`,
			`const compatText = 'octane/react';`,
			`export { useRead } from 'octane/data/octane';`,
		].join('\n');
		const compiler = createOctaneCompiler({ root: '/project' });

		expect(
			compiler.transform(source, '/project/src/runtime.ts', {
				environment: 'client',
				explicitRuntimeRequests: true,
			}),
		).toBeNull();
		const server = compiler.transform(source, '/project/src/runtime.ts', {
			environment: 'server',
			explicitRuntimeRequests: true,
		});

		expect(server?.kind).toBe('runtime-requests');
		expect(server?.code).toContain(`import { createContext } from 'octane/server';`);
		expect(server?.code).toContain(`export { createRoot } from "octane/server";`);
		expect(server?.code).toContain(`export type { OctaneNode } from 'octane';`);
		expect(server?.code).toContain(`const runtime = import('octane/server');`);
		expect(server?.code).toContain(`const untouched = 'octane';`);
		expect(server?.code).toContain(`export { ReactCompat } from 'octane/react/server';`);
		expect(server?.code).toContain(`const compat = import('octane/react/server');`);
		expect(server?.code).toContain(`const compatText = 'octane/react';`);
		expect(server?.code).toContain(`export { useRead } from 'octane/data/octane/server';`);
	});

	it('returns manifest watch metadata for transforms and pass-through decisions', () => {
		const countHook = HOOK.replace(
			'return useState(0)',
			'const [count] = useState(0); return count',
		);
		const root = mkdtempSync(join(tmpdir(), 'octane-bundler-transform-'));
		try {
			writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', private: true }));
			const packageRoot = join(root, 'node_modules/raw-octane');
			mkdirSync(join(packageRoot, 'src'), { recursive: true });
			const manifest = join(packageRoot, 'package.json');
			writeFileSync(
				manifest,
				JSON.stringify({
					name: 'raw-octane',
					peerDependencies: { octane: '*' },
					octane: { hookSlots: { manual: ['src/manual'] } },
				}),
			);

			const compiler = createOctaneCompiler({ root });
			const tsx = compiler.transform(
				`export function App() { return <p>{'raw'}</p>; }`,
				join(packageRoot, 'src/App.tsx?used'),
			);
			expect(tsx?.kind).toBe('compile');
			expect(tsx?.dependencies).toContain(manifest);

			const manual = compiler.transform(countHook, join(packageRoot, 'src/manual/useCount.ts'));
			expect(manual).toMatchObject({ kind: 'slots', map: null });
			expect(manual?.dependencies).toContain(manifest);
			const manualServer = compiler.transform(
				countHook,
				join(packageRoot, 'src/manual/useCount.ts'),
				{
					environment: 'server',
					explicitRuntimeRequests: true,
				},
			);
			expect(manualServer).toMatchObject({
				kind: 'slots',
				map: null,
			});
			expect(manualServer?.code).toContain("from 'octane/server'");
			expect(manualServer?.dependencies).toContain(manifest);
			const automaticServer = compiler.transform(HOOK, join(packageRoot, 'src/useCount.ts'), {
				environment: 'server',
				explicitRuntimeRequests: true,
			});
			expect(automaticServer?.kind).toBe('slots');
			expect(automaticServer?.code).toContain("from 'octane/server'");

			const unrelatedRoot = join(root, 'node_modules/unrelated');
			mkdirSync(join(unrelatedRoot, 'src'), { recursive: true });
			const unrelatedManifest = join(unrelatedRoot, 'package.json');
			writeFileSync(unrelatedManifest, JSON.stringify({ name: 'unrelated' }));
			const unrelated = compiler.transform(
				`export function App() { return <p/>; }`,
				join(unrelatedRoot, 'src/App.tsx'),
			);
			expect(unrelated?.kind).toBe('none');
			expect(unrelated?.dependencies).toContain(unrelatedManifest);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('classifies symlink-resolved packages by their nearest manifest', () => {
		const fixtureRoot = mkdtempSync(join(tmpdir(), 'octane-bundler-linked-'));
		try {
			const root = join(fixtureRoot, 'app');
			const modules = join(root, 'node_modules');
			mkdirSync(modules, { recursive: true });
			writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', private: true }));

			const createLinkedPackage = (name: string, usesOctane: boolean) => {
				const packageRoot = join(fixtureRoot, name);
				mkdirSync(join(packageRoot, 'src'), { recursive: true });
				const manifest = join(packageRoot, 'package.json');
				writeFileSync(
					manifest,
					JSON.stringify({
						name,
						...(usesOctane ? { peerDependencies: { octane: '*' } } : {}),
					}),
				);
				const source = join(packageRoot, 'src/App.tsx');
				writeFileSync(source, `export function App() { return <p>${name}</p>; }\n`);
				symlinkSync(packageRoot, join(modules, name), 'dir');
				return {
					manifest: realpathSync(manifest),
					source: realpathSync(join(modules, name, 'src/App.tsx')),
				};
			};

			const unrelated = createLinkedPackage('linked-unrelated', false);
			const rawOctane = createLinkedPackage('linked-octane', true);
			const compiler = createOctaneCompiler({ root });

			const skipped = compiler.transform(
				`export function App() { return <p>unrelated</p>; }`,
				unrelated.source,
			);
			expect(skipped).toMatchObject({ kind: 'none' });
			expect(skipped?.dependencies).toContain(unrelated.manifest);

			const compiled = compiler.transform(
				`export function App() { return <p>octane</p>; }`,
				rawOctane.source,
			);
			expect(compiled?.kind).toBe('compile');
			expect(compiled?.code).toContain('<p>octane');
			expect(compiled?.dependencies).toContain(rawOctane.manifest);
		} finally {
			rmSync(fixtureRoot, { recursive: true, force: true });
		}
	});

	it('classifies a linked package by its octane.source marker', () => {
		const fixtureRoot = mkdtempSync(join(tmpdir(), 'octane-bundler-marker-'));
		try {
			const root = join(fixtureRoot, 'app');
			const modules = join(root, 'node_modules');
			mkdirSync(modules, { recursive: true });
			writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', private: true }));

			const createLinkedPackage = (name: string, extraManifest: Record<string, unknown>) => {
				const packageRoot = join(fixtureRoot, name);
				mkdirSync(join(packageRoot, 'src'), { recursive: true });
				const manifest = join(packageRoot, 'package.json');
				writeFileSync(manifest, JSON.stringify({ name, ...extraManifest }));
				writeFileSync(
					join(packageRoot, 'src/App.tsx'),
					`export function App() { return <p>${name}</p>; }\n`,
				);
				symlinkSync(packageRoot, join(modules, name), 'dir');
				return {
					root: packageRoot,
					manifest: realpathSync(manifest),
					source: realpathSync(join(modules, name, 'src/App.tsx')),
				};
			};

			// The repository pins Octane once elsewhere; this package only marks itself.
			const marked = createLinkedPackage('linked-marked', { octane: { source: true } });
			const unmarked = createLinkedPackage('linked-unmarked', {
				dependencies: { lodash: '^4.0.0' },
			});

			const compiler = createOctaneCompiler({ root });

			const compiled = compiler.transform(
				`export function App() { return <p>marked</p>; }`,
				marked.source,
			);
			expect(compiled?.kind).toBe('compile');
			expect(compiled?.code).toContain('<p>marked');
			expect(compiled?.dependencies).toContain(marked.manifest);

			expect(
				compiler.transform(`export function App() { return <p>unmarked</p>; }`, unmarked.source),
			).toMatchObject({ kind: 'none' });

			// The recorded watch path is the real manifest path, so invalidating it
			// drops the cached ownership decision instead of going stale.
			writeFileSync(marked.manifest, JSON.stringify({ name: 'linked-marked' }));
			compiler.invalidate(marked.manifest);
			expect(
				compiler.transform(`export function App() { return <p>marked</p>; }`, marked.source),
			).toMatchObject({ kind: 'none' });
		} finally {
			rmSync(fixtureRoot, { recursive: true, force: true });
		}
	});

	it('does not attribute a node_modules build cache to the package that installed it', () => {
		const root = mkdtempSync(join(tmpdir(), 'octane-bundler-cache-'));
		try {
			const appManifest = join(root, 'package.json');
			writeFileSync(
				appManifest,
				JSON.stringify({ name: 'app', private: true, dependencies: { octane: '*' } }),
			);
			const packageRoot = join(root, 'node_modules/raw-octane');
			mkdirSync(join(packageRoot, 'src'), { recursive: true });
			writeFileSync(
				join(packageRoot, 'package.json'),
				JSON.stringify({ name: 'raw-octane', peerDependencies: { octane: '*' } }),
			);
			// Nitro feeds the SSR build's chunks back through the bundler from here.
			const chunks = join(root, 'node_modules/.nitro/vite/services/ssr/assets');
			const cache = join(root, 'node_modules/.cache');
			mkdirSync(chunks, { recursive: true });
			mkdirSync(cache, { recursive: true });
			const compiler = createOctaneCompiler({ root });

			// Semantic control: the same module is slotted inside a package whose
			// manifest declares Octane, and as application source.
			expect(compiler.transform(HOOK, join(packageRoot, 'src/useCount.js'))?.kind).toBe('slots');
			expect(compiler.transform(HOOK, join(root, 'src/useCount.js'))?.kind).toBe('slots');

			for (const environment of ['client', 'server'] as const) {
				const chunk = compiler.transform(HOOK, join(chunks, 'useCount-Dx1.js'), { environment });
				expect(chunk?.kind ?? 'none', environment).toBe('none');
				expect(chunk?.dependencies ?? [], environment).not.toContain(appManifest);
			}
			const loose = compiler.transform(HOOK, join(root, 'node_modules/useCount.js'));
			expect(loose?.kind ?? 'none').toBe('none');
			const cachedView = compiler.transform(
				`export function App() { return <p>{'cached'}</p>; }`,
				join(cache, 'App.tsx'),
			);
			expect(cachedView?.kind ?? 'none').toBe('none');
			expect(cachedView?.dependencies ?? []).not.toContain(appManifest);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('uses portable source names in profile metadata', () => {
		const fixtureRoot = mkdtempSync(join(tmpdir(), 'octane-profile-source-'));
		try {
			const projectRoot = join(fixtureRoot, 'project');
			const sourceRoot = join(projectRoot, 'src');
			mkdirSync(sourceRoot, { recursive: true });
			writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({ name: 'app' }));
			const linkedRoot = join(fixtureRoot, 'linked-project');
			symlinkSync(projectRoot, linkedRoot, 'dir');
			const realProjectRoot = realpathSync(projectRoot);

			const compiler = createOctaneCompiler({ root: linkedRoot, profile: true });
			const app = compiler.transform(COMPONENT, join(realProjectRoot, 'src/App.tsrx'));
			expect(profileFiles(app?.code)).toEqual(new Set(['/src/App.tsrx']));

			const packageRoot = join(fixtureRoot, 'shared-ui');
			mkdirSync(join(packageRoot, 'src'), { recursive: true });
			writeFileSync(
				join(packageRoot, 'package.json'),
				JSON.stringify({ name: '@scope/ui', peerDependencies: { octane: '*' } }),
			);
			const packaged = compiler.transform(COMPONENT, join(packageRoot, 'src/Card.tsx'));
			expect(profileFiles(packaged?.code)).toEqual(
				new Set(['/@package/%40scope%2Fui/src/Card.tsx']),
			);
			const packagedHook = compiler.transform(HOOK, join(packageRoot, 'src/useCount.ts'));
			expect(profileFiles(packagedHook?.code)).toEqual(
				new Set(['/@package/%40scope%2Fui/src/useCount.ts']),
			);

			const externalRoot = join(fixtureRoot, 'unowned');
			mkdirSync(externalRoot);
			const external = compiler.transform(COMPONENT, join(externalRoot, 'Loose.tsrx'));
			expect(profileFiles(external?.code)).toEqual(new Set(['/@external/Loose.tsrx']));
		} finally {
			rmSync(fixtureRoot, { recursive: true, force: true });
		}
	});

	it('reports missing manifests and refreshes instance caches on invalidate', () => {
		const countHook = HOOK.replace(
			'return useState(0)',
			'const [count] = useState(0); return count',
		);
		const root = mkdtempSync(join(tmpdir(), 'octane-bundler-invalidate-'));
		try {
			writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', private: true }));
			const sourceDir = join(root, 'src/hooks');
			mkdirSync(sourceDir, { recursive: true });
			const id = join(sourceDir, 'useCount.ts');
			const compiler = createOctaneCompiler({ root });

			const first = compiler.transform(countHook, id);
			expect(first?.kind).toBe('slots');
			expect(first?.missingDependencies).toContain(join(sourceDir, 'package.json'));

			const sourceManifest = join(root, 'src/package.json');
			writeFileSync(
				sourceManifest,
				JSON.stringify({
					name: 'manual-hooks',
					dependencies: { octane: '*' },
					octane: { hookSlots: { manual: ['hooks'] } },
				}),
			);
			// Cached nearest-manifest decisions are stable until the bundler reports
			// a watched change.
			expect(compiler.transform(countHook, id)?.kind).toBe('slots');
			compiler.invalidate(id);
			expect(compiler.transform(countHook, id)?.kind).toBe('slots');
			compiler.invalidate(sourceManifest + '?watch=1#created');
			const refreshed = compiler.transform(countHook, id);
			expect(refreshed?.kind).toBe('slots');
			expect(refreshed?.dependencies).toContain(sourceManifest);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('discovers raw Octane packages with existing and missing dependency metadata', () => {
		const root = mkdtempSync(join(tmpdir(), 'octane-bundler-discovery-'));
		try {
			const projectManifest = join(root, 'package.json');
			writeFileSync(
				projectManifest,
				JSON.stringify({
					name: 'app',
					dependencies: {
						'@identity-sensitive/app-extension': '1.0.0',
						'raw-octane': '1.0.0',
					},
				}),
			);
			const packageRoot = join(root, 'node_modules/raw-octane');
			mkdirSync(packageRoot, { recursive: true });
			const packageManifest = join(packageRoot, 'package.json');
			writeFileSync(
				packageManifest,
				JSON.stringify({
					name: 'raw-octane',
					main: 'index.js',
					dependencies: {
						'@identity-sensitive/binding-extension': '1.0.0',
						'identity-sensitive-core': '1.0.0',
					},
					peerDependencies: { octane: '*' },
					optionalDependencies: { 'missing-child': '1.0.0' },
					octane: {
						vite: {
							optimizeDeps: {
								exclude: [
									'@identity-sensitive/*',
									'@identity-sensitive/*',
									'identity-sensitive-core',
									'identity-sensitive-core',
									'',
									' padded ',
									42,
								],
							},
						},
					},
				}),
			);
			writeFileSync(join(packageRoot, 'index.js'), 'export const value = 1;\n');

			const compiler = createOctaneCompiler({ root });
			const discovered = compiler.discoverSourceDependencies();
			const resolvedPackageRoot = realpathSync(packageRoot);
			expect(discovered.packages).toEqual(['raw-octane']);
			expect(discovered.viteOptimizeDepsExclusions).toEqual([
				'@identity-sensitive/app-extension',
				'@identity-sensitive/binding-extension',
				'identity-sensitive-core',
			]);
			expect(discovered.dependencies).toEqual(
				expect.arrayContaining([projectManifest, join(resolvedPackageRoot, 'package.json')]),
			);
			expect(discovered.missingDependencies).toContain(
				join(resolvedPackageRoot, 'node_modules/missing-child/package.json'),
			);
			expect(discovered.missingDependencies).toContain(
				join(realpathSync(root), 'node_modules/missing-child/package.json'),
			);

			writeFileSync(projectManifest, JSON.stringify({ name: 'app', private: true }));
			expect(compiler.discoverSourceDependencies().packages).toEqual(['raw-octane']);
			compiler.invalidate();
			expect(compiler.discoverSourceDependencies().packages).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('discovers a linked package reached through its symlink that marks itself Octane source', () => {
		const fixtureRoot = mkdtempSync(join(tmpdir(), 'octane-bundler-linked-discovery-'));
		try {
			const root = join(fixtureRoot, 'app');
			const modules = join(root, 'node_modules');
			mkdirSync(modules, { recursive: true });
			writeFileSync(
				join(root, 'package.json'),
				JSON.stringify({ name: 'app', dependencies: { 'linked-marked': 'link:../linked' } }),
			);

			// A prepack-only `require` condition makes `require.resolve` fail, so
			// discovery falls back to the manifest under the package's symlink path.
			const packageRoot = join(fixtureRoot, 'linked');
			mkdirSync(packageRoot, { recursive: true });
			writeFileSync(
				join(packageRoot, 'package.json'),
				JSON.stringify({
					name: 'linked-marked',
					exports: { '.': { require: './dist/index.cjs', default: './src/index.tsx' } },
					octane: { source: true },
				}),
			);
			symlinkSync(packageRoot, join(modules, 'linked-marked'), 'dir');

			expect(createOctaneCompiler({ root }).discoverSourceDependencies().packages).toContain(
				'linked-marked',
			);
		} finally {
			rmSync(fixtureRoot, { recursive: true, force: true });
		}
	});
});

describe('requireDirective ownership gate', () => {
	const REACT_TSX =
		"import * as React from 'react';\n" +
		'export function Host() {\n' +
		'  return <p className="host">{\'react\'}</p>;\n' +
		'}\n';

	it('owns project .tsrx by extension and .tsx/.ts/.js behind the pragma', () => {
		const compiler = createOctaneCompiler({
			root: resolve('/project'),
			requireDirective: true,
		});
		// A project .tsrx needs no marker at all: in an Octane pipeline nothing
		// else compiles the syntax, so the extension itself is the ownership.
		expect(compiler.transform(COMPONENT, '/project/src/Island.tsrx')?.kind).toBe('compile');
		// Octane-in-.tsx authoring opts in with the leading pragma.
		const octaneTsx = compiler.transform(
			"/** @jsxImportSource octane */\nexport function App() @{\n  <p>{'oct'}</p>\n}\n",
			'/project/src/App.tsx',
		);
		expect(octaneTsx?.kind).toBe('compile');
		// The line-comment pragma spelling TS also honors works the same.
		const lineTsx = compiler.transform(
			"// @jsxImportSource octane\nexport function App() @{\n  <p>{'line'}</p>\n}\n",
			'/project/src/LineApp.tsx',
		);
		expect(lineTsx?.kind).toBe('compile');
		// An unmarked project .tsx belongs to the host toolchain, untouched.
		expect(compiler.transform(REACT_TSX, '/project/src/Host.tsx')).toBeNull();
		// A plain project .ts opts into octane hook slotting with the same
		// pragma. TypeScript ignores the pragma in a JSX-less module, so
		// there it acts purely as the Octane ownership marker.
		const pragmaTs = compiler.transform(
			'/** @jsxImportSource octane */\n' + HOOK,
			'/project/src/useCount.ts',
		);
		expect(pragmaTs?.kind).toBe('slots');
	});

	it.each(['client', 'server'] as const)(
		'owns the Strong JSX type pragma in the %s pipeline',
		(environment) => {
			const compiler = createOctaneCompiler({ root: resolve('/project'), requireDirective: true });
			const pragma = '/** @jsxImportSource octane/strong */\n';
			// The pragma claims the `.tsx` module, which Strong then rejects.
			expect(() =>
				compiler.transform(
					pragma + "'use strong';\nexport function App() { return <div />; }",
					'/project/src/Strong.tsx',
					{ environment },
				),
			).toThrow(/OCTANE_STRONG_TSX_MODULE/);
			expect(
				compiler.transform(
					'// @jsxImportSource octane/strong\n' + HOOK,
					'/project/src/useCount.ts',
					{
						environment,
					},
				)?.kind,
			).toBe('slots');
			// The Strong pragma is explicit ownership for plain modules too: a
			// custom-hook-only module is slotted, and Strong hints are forwarded.
			const warnings: string[] = [];
			const hinting = createOctaneCompiler({
				root: resolve('/project'),
				requireDirective: true,
				warn: (message: string) => warnings.push(message),
			});
			const wrapped = hinting.transform(
				pragma +
					"import { useThing } from '@octanejs/thing';\nexport function useWrapped(x) { return useThing(x); }",
				'/project/src/useWrapped.ts',
				{ environment },
			);
			expect(wrapped?.kind).toBe('slots');
			expect(wrapped?.code).toContain('_$withSlot');
			const hinted = hinting.transform(
				pragma +
					"'use strong';\nimport { useEffect } from 'octane';\nexport function useLog(value: string) { useEffect(() => console.log(value), [value]); }",
				'/project/src/useLog.ts',
				{ environment },
			);
			expect(hinted).toMatchObject({
				kind: 'slots',
				diagnostics: [expect.objectContaining({ severity: 'hint' })],
			});
			expect(warnings.filter((message) => message.includes('/src/useLog.ts'))).toHaveLength(1);
			expect(warnings.find((message) => message.includes('/src/useLog.ts'))).toContain('hint:');
		},
	);

	it('does not let a foreign @jsxImportSource pragma claim a file', () => {
		const compiler = createOctaneCompiler({
			root: resolve('/project'),
			requireDirective: true,
		});
		// A React-owned .tsx declaring its own pragma behaves exactly like an
		// unmarked file: host toolchain, untouched.
		expect(
			compiler.transform('/** @jsxImportSource react */\n' + REACT_TSX, '/project/src/Host.tsx'),
		).toBeNull();
		expect(
			compiler.transform(
				'/** @jsxImportSource @emotion/react */\n' + REACT_TSX,
				'/project/src/Styled.tsx',
			),
		).toBeNull();
		// The pragma must be LEADING trivia — after the first statement it is
		// no longer TS's pragma position and claims nothing.
		expect(
			compiler.transform(
				"'use strict';\n/** @jsxImportSource octane */\n" + REACT_TSX,
				'/project/src/Late.tsx',
			),
		).toBeNull();
		// A .tsrx stays Octane's by extension regardless of any pragma.
		expect(
			compiler.transform('/** @jsxImportSource react */\n' + COMPONENT, '/project/src/Odd.tsrx')
				?.kind,
		).toBe('compile');
		// A foreign pragma on a plain .ts claims nothing either — the module
		// stays with the host toolchain, unslotted.
		expect(
			compiler.transform('/** @jsxImportSource react */\n' + HOOK, '/project/src/useReact.ts'),
		).toBeNull();
	});

	it("claims files whose pragma names a registered renderer's intrinsics module", () => {
		const compiler = createOctaneCompiler({
			root: resolve('/project'),
			requireDirective: true,
			renderers: {
				registry: {
					three: {
						module: '@octanejs/three/renderer',
						server: 'client-only',
						intrinsics: '@octanejs/three/intrinsics',
					},
				},
				rules: [{ include: '**/*.three.tsx', renderer: 'three' }],
			},
		});
		const scene =
			'/** @jsxImportSource @octanejs/three/intrinsics */\n' +
			'export function Scene() @{ <node /> }\n';
		const out = compiler.transform(scene, '/project/src/Scene.three.tsx');
		expect(out?.kind).toBe('compile');
		expect(out?.renderer).toMatchObject({ id: 'three' });
		// An UNREGISTERED intrinsics-looking module stays foreign: the .tsx is
		// unmarked and passes through to the host toolchain.
		expect(
			compiler.transform(
				'/** @jsxImportSource @octanejs/other/intrinsics */\n' + REACT_TSX,
				'/project/src/Other.tsx',
			),
		).toBeNull();
	});

	it('gates hook slotting and reports likely-forgotten pragmas once', () => {
		const warnings: string[] = [];
		const compiler = createOctaneCompiler({
			root: resolve('/project'),
			requireDirective: true,
			warn: (message: string) => warnings.push(message),
		});
		// An unmarked octane-importing project .ts stays with the host
		// toolchain: untouched, one diagnostic with the same add-the-pragma
		// guidance an unmarked .tsx gets.
		expect(compiler.transform(HOOK, '/project/src/useCount.ts')).toBeNull();
		expect(compiler.transform(HOOK, '/project/src/useCount.ts')).toBeNull();
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain('/src/useCount.ts');
		expect(warnings[0]).toContain('/** @jsxImportSource octane */');
		// The pragma turns slotting back on.
		const directed = compiler.transform(
			'/** @jsxImportSource octane */\n' + HOOK,
			'/project/src/useDirected.ts',
		);
		expect(directed?.kind).toBe('slots');
	});

	it('uses the manifest to route unmarked Octane package sources', () => {
		const root = mkdtempSync(join(tmpdir(), 'octane-ownership-manifest-'));
		try {
			writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', private: true }));
			const packageRoot = join(root, 'node_modules/raw-octane');
			mkdirSync(join(packageRoot, 'src'), { recursive: true });
			writeFileSync(
				join(packageRoot, 'package.json'),
				JSON.stringify({ name: 'raw-octane', peerDependencies: { octane: '*' } }),
			);
			const compiler = createOctaneCompiler({ root, requireDirective: true });
			// Installed packages made their Octane decision in their manifest —
			// no pragma required, exactly as without the gate.
			expect(
				compiler.transform(
					`export function App() { return <p>{'raw'}</p>; }`,
					join(packageRoot, 'src/App.tsx'),
				)?.kind,
			).toBe('compile');
			expect(compiler.transform(COMPONENT, join(packageRoot, 'src/Island.tsrx'))?.kind).toBe(
				'compile',
			);
			// Installed-package .ts hook modules keep their hook slotting with
			// no pragma — the manifest is the per-package decision.
			expect(compiler.transform(HOOK, join(packageRoot, 'src/useCount.ts'))?.kind).toBe('slots');
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each(['workspace', 'installed'])(
		'preserves explicit React JSX in a %s Octane package',
		(layout) => {
			const directory = mkdtempSync(join(tmpdir(), 'octane-ownership-mixed-package-'));
			try {
				const root = join(directory, 'app');
				const packageRoot =
					layout === 'workspace' ? join(directory, 'kit') : join(root, 'node_modules/kit');
				mkdirSync(packageRoot, { recursive: true });
				writeFileSync(
					join(packageRoot, 'package.json'),
					JSON.stringify({ name: 'kit', peerDependencies: { octane: '*' } }),
				);
				const source =
					'/** @jsxImportSource react */\n' +
					"import styles from './Host.module.css';\n" +
					'export function Host() { return <p className={styles.host}>React</p>; }\n';
				const reactFile = join(packageRoot, 'Host.tsx');
				writeFileSync(reactFile, source);
				const compiler = createOctaneCompiler({ root, requireDirective: true });
				expect(compiler.modulePackage(source, reactFile).compiled).toBe(false);
				expect(compiler.findCssModuleImportRequests(source, reactFile)).toEqual([]);
				for (const environment of ['client', 'server'] as const) {
					expect(compiler.transform(source, reactFile, { environment })?.kind ?? 'none').toBe(
						'none',
					);
					expect(
						compiler.transform(REACT_TSX, join(packageRoot, 'Unmarked.tsx'), { environment })?.kind,
					).toBe('compile');
					expect(
						compiler.transform(COMPONENT, join(packageRoot, 'Island.tsrx'), { environment })?.kind,
					).toBe('compile');
				}

				const legacy = createOctaneCompiler({ root });
				expect(legacy.transform(source, reactFile)?.kind).toBe('compile');
				expect(legacy.findCssModuleImportRequests(source, reactFile)).toContain(
					'./Host.module.css',
				);
				const clientOnly = createOctaneCompiler({
					root,
					requireDirective: true,
					renderers: {
						registry: { object: { module: '/src/object-renderer.js', server: 'client-only' } },
						rules: [{ include: '**/*.tsx', renderer: 'object' }],
					},
				});
				expect(clientOnly.clientReferenceForFile(reactFile)).toBeNull();
				expect(
					clientOnly.transform(source, reactFile, { environment: 'server' })?.kind ?? 'none',
				).toBe('none');
				const nativeFile = join(packageRoot, 'Unmarked.tsx');
				writeFileSync(nativeFile, REACT_TSX);
				const reference = clientOnly.clientReferenceForFile(nativeFile);
				expect(reference).toMatchObject({ renderer: 'object' });
				expect(
					clientOnly.transform(REACT_TSX, nativeFile, { environment: 'server' }),
				).toMatchObject({
					kind: 'client-only-stub',
					clientReference: reference,
				});

				const configured = createOctaneCompiler({
					root,
					requireDirective: true,
					renderers: {
						registry: {
							object: {
								module: '/src/object-renderer.js',
								server: 'client-only',
								intrinsics: 'react',
							},
						},
						rules: [{ include: '**/Host.tsx', renderer: 'object' }],
					},
				});
				expect(configured.clientReferenceForFile(reactFile)).toMatchObject({ renderer: 'object' });
				expect(configured.transform(source, reactFile, { environment: 'server' })?.kind).toBe(
					'client-only-stub',
				);
			} finally {
				rmSync(directory, { recursive: true, force: true });
			}
		},
	);

	it('lets exclude route .tsrx paths to another tsrx compiler', () => {
		// tsrx syntax can target other renderers (@tsrx/react); a project
		// routing part of its .tsrx through a different tsrx compiler lists
		// those paths in `exclude`, and Octane never claims them — no compile,
		// and NO conflict warning: extension ownership plus exclusion is the
		// intended routing pattern, not a contradiction.
		const warnings: string[] = [];
		const compiler = createOctaneCompiler({
			root: resolve('/project'),
			requireDirective: true,
			exclude: ['src/react-app/'],
			warn: (message: string) => warnings.push(message),
		});
		expect(compiler.transform(COMPONENT, '/project/src/react-app/View.tsrx')).toBeNull();
		expect(warnings).toHaveLength(0);
		// An explicit octane pragma in an excluded path IS a conflict, named
		// instead of resolving as a silent no-op.
		expect(
			compiler.transform(
				"/** @jsxImportSource octane */\nexport function App() @{ <p>{'x'}</p> }\n",
				'/project/src/react-app/Island.tsx',
			),
		).toBeNull();
		expect(warnings.some((message) => message.includes('/src/react-app/Island.tsx'))).toBe(true);
		expect(warnings.some((message) => message.includes('exclu'))).toBe(true);
		// The same conflict diagnostic covers the .ts/.js hook-slot exclusion.
		expect(
			compiler.transform(
				'/** @jsxImportSource octane */\n' + HOOK,
				'/project/src/react-app/util.ts',
			),
		).toBeNull();
		expect(warnings.some((message) => message.includes('/src/react-app/util.ts'))).toBe(true);
		// An UNMARKED excluded octane-importing .ts is a silent pass — no
		// ownership claim, nothing to conflict with.
		expect(compiler.transform(HOOK, '/project/src/react-app/plain.ts')).toBeNull();
		expect(warnings.some((message) => message.includes('/src/react-app/plain.ts'))).toBe(false);
		// Outside the excluded paths a project .tsrx compiles unconditionally.
		expect(compiler.transform(COMPONENT, '/project/src/islands/Fine.tsrx')?.kind).toBe('compile');
	});
});

describe('requireDirective and client-only classification', () => {
	it('classifies client references with the same ownership gate as transforms', () => {
		const root = mkdtempSync(join(tmpdir(), 'octane-ownership-client-only-'));
		try {
			writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', private: true }));
			mkdirSync(join(root, 'src/scenes'), { recursive: true });
			const reactScene =
				"import * as React from 'react';\nexport function Scene() { return <p/>; }\n";
			const octaneScene = '/** @jsxImportSource octane */\nexport function Scene() @{ <node /> }\n';
			const reactFile = join(root, 'src/scenes/ReactScene.tsx');
			const octaneFile = join(root, 'src/scenes/OctaneScene.tsx');
			writeFileSync(reactFile, reactScene);
			writeFileSync(octaneFile, octaneScene);
			const compiler = createOctaneCompiler({
				root,
				requireDirective: true,
				renderers: {
					registry: { object: { module: '/src/object-renderer.js', server: 'client-only' } },
					rules: [{ include: 'src/scenes/**', renderer: 'object' }],
				},
			});
			// An unmarked project module matched by a client-only renderer rule
			// is NOT Octane's: importers must not receive a client reference for
			// a module whose own transform passes through to the host toolchain.
			expect(compiler.clientReferenceForFile(reactFile)).toBeNull();
			const serverTransform = compiler.transform(reactScene, reactFile, {
				environment: 'server',
			});
			expect(serverTransform).toBeNull();
			// The pragma-marked module keeps full client-only behavior:
			// reference and server stub agree on identity.
			const reference = compiler.clientReferenceForFile(octaneFile);
			expect(reference).toMatchObject({ renderer: 'object' });
			const stub = compiler.transform(octaneScene, octaneFile, { environment: 'server' });
			expect(stub).toMatchObject({ kind: 'client-only-stub', clientReference: reference });
			// A project .tsrx is classified Octane's by extension alone.
			const tsrxScene = 'export function Scene() @{ <node /> }\n';
			const tsrxFile = join(root, 'src/scenes/ExtensionScene.tsrx');
			writeFileSync(tsrxFile, tsrxScene);
			expect(compiler.clientReferenceForFile(tsrxFile)).toMatchObject({ renderer: 'object' });
			// A host-owned .ts under the client-only include is not Octane's
			// either: classification and transform BOTH pass it through instead
			// of one throwing the narrow-the-rule config error.
			const hostUtil = 'export const scale = (value: number) => value * 2;\n';
			const hostUtilFile = join(root, 'src/scenes/util.ts');
			writeFileSync(hostUtilFile, hostUtil);
			expect(compiler.clientReferenceForFile(hostUtilFile)).toBeNull();
			expect(compiler.transform(hostUtil, hostUtilFile, { environment: 'server' })).toBeNull();
			expect(compiler.transform(hostUtil, hostUtilFile, { environment: 'client' })).toBeNull();

			const foreignRoot = join(root, 'node_modules/react-kit/src/scenes');
			mkdirSync(foreignRoot, { recursive: true });
			const foreignFile = join(foreignRoot, 'ReactScene.tsx');
			const foreignScene = '/** @jsxImportSource react */\n' + reactScene;
			writeFileSync(foreignFile, foreignScene);
			const includesForeignPackage = createOctaneCompiler({
				root,
				requireDirective: true,
				renderers: {
					registry: { object: { module: '/src/object-renderer.js', server: 'client-only' } },
					rules: [{ include: '**/src/scenes/**', renderer: 'object' }],
				},
			});
			for (const classify of [
				() => includesForeignPackage.clientReferenceForFile(foreignFile),
				() =>
					includesForeignPackage.transform(foreignScene, foreignFile, { environment: 'server' }),
			]) {
				expect(classify).toThrow(
					expect.objectContaining({ code: 'OCTANE_CLIENT_ONLY_SOURCE_UNSUPPORTED' }),
				);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
