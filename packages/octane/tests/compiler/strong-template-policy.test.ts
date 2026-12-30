import { describe, expect, it } from 'vitest';
import { collectDiagnostics, compile } from 'octane/compiler';
import { slotHooks } from '../../src/compiler/slot-hooks.js';
import { compileToVolarMappings } from '../../src/compiler/volar.js';

const strong = (source: string) => `"use strong";\n${source}`;

describe('Strong template authoring checks', () => {
	const rendererScope = 'OCTANE_STRONG_RENDERER_SCOPE';
	it.each([
		['export function App(props, scope) @{ <p /> }', 'scope'],
		...[
			'flag ? Child : Other',
			'memo(flag ? Child : Other)',
			'lazy(async () => Child)',
			'lazy(() => Promise.resolve({ default: Child, label: 1 }))',
		].map((init) => [
			`import { memo, lazy } from 'octane'; function Child(p, scope) { return null; }
			function Other() { return null; } const View = ${init}; export function App() @{ <View /> }`,
			'scope',
		]),
		['function Child(p, scope) { return null; } export function App() @{ <Child /> }', 'scope'],
		['export function App() @{ const read = () => arguments[0]; <p /> }', 'arguments'],
		['export const App = (props, ...tail) => @{ <p /> }', '...tail'],
		['export default function App(...args) { return <p />; }', '...args'],
		['export function App(props) @{ const scope = arguments[1]; <p /> }', 'arguments'],
		['export function App(props = arguments[1]) @{ <p /> }', 'arguments'],
		['export const App = () => @{ <button onClick={() => read(arguments)} /> }', 'arguments'],
		['export function App() @{ <button onClick={() => read(this)} /> }', 'this'],
		['export function App() @{ <button onClick={function () { read(__s); }} /> }', '__s'],
		['export function App() @{ <__block.View /> }', '__block'],
		['export function App() @{ <this.View /> }', 'this'],
		['export function App(__s) @{ <p /> }', '__s'],
		['export function App() @{ const __extra = 0; <p /> }', '__extra'],
		['export function App() @{ <button onClick={() => read({__extra})} /> }', '__extra'],
		['export function App() @{ <button onClick={function () { eval("__s"); }} /> }', 'eval'],
	])('rejects renderer inputs in %s', (source, span) => {
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(source, 'App.tsrx', { mode, strong: true })).toThrow(rendererScope);
		}
		const authored = strong(source);
		const findings = compileToVolarMappings(authored, 'App.tsrx').diagnostics.filter(
			({ code }) => code === rendererScope,
		);
		expect(findings).toHaveLength(1);
		expect(authored.slice(findings[0]!.start.offset, findings[0]!.end.offset)).toBe(span);
	});
	it('an erased declaration cannot hide direct eval', () => {
		const source =
			'declare const eval: Function; export function App() @{ <button onClick={() => eval("__s")} /> }';
		for (const mode of ['client', 'server'] as const)
			expect(() => compile(source, 'App.tsrx', { mode, strong: true })).toThrow(rendererScope);
	});
	it('keeps props rest, typed receivers, helpers, hooks and handler-owned arguments', () => {
		const source = strong(`
			import { lazy } from 'octane';
			function load(...args) { return import('./other'); }
			const Other = lazy(load);
			function join(a, ...b) { return arguments[0] + b.length; }
			function useLabel(a, b) { return <span title={join(a, b)} />; }
			export function App(this: void, { __s: label, ...rest }) @{
				const _value = useLabel(label, rest.arguments);
				<button onClick={function (event) { rest.eval(this, arguments[0], event); }}>{_value}</button>
			}
		`);
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(source, 'App.tsrx', { mode })).not.toThrow();
		}
	});
	it.each(['tsx', 'jsx'])(
		'rejects a %s module that the directive or global Strong opt-in reaches',
		(extension) => {
			const filename = `App.${extension}`;
			const source = `export function App({ items }) { return <ul>{items.map(item => <li key={item.id}>{item.name}</li>)}</ul>; }`;
			for (const mode of ['client', 'server'] as const) {
				expect(() => compile(source, filename, { mode })).not.toThrow();
				expect(() => compile(strong(source), filename, { mode })).toThrow(
					`${filename}:1:1: [OCTANE_STRONG_TSX_MODULE]`,
				);
				expect(() => compile(source, filename, { mode, strong: true })).toThrow(
					`${filename}:1:1: [OCTANE_STRONG_TSX_MODULE]`,
				);
			}
			const [diagnostic, ...rest] = compileToVolarMappings(strong(source), filename).diagnostics;
			expect(rest).toEqual([]);
			expect(diagnostic).toMatchObject({ code: 'OCTANE_STRONG_TSX_MODULE', severity: 'error' });
			expect(strong(source).slice(diagnostic!.start.offset, diagnostic!.end.offset)).toBe(
				'"use strong"',
			);
		},
	);
	it.each(['tsx', 'jsx'])('lists the other Strong findings of a %s module', (extension) => {
		const source = `import { createElement, useRef } from 'octane';
export function App() { const ref = useRef(0); return <p>{ref.current}</p>; }`;
		const { diagnostics, error } = collectDiagnostics(source, `App.${extension}`, {
			strong: true,
		});
		expect(error).toBe(null);
		expect(diagnostics.map(({ code }) => code)).toEqual([
			'OCTANE_STRONG_TSX_MODULE',
			'OCTANE_STRONG_RENDER_REF_READ',
			'OCTANE_STRONG_ELEMENT_API',
		]);
	});
	it.each([
		['inline JSX', 'props.items.map(item => <li>{item.name as string}</li>)'],
		['computed map', 'props.items["map"](item => <li />)'],
		['conditional output', 'props.items.map(item => item.show ? <li /> : null)'],
		[
			'selected literal branch',
			'props.items.map(item => true ? <li title={item.read()} /> : item)',
		],
		['block return', 'props.items.map(item => { return <li />; })'],
		['fragment output', 'props.items.map(item => <><li /></>)'],
	])('rejects .map returning %s', (_label, expression) => {
		const source = `export function App(props) @{ <ul>{${expression}}</ul> }`;
		expect(() => compile(source, 'App.tsrx')).not.toThrow();
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(strong(source), 'App.tsrx', { mode })).toThrow('OCTANE_STRONG_MAP_JSX');
		}
	});
	it.each(['false ? <li title={item.read()} /> : item', '(true as boolean) ? item : <li />'])(
		'allows a data mapper when its literal conditional cannot return JSX',
		(expression) => {
			const source = strong(`export function App(props) @{
				const values = props.items.map(item => ${expression});
				<p>{values.length as string}</p>
			}`);
			for (const mode of ['client', 'server'] as const)
				expect(() => compile(source, 'App.tsrx', { mode })).not.toThrow();
		},
	);
	it('resolves a named JSX mapper and its alias', () => {
		const source = `export function App(props) @{
			const renderItem = item => <li>{item.name as string}</li>;
			const render = renderItem;
			<ul>{props.items.map(render)}</ul>
		}`;
		expect(() => compile(strong(source), 'App.tsrx')).toThrow('OCTANE_STRONG_MAP_JSX');
	});
	it('allows data mapping, unused nested JSX functions, and keyed @for', () => {
		const source = `export function App(props) @{
			const values = props.items.map(item => item.id);
			const flags = props.items.map(item => { const component = () => <li />; return item.show; });
			<ul>@for (const item of props.items; index position; key item.id) { <li>{position as string}</li> }</ul>
		}`;
		expect(() => compile(strong(source), 'App.tsrx')).not.toThrow();
	});
	it.each([
		'position',
		'position + 1',
		'`row-${position}`',
		'item.id + position',
		'String(position)',
		'position.toString()',
	])('rejects index key %s', (key) => {
		const source = `export function App(props) @{ <ul>@for (const item of props.items; index position; key ${key}) { <li /> }</ul> }`;
		expect(() => compile(source, 'App.tsrx')).not.toThrow();
		expect(() => compile(strong(source), 'App.tsrx')).toThrow('OCTANE_STRONG_INDEX_KEY');
	});
	it.each(['position', 'item.id + position'])(
		'rejects index key %s written on the row root',
		(key) => {
			const source = `export function App(props) @{ <ul>@for (const item of props.items; index position) { <li key={${key}} /> }</ul> }`;
			expect(() => compile(source, 'App.tsrx')).not.toThrow();
			expect(() => compile(strong(source), 'App.tsrx')).toThrow('OCTANE_STRONG_INDEX_KEY');
		},
	);
	it('allows an item identity written on the row root', () => {
		const source = `export function App(props) @{ <ul>@for (const item of props.items; index position) { <li key={item.id}>{position as string}</li> }</ul> }`;
		expect(() => compile(strong(source), 'App.tsrx')).not.toThrow();
	});
	it('distinguishes an item property from the index binding', () => {
		const source = `export function App(props) @{ <ul>@for (const item of props.items; index index; key item.index) { <li /> }</ul> }`;
		expect(() => compile(strong(source), 'App.tsrx')).not.toThrow();
	});
	it.each(['props.items[position].id', 'props.items[position]["id"]', 'props.ids[position]'])(
		'allows an item identity retrieved by index: %s',
		(key) => {
			const source = strong(
				`export function App(props) @{ <ul>@for (const item of props.items; index position; key ${key}) { <li /> }</ul> }`,
			);
			for (const mode of ['client', 'server'] as const)
				expect(() => compile(source, 'App.tsrx', { mode })).not.toThrow();
			expect(compileToVolarMappings(source, 'App.tsrx').diagnostics).toEqual([]);
		},
	);
	it.each(['item ? ref.current : null', 'item && ref.current'])(
		'checks code in an @for row that runs only for some items: %s',
		(expression) => {
			const source = strong(
				`import { useRef } from 'octane'; export function App(props) @{ const ref = useRef(0); <ul>@for (const item of props.items; key item) { <li>{${expression}}</li> }</ul> }`,
			);
			expect(
				compileToVolarMappings(source, 'App.tsrx').diagnostics.map(({ code }) => code),
			).toEqual(['OCTANE_STRONG_RENDER_REF_READ']);
		},
	);
	const singleItemApp = (loop: string, setup = '', module = '') =>
		`${module} export function App(props) @{ ${setup} <ul>${loop}</ul> }`;
	it.each([
		[
			'a literal keyed by its item',
			singleItemApp('@for (const item of [props.value]; key item) { <li /> }'),
		],
		[
			'a literal with a constant key',
			singleItemApp(`@for (const { id } of [props.value]; key 'row') { <li>{id as string}</li> }`),
		],
		[
			'a literal with a row-root key',
			singleItemApp('@for (const item of ([props.value] as const)) { <li key={item} /> }'),
		],
		[
			'a local alias',
			singleItemApp('@for (const item of one; key item) { <li /> }', 'const one = [props.value];'),
		],
		[
			'a module alias',
			singleItemApp('@for (const item of ONE; key item) { <li /> }', '', `const ONE = ['row'];`),
		],
	])('rejects a single-item @for over %s', (_label, source) => {
		expect(() => compile(source, 'App.tsrx')).not.toThrow();
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(strong(source), 'App.tsrx', { mode })).toThrow(
				'OCTANE_STRONG_SINGLE_ITEM_FOR',
			);
		}
		expect(compileToVolarMappings(strong(source), 'App.tsrx').diagnostics).toEqual([
			expect.objectContaining({ code: 'OCTANE_STRONG_SINGLE_ITEM_FOR', severity: 'error' }),
		]);
	});
	it.each([
		[
			'several items',
			singleItemApp('@for (const item of [props.a, props.b]; key item) { <li /> }'),
		],
		['a spread', singleItemApp('@for (const item of [...props.items]; key item) { <li /> }')],
		[
			'an alias that grows',
			singleItemApp(
				'@for (const item of one; key item) { <li /> }',
				'const one = [props.a]; one.push(props.b);',
			),
		],
		[
			'a shadowed alias',
			singleItemApp(
				'@for (const item of one; key item) { <li /> }',
				'const one = props.items;',
				`const one = ['row'];`,
			),
		],
	])('allows @for over %s', (_label, source) => {
		for (const mode of ['client', 'server'] as const)
			expect(() => compile(strong(source), 'App.tsrx', { mode })).not.toThrow();
		expect(compileToVolarMappings(strong(source), 'App.tsrx').diagnostics).toEqual([]);
	});
	const rowApp = (row: string, setup = '', module = '') =>
		`${module} export function App(props) @{ ${setup} <ul>@for (const item of props.items; key item.id) { ${row} }</ul> }`;
	it.each([
		['a string literal', rowApp('<li><input id="qty" /></li>'), 'id="qty"'],
		['a literal expression', rowApp(`<li id={'qty'} />`), `id={'qty'}`],
		['a template literal', rowApp('<li id={`qty`} />'), 'id={`qty`}'],
		['a row const', rowApp(`const id = 'qty'; <li id={id} />`), 'id={id}'],
		['a component const', rowApp('<li id={id} />', `const id = 'qty';`), 'id={id}'],
		['a module const', rowApp('<li id={ID} />', '', `const ID = 'qty';`), 'id={ID}'],
		['a spread before the id', rowApp('<li {...item.props} id="qty" />'), 'id="qty"'],
		['a fragment', rowApp('<><li /><li id="qty" /></>'), 'id="qty"'],
		['a nested block', rowApp('<li>@{ const x = item.x; <p id="qty">{x}</p> }</li>'), 'id="qty"'],
		['a @try body', rowApp('<li>@try { <p id="qty" /> } @catch { <p /> }</li>'), 'id="qty"'],
		[
			'markup passed to a component',
			rowApp('<Card><p id="qty" /></Card>', '', `import { Card } from './card';`),
			'id="qty"',
		],
		[
			'a loop inside a condition',
			rowApp(
				'<li>@if (item.open) { <ul>@for (const tag of item.tags; key tag) { <li id="qty" /> }</ul> }</li>',
			),
			'id="qty"',
		],
		[
			'a row whose setup has its own loop and callback',
			rowApp(
				`let total = 0; for (const n of item.ns) { if (n < 0) continue; total += n; } const f = () => { return; }; <li id="qty" onClick={f}>{total as string}</li>`,
			),
			'id="qty"',
		],
	])('rejects a static id in an @for row: %s', (_label, source, reported) => {
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(source, 'App.tsrx', { mode })).not.toThrow();
			expect(() => compile(strong(source), 'App.tsrx', { mode })).toThrow(
				'OCTANE_STRONG_FOR_STATIC_ID',
			);
		}
		const { diagnostics } = compileToVolarMappings(strong(source), 'App.tsrx');
		expect(diagnostics).toEqual([
			expect.objectContaining({ code: 'OCTANE_STRONG_FOR_STATIC_ID', severity: 'error' }),
		]);
		expect(strong(source).slice(diagnostics[0]!.start.offset, diagnostics[0]!.end.offset)).toBe(
			reported,
		);
	});
	it.each([
		['an id from the item', rowApp('<li id={item.id} />')],
		['an id derived from the item', rowApp('<li id={`qty-${item.id}`} />')],
		[
			'an id derived from a primitive item',
			rowApp(`<li id={'tab-' + item} />`).replace('key item.id', 'key item'),
		],
		[
			'useId in the row',
			rowApp('const id = useId(); <li id={id} />', '', `import { useId } from 'octane';`),
		],
		[
			'a row binding that shadows a const',
			rowApp('const id = item.id; <li id={id} />', `const id = 'qty';`),
		],
		['a reassigned let', rowApp(`let id = 'a'; if (item.wide) id = 'b'; <li id={id} />`)],
		['an empty id', rowApp('<li id="" />')],
		['a spread that can replace the id', rowApp('<li id="qty" {...item.props} />')],
		['a component prop', rowApp('<Field id="qty" />', '', `import { Field } from './field';`)],
		['an element outside the loop', rowApp('<li />').replace('<ul>', '<ul id="list">')],
		['the @empty arm', rowApp('<li /> } @empty { <li id="none" />')],
		// Only one row may render these.
		['an @if arm', rowApp('<li>@if (item.id === props.open) { <p id="editor" /> }</li>')],
		[
			'a @switch arm',
			rowApp(`<li>@switch (item.kind) { @case 'editor': { <p id="editor" /> } }</li>`),
		],
		['a @catch arm', rowApp('<li>@try { <p /> } @catch { <p id="failed" /> }</li>')],
		['a conditional expression', rowApp('<li>{item.open ? <p id="editor" /> : null}</li>')],
		[
			'a row that can end early',
			rowApp('if (item.id !== props.open) continue; <li id="editor" />'),
		],
		[
			'a render callback',
			rowApp(
				'<Dialog body={() => @{ <p id="editor" /> }} />',
				'',
				`import { Dialog } from './dialog';`,
			),
		],
		// Octane renders one of each for the whole page.
		['a shared script', rowApp('<li><script id="lib" async src="/a.js" /></li>')],
		[
			'a shared stylesheet',
			rowApp('<li><link id="css" rel="stylesheet" href="/a.css" precedence="default" /></li>'),
		],
		// A <template> element's content is its own tree, such as a shadow root.
		['a <template>', rowApp('<li><template shadowrootmode="open"><p id="qty" /></template></li>')],
	])('allows %s', (_label, source) => {
		for (const mode of ['client', 'server'] as const)
			expect(() => compile(strong(source), 'App.tsrx', { mode })).not.toThrow();
		expect(compileToVolarMappings(strong(source), 'App.tsrx').diagnostics).toEqual([]);
	});
	it('leaves a static id on an object renderer element in an @for row alone', () => {
		const source = strong(
			'export function App(props) @{ <group>@for (const item of props.items; key item.id) { <object id="qty" /> }</group> }',
		);
		const renderers = {
			registry: { object: { module: '@fixture/object', intrinsics: '@fixture/intrinsics' } },
			rules: [{ include: '**/*.object.tsrx', renderer: 'object' }],
		};
		expect(compileToVolarMappings(source, 'App.object.tsrx', { renderers }).diagnostics).toEqual(
			[],
		);
		expect(
			compileToVolarMappings(source, 'App.tsrx', { renderers }).diagnostics.map(({ code }) => code),
		).toEqual(['OCTANE_STRONG_FOR_STATIC_ID']);
	});
	it.each([
		['literal', '', '[props.value]'],
		['alias', 'const one = [props.value];', 'one'],
	])('reports only the loop for a static id in a single-item %s', (_label, setup, iterable) => {
		const source = strong(
			`export function App(props) @{ ${setup} <ul>@for (const item of ${iterable}; key item) { <li id="qty" /> }</ul> }`,
		);
		expect(compileToVolarMappings(source, 'App.tsrx').diagnostics.map(({ code }) => code)).toEqual([
			'OCTANE_STRONG_SINGLE_ITEM_FOR',
		]);
	});
	it.each(['suppressHydrationWarning', 'suppressNativeChangeWarning'])(
		'rejects intrinsic %s including false and object spreads',
		(prop) => {
			for (const attribute of [prop, `${prop}={false}`, `{...{ ${prop}: true }}`]) {
				const source = `export function App() @{ <div ${attribute} /> }`;
				expect(() => compile(source, 'App.tsrx')).not.toThrow();
				expect(() => compile(strong(source), 'App.tsrx')).toThrow('OCTANE_STRONG_SUPPRESSION_PROP');
			}
		},
	);
	it('preserves custom component suppression-named props', () => {
		const source = `import { Widget } from './widget'; export function App() @{ <Widget suppressHydrationWarning suppressNativeChangeWarning /> }`;
		expect(() => compile(strong(source), 'App.tsrx')).not.toThrow();
	});
	it.each(['<input onChange={() => {}} />', '<textarea onChangeCapture={() => {}} />'])(
		'promotes native text change warning for %s',
		(host) => {
			const source = `export function App() @{ ${host} }`;
			expect(compile(source, 'App.tsrx').diagnostics).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ code: 'OCTANE_NATIVE_TEXT_ONCHANGE', severity: 'warning' }),
				]),
			);
			for (const mode of ['client', 'server'] as const) {
				expect(() => compile(strong(source), 'App.tsrx', { mode })).toThrow(
					'OCTANE_NATIVE_TEXT_ONCHANGE',
				);
			}
			const result = compileToVolarMappings(strong(source), 'App.tsrx');
			expect(result.diagnostics).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ code: 'OCTANE_NATIVE_TEXT_ONCHANGE', severity: 'error' }),
				]),
			);
		},
	);
	it.each([
		'<input type="checkbox" onChange={() => {}} />',
		'<select onChange={() => {}} />',
		'<input onInput={() => {}} />',
		'<input readOnly onChange={() => {}} />',
	])('allows native event semantics for %s', (host) => {
		expect(() => compile(strong(`export function App() @{ ${host} }`), 'App.tsrx')).not.toThrow();
	});
	it.each(['unstable_batchedUpdates', 'StrictMode'])(
		'rejects compatibility import %s even when aliased or unused',
		(name) => {
			const source = `import { ${name} as compat } from 'octane'; export function App() @{ <div /> }`;
			expect(() => compile(source, 'App.tsrx')).not.toThrow();
			expect(() => compile(strong(source), 'App.tsrx')).toThrow('OCTANE_STRONG_COMPAT_IMPORT');
			expect(() => slotHooks(strong(source), 'App.tsrx')).toThrow('OCTANE_STRONG_COMPAT_IMPORT');
		},
	);
	it('rejects namespace compatibility access and preserves unrelated names', () => {
		const bad = `import * as Octane from 'octane'; const batch = Octane['unstable_batchedUpdates']; export function App() @{ <div /> }`;
		expect(() => compile(strong(bad), 'App.tsrx')).toThrow('OCTANE_STRONG_COMPAT_IMPORT');
		const good = `import { unstable_batchedUpdates } from './adapter'; import * as Octane from 'octane'; function helper(Octane) { return Octane.unstable_batchedUpdates; } export function App() @{ <div /> }`;
		expect(() => compile(strong(good), 'App.tsrx')).not.toThrow();
	});
	it.each([
		`import { unstable_batchedUpdates as batch } from 'octane/server';`,
		`import * as Octane from 'octane/server'; const batch = Octane.unstable_batchedUpdates;`,
		`import * as Octane from 'octane/server'; const { StrictMode } = Octane;`,
	])('recognizes compatibility APIs from the server entrypoint', (imports) => {
		const source = `${imports} export function App() { return <div />; }`;
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(source, 'App.tsrx', { mode })).not.toThrow();
			expect(() => compile(source, 'App.tsrx', { mode, strong: true })).toThrow(
				'OCTANE_STRONG_COMPAT_IMPORT',
			);
		}
	});
	it.each([
		`import { createElement as h } from 'octane';`,
		String.raw`import { create\u0045lement as h } from 'octane';`,
		String.raw`import * as Octane from 'octane'; const h = Octane['create\u0045lement'];`,
		String.raw`import * as Octane from 'octane'; const h = Octane['creat\eElement'];`,
		`import { Children } from 'octane/server';`,
		`import * as Octane from 'octane'; const clone = Octane['cloneElement'];`,
		`import * as Octane from 'octane'; const { isValidElement } = Octane;`,
		`import { descriptorChildren } from 'octane';`,
		`import { jsx } from 'octane/jsx-runtime';`,
		`import { Fragment } from 'octane/strong/jsx-dev-runtime';`,
	])('rejects element descriptor APIs: %s', (imports) => {
		const template = `${imports} export function App() @{ <div /> }`;
		expect(() => compile(template, 'App.tsrx')).not.toThrow();
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(strong(template), 'App.tsrx', { mode })).toThrow(
				'OCTANE_STRONG_ELEMENT_API',
			);
		}
		expect(compileToVolarMappings(strong(template), 'App.tsrx').diagnostics).toEqual([
			expect.objectContaining({ code: 'OCTANE_STRONG_ELEMENT_API', severity: 'error' }),
		]);
		expect(() => slotHooks(strong(`${imports} export const value = 1;`), 'values.ts')).toThrow(
			'OCTANE_STRONG_ELEMENT_API',
		);
	});
	it.each([
		`import type { ElementDescriptor } from 'octane'; import { type Children } from 'octane';`,
		`import type { jsx } from 'octane/jsx-runtime';`,
		`import { Fragment } from 'octane'; import { createElement } from './adapter';`,
		`import * as Octane from 'octane'; function helper(Octane) { return Octane.createElement; }`,
	])('preserves type-only, non-descriptor, and shadowed element names: %s', (imports) => {
		const source = strong(`${imports} export function App() @{ <div /> }`);
		for (const mode of ['client', 'server'] as const)
			expect(() => compile(source, 'App.tsrx', { mode })).not.toThrow();
		expect(compileToVolarMappings(source, 'App.tsrx').diagnostics).toEqual([]);
	});
	it('reuses the parsed module for renderer regions in editor analysis', () => {
		// The tolerant editor parser accepts shapes a second strict parse rejects;
		// region analysis must report diagnostics for them rather than throw.
		for (const source of [
			`export function App(props) @{
  const h0 = () => {};
  <div>@{ <button onClick={h0}>first</button><button onClick={h0}>last</button> }</div>
}`,
			`import { useState } from 'octane';
export function App(props) @{
  const [count] = useState(0);
  <div>@{
    if (props.ready) { var count = 1; }
    <span>{count as string}</span>
  }</div>
}`,
		]) {
			expect(() => compileToVolarMappings(strong(source), 'App.tsrx')).not.toThrow();
		}
	});
	it('shares adopted renderer regions across HTML, suppression, and native editor checks', () => {
		const source = strong(`import { Canvas, Html } from '@scene/bridge';
export function App() @{ <main>@{
  <button />
  <Canvas><group>
    <input onChange={() => {}} />
    <div suppressHydrationWarning />
    <div dangerouslySetInnerHTML={{ __html: 'object prop' }} />
    <Html><section>
      <input onChange={() => {}} />
      <div suppressHydrationWarning />
      <div dangerouslySetInnerHTML={{ __html: 'raw DOM' }} />
    </section></Html>
  </group></Canvas>
}</main> }`);
		const result = compileToVolarMappings(source, 'App.tsrx', {
			renderers: {
				registry: { object: 'octane/universal' },
				boundaries: {
					'@scene/bridge': {
						Canvas: { ownerRenderer: 'dom', childRenderer: 'object', prop: 'children' },
						Html: { ownerRenderer: 'object', childRenderer: 'dom', prop: 'children' },
					},
				},
			},
		});
		expect(result.diagnostics.map(({ code }) => code).sort()).toEqual([
			'OCTANE_NATIVE_TEXT_ONCHANGE',
			'OCTANE_STRONG_SUPPRESSION_PROP',
			'OCTANE_STRONG_UNTRUSTED_HTML',
		]);
		for (const diagnostic of result.diagnostics) {
			expect(diagnostic.severity).toBe('error');
			expect(diagnostic.start.offset).toBeGreaterThan(source.indexOf('<Html>'));
		}
	});
	it('provides source locations for editor errors and supports strong:true', () => {
		const source = `export function App(props) @{ <ul>{props.items.map(item => <li />)}</ul> }`;
		expect(() => compile(source, 'App.tsrx', { strong: true })).toThrow('OCTANE_STRONG_MAP_JSX');
		const authored = strong(source);
		const diagnostic = compileToVolarMappings(authored, 'App.tsrx').diagnostics.find(
			(item) => item.code === 'OCTANE_STRONG_MAP_JSX',
		);
		expect(diagnostic).toMatchObject({ severity: 'error', start: { line: 2 } });
		expect(authored.slice(diagnostic!.start.offset, diagnostic!.end.offset)).toContain('.map');
	});
});

describe('Strong template policy lexical boundaries', () => {
	it.each([
		`import * as Octane from 'octane'; export function App() { return <Octane.StrictMode><div /></Octane.StrictMode>; }`,
		`import * as Octane from 'octane'; const { unstable_batchedUpdates: batch } = Octane; export function App() { return <div />; }`,
		`import * as Octane from 'octane'; export function App() { const { ['StrictMode']: Boundary } = Octane; return <Boundary><div /></Boundary>; }`,
	])('rejects namespace compatibility JSX and destructuring', (source) => {
		expect(() => compile(source, 'App.tsrx')).not.toThrow();
		expect(() => compile(strong(source), 'App.tsrx')).toThrow('OCTANE_STRONG_COMPAT_IMPORT');
	});

	it('respects shadowed namespaces in JSX and destructuring', () => {
		const source = `import * as Octane from 'octane'; export function App(Octane) { const { StrictMode } = Octane; return <Octane.StrictMode><StrictMode /></Octane.StrictMode>; }`;
		expect(() => compile(strong(source), 'App.tsrx')).not.toThrow();
	});

	it.each([
		`item => { const node = <li />; return node; }`,
		`item => { const node = <li />; const alias = node; return item.show ? alias : null; }`,
		`item => { { const node = <li />; return node; } }`,
	])('rejects a JSX mapper returning a local constant alias', (mapper) => {
		const source = `export function App(props) { return <ul>{props.items.map(${mapper})}</ul>; }`;
		expect(() => compile(strong(source), 'App.tsrx')).toThrow('OCTANE_STRONG_MAP_JSX');
	});

	it.each([
		`item => { const node = <li />; { const node = item.id; return node; } }`,
		`item => { const node = <li />; return item.id; }`,
		`item => { const first = second; const second = first; return first; }`,
	])('preserves non-JSX returns and bounded cyclic aliases', (mapper) => {
		const source = `export function App(props) { return <ul>{props.items.map(${mapper})}</ul>; }`;
		expect(() => compile(strong(source), 'App.tsrx')).not.toThrow();
	});
});

describe('Strong nested component definitions during render', () => {
	it.each([
		[
			'function declaration template component',
			`export function Parent({ name }: { name: string }) @{
  function Child() @{ <span>{name as string}</span> }
  <div><Child /></div>
}`,
		],
		[
			'arrow component expression',
			`export function Parent({ name }: { name: string }) @{
  const Child = () => <span>{name as string}</span>;
  <div><Child /></div>
}`,
		],
		[
			'aliased nested component',
			`export function Parent({ name }: { name: string }) @{
  const Child = () => <span>{name as string}</span>;
  const Tag = Child;
  <div><Tag /></div>
}`,
		],
		[
			'memo-wrapped component created during render',
			`import { memo } from 'octane';
export function Parent({ name }: { name: string }) @{
  const Child = memo(() => <span>{name as string}</span>);
  <div><Child /></div>
}`,
		],
		[
			'nested component inside an @if arm',
			`export function Parent({ show, name }: { show: boolean; name: string }) @{
  <div>
    @if (show) {
      const Child = () => <span>{name as string}</span>;
      <Child />
    }
  </div>
}`,
		],
		[
			'component defined inside a nested render helper',
			`export function Parent({ name }: { name: string }) @{
  function renderSection() {
    function Child() @{ <span>{name as string}</span> }
    return <Child />;
  }
  <div>{renderSection()}</div>
}`,
		],
		[
			'memo wrapper defined inside a nested render helper',
			`import { memo } from 'octane';
export function Parent({ name }: { name: string }) @{
  function renderSection() {
    const Child = memo(() => <span>{name as string}</span>);
    return <Child />;
  }
  <div>{renderSection()}</div>
}`,
		],
	])('rejects %s rendered as <Child />', (_label, source) => {
		expect(() => compile(source, 'Parent.tsrx')).not.toThrow();
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(strong(source), 'Parent.tsrx', { mode })).toThrow(
				'OCTANE_STRONG_NESTED_COMPONENT',
			);
		}
		const diagnostic = compileToVolarMappings(strong(source), 'Parent.tsrx').diagnostics.find(
			(item) => item.code === 'OCTANE_STRONG_NESTED_COMPONENT',
		);
		expect(diagnostic).toMatchObject({ severity: 'error' });
		expect(diagnostic?.message).toContain('Move `');
	});

	it('allows module-scope components, prop components, factory components, and local helpers', () => {
		const validCases = [
			// Module-level component with props.
			`function Child({ name }: { name: string }) @{ <span>{name as string}</span> }
export function Parent({ name }: { name: string }) @{ <div><Child name={name} /></div> }`,
			// Local helper called as a function (not rendered as <Helper />).
			`export function Parent({ name }: { name: string }) @{
  function formatName() { return name.toUpperCase(); }
  const renderBadge = () => <span>{formatName() as string}</span>;
  <div>{renderBadge()}</div>
}`,
			// Component passed as a prop.
			`export function Parent({ Child }: { Child: () => any }) @{ <div><Child /></div> }`,
			// Component created in an outer factory outside render.
			`function makePair() {
  function Inner() @{ <span>stable</span> }
  return function Outer() @{ <div><Inner /></div> };
}
export const Pair = makePair();`,
			// Component defined and rendered only inside an event handler (not during render).
			`export function Parent({ show }: { show: (view: any) => void }) @{
  <button onClick={() => {
    const Modal = () => <span>dialog</span>;
    show(<Modal />);
  }}>Open</button>
}`,
		];
		for (const source of validCases) {
			expect(() => compile(strong(source), 'Parent.tsrx')).not.toThrow();
			expect(compileToVolarMappings(strong(source), 'Parent.tsrx').diagnostics).toEqual([]);
		}
	});
});

describe('Strong JS try/catch around JSX during render', () => {
	it.each([
		[
			'returning a component element inside try/catch',
			`function Child({ data }: { data: string }) @{ <p>{data as string}</p> }
export function App({ data }: { data: string }) {
  try {
    return <Child data={data} />;
  } catch {
    return <p>Error</p>;
  }
}`,
		],
		[
			'assigning JSX inside try/catch in a .tsrx template',
			`function Child({ data }: { data: string }) @{ <p>{data as string}</p> }
export function App({ data }: { data: string }) @{
  let view: any;
  try {
    view = <Child data={data} />;
  } catch {
    view = <p>Error</p>;
  }
  <div>{view}</div>
}`,
		],
		[
			'creating a JSX fragment inside try/catch',
			`function Child() @{ <span /> }
export function App() {
  try {
    return <><Child /></>;
  } catch {
    return null;
  }
}`,
		],
	])('rejects %s and suggests an error boundary', (_label, source) => {
		expect(() => compile(source, 'App.tsrx')).not.toThrow();
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(strong(source), 'App.tsrx', { mode })).toThrow('OCTANE_STRONG_TRY_JSX');
		}
		const diagnostic = compileToVolarMappings(strong(source), 'App.tsrx').diagnostics.find(
			(item) => item.code === 'OCTANE_STRONG_TRY_JSX',
		);
		expect(diagnostic).toMatchObject({ severity: 'error' });
		expect(diagnostic?.message).toContain('@try');
		expect(diagnostic?.message).toContain('ErrorBoundary');
	});

	it('allows native @try/@catch template boundaries, ordinary JS try/catch, try/finally, and event try/catch', () => {
		const validCases = [
			// Native template error boundary.
			`function Child({ data }: { data: string }) @{ <p>{data as string}</p> }
export function App({ data }: { data: string }) @{
  @try {
    <Child data={data} />
  } @catch (error) {
    <p>{String(error)}</p>
  }
}`,
			// Ordinary exception handling in setup before rendering JSX.
			`export function App({ raw }: { raw: string }) @{
  let label = 'fallback';
  try {
    label = JSON.parse(raw).name;
  } catch {
    label = 'invalid';
  }
  <p>{label as string}</p>
}`,
			// try/finally without catch.
			`function Child() @{ <span /> }
export function App({ onDone }: { onDone: () => void }) {
  try {
    return <Child />;
  } finally {
    onDone();
  }
}`,
			// Event handler try/catch creating JSX.
			`function Modal() @{ <div /> }
export function App({ show }: { show: (el: any) => void }) @{
  <button onClick={() => { try { show(<Modal />); } catch {} }}>Open</button>
}`,
		];
		for (const source of validCases) {
			expect(() => compile(strong(source), 'App.tsrx')).not.toThrow();
			expect(compileToVolarMappings(strong(source), 'App.tsrx').diagnostics).toEqual([]);
		}
	});
});

describe('Strong logical && JSX checks (OCTANE_STRONG_LOGICAL_JSX)', () => {
	function applyEdits(
		source: string,
		edits: readonly { start: number; end: number; text: string }[],
	) {
		let next = source;
		for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
			next = next.slice(0, edit.start) + edit.text + next.slice(edit.end);
		}
		return next;
	}

	it.each([
		[
			'element child',
			'export function App({ show }) @{ <div>{show && <span>Hi</span>}</div> }',
			'export function App({ show }) @{ <div>@if (show) { <span>Hi</span> }</div> }',
		],
		[
			'parenthesized element',
			'export function App({ show }) @{ <div>{show && (<span>Hi</span>)}</div> }',
			'export function App({ show }) @{ <div>@if (show) { <span>Hi</span> }</div> }',
		],
		[
			'chained &&',
			'export function App({ a, b }) @{ <div>{a && b && <span>Hi</span>}</div> }',
			'export function App({ a, b }) @{ <div>@if (a && b) { <span>Hi</span> }</div> }',
		],
		[
			'right-grouped && chain',
			'export function App({ a, b }) @{ <div>{a && (b && <span>Hi</span>)}</div> }',
			'export function App({ a, b }) @{ <div>@if (a && b) { <span>Hi</span> }</div> }',
		],
		[
			'component without children',
			'function Icon() @{ <svg /> }\nexport function App({ show }) @{ <div>{show && <Icon />}</div> }',
			'function Icon() @{ <svg /> }\nexport function App({ show }) @{ <div>@if (show) { <Icon /> }</div> }',
		],
		[
			'fragment child',
			'export function App({ show }) @{ <>{show && <><b>A</b><i>B</i></>}</> }',
			'export function App({ show }) @{ <>@if (show) { <><b>A</b><i>B</i></> }</> }',
		],
		[
			'code block child',
			'export function App({ show }) @{ <div>{show && @{ <span>Hi</span> }}</div> }',
			'export function App({ show }) @{ <div>@if (show) { @{ <span>Hi</span> } }</div> }',
		],
		[
			'grouped || operands whose first and last parens belong to different subexpressions',
			'export function App({ a, b, c, d, e }) @{ <div>{((a && b) || (c && d)) && (e && <span />)}</div> }',
			'export function App({ a, b, c, d, e }) @{ <div>@if (((a && b) || (c && d)) && e) { <span /> }</div> }',
		],
		[
			'grouped ?? operands whose first and last parens belong to different subexpressions',
			'export function App({ a, b, c, d, e }) @{ <div>{((a && b) ?? (c && d)) && (e && <span />)}</div> }',
			'export function App({ a, b, c, d, e }) @{ <div>@if (((a && b) ?? (c && d)) && e) { <span /> }</div> }',
		],
	])('rejects %s and attaches a deterministic @if fix', (_label, source, expectedFixed) => {
		expect(() => compile(source, 'App.tsrx')).not.toThrow();
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(strong(source), 'App.tsrx', { mode })).toThrow(
				'OCTANE_STRONG_LOGICAL_JSX',
			);
		}
		const strongSource = strong(source);
		const { diagnostics } = collectDiagnostics(strongSource, 'App.tsrx');
		const diagnostic = diagnostics.find((item) => item.code === 'OCTANE_STRONG_LOGICAL_JSX');
		expect(diagnostic).toBeDefined();
		expect(diagnostic?.severity).toBe('error');
		expect(diagnostic?.message).toContain('0');
		const suggestion = diagnostic?.suggestions?.find(
			(s): s is Extract<typeof s, { edits?: readonly unknown[] }> =>
				'edits' in s && Array.isArray(s.edits),
		);
		const edits = suggestion?.edits;
		expect(edits?.length).toBeGreaterThan(0);
		const fixed = applyEdits(strongSource, edits!);
		expect(fixed).toBe(strong(expectedFixed));
		expect(() => compile(fixed, 'App.tsrx')).not.toThrow();
		expect(compileToVolarMappings(fixed, 'App.tsrx').diagnostics).toEqual([]);
	});

	it('leaves edits off when comments sit between tokens so comments are never deleted', () => {
		const source = strong(
			`export function App({ show }) @{ <div>{show /* keep */ && <span>Hi</span>}</div> }`,
		);
		const { diagnostics } = collectDiagnostics(source, 'App.tsrx');
		const diagnostic = diagnostics.find((item) => item.code === 'OCTANE_STRONG_LOGICAL_JSX');
		expect(diagnostic).toBeDefined();
		const firstSuggestion = diagnostic?.suggestions?.[0];
		expect(
			firstSuggestion && 'message' in firstSuggestion ? firstSuggestion.message : '',
		).toContain('@if');
		expect(
			diagnostic?.suggestions?.find((s) => 'edits' in s && Array.isArray(s.edits)),
		).toBeUndefined();
	});

	// After `&&` the JSX is a value: a component in it receives that value as
	// `children`, and a hook in it belongs to the enclosing component. In an `@if`
	// arm the component receives a render block and the hook's state ends when the
	// arm hides, so the rewrite is left to the author.
	it.each([
		[
			'a component that receives children',
			`function Label({ children }: any) @{ <b>{typeof children === 'string' ? children : ''}</b> }
export function App({ title }: any) @{ <div>{title && <Label>{title}</Label>}</div> }`,
		],
		[
			'a component with children nested in the JSX',
			`function Label({ children }: any) @{ <b>{children}</b> }
export function App({ title }: any) @{ <div>{title && <p><Label>{title}</Label></p>}</div> }`,
		],
		[
			'a hook call in the JSX',
			`import { useState } from 'octane';
function useSeed(seed: number) { return useState(() => seed); }
export function App({ show, seed }: any) @{ <div>{show && <span>{String(useSeed(seed)[0])}</span>}</div> }`,
		],
		[
			'a direct child of a component',
			`function Box(p: any) @{ <div>{p.children || <b>Empty</b>}</div> }
export function App({ show }: any) @{
	const child = <Box>{show && <i>on</i>}</Box>;
	<section>{child}</section>
}`,
		],
	])('reports %s without an automatic fix', (_label, source) => {
		const { diagnostics } = collectDiagnostics(strong(source), 'App.tsrx');
		const diagnostic = diagnostics.find((item) => item.code === 'OCTANE_STRONG_LOGICAL_JSX');
		expect(diagnostic?.severity).toBe('error');
		expect(diagnostic?.suggestions?.[0]).toMatchObject({ message: expect.stringContaining('@if') });
		expect(
			diagnostic?.suggestions?.find((s) => 'edits' in s && Array.isArray(s.edits)),
		).toBeUndefined();
	});

	it('allows && outside template children, ||, ??, ternaries, and non-JSX &&', () => {
		const source = strong(`function Icon() @{ <svg /> }
function Button({ icon }: { icon: any }) @{ <button>{icon}</button> }
export function App({ open, count, label, fallback }: { open: boolean; count: number; label: string; fallback: any }) @{
	const local = open && <Icon />;
	<div>
		<Button icon={open && <Icon />} />
		{count || <span>Empty</span>}
		{fallback ?? <span>None</span>}
		{open ? <span>On</span> : null}
		{open && label}
		{local}
		@if (count) {
			<span>{String(count)}</span>
		}
	</div>
}`);
		for (const mode of ['client', 'server'] as const) {
			expect(() => compile(source, 'App.tsrx', { mode })).not.toThrow();
		}
		expect(compileToVolarMappings(source, 'App.tsrx').diagnostics).toEqual([]);
	});

	it('fixes {value && <span>Hi</span>} with matching SSR output for truthy, false, null, undefined and no "0" leak', async () => {
		const { renderToString } = await import('octane/server');
		const { loadCompiledFixtureSource } = await import('../_server-fixture.js');
		const rawSource = `export function App({ value }) @{ <div>{value && <span>Hi</span>}</div> }`;
		const strongSource = strong(rawSource);
		const { diagnostics } = collectDiagnostics(strongSource, 'App.tsrx');
		const suggestion = diagnostics
			.find((item) => item.code === 'OCTANE_STRONG_LOGICAL_JSX')
			?.suggestions?.find(
				(s): s is Extract<typeof s, { edits?: readonly unknown[] }> =>
					'edits' in s && Array.isArray(s.edits),
			);
		const edits = suggestion?.edits;
		expect(edits).toBeDefined();
		const fixedSource = applyEdits(strongSource, edits!);

		const beforeMod = loadCompiledFixtureSource(rawSource, { id: 'App.tsrx', mode: 'server' });
		const afterMod = loadCompiledFixtureSource(fixedSource, { id: 'App.tsrx', mode: 'server' });

		const stripComments = (html: string) => html.replace(/<!--[\s\S]*?-->/g, '');
		for (const value of [true, 1, 'yes', false, null, undefined]) {
			expect(stripComments(renderToString(afterMod['App'], { value }).html)).toBe(
				stripComments(renderToString(beforeMod['App'], { value }).html),
			);
		}
		expect(stripComments(renderToString(beforeMod['App'], { value: 0 }).html)).toBe('<div>0</div>');
		expect(stripComments(renderToString(afterMod['App'], { value: 0 }).html)).toBe('<div></div>');
	});
});
