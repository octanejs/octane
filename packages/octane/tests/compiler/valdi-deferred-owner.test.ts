// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { compile } from 'octane/compiler';

const renderer = {
	id: 'native',
	module: '@test/writer',
	target: 'valdi',
	server: 'unsupported',
	text: 'host',
	capabilities: ['host-text-site', 'component-runtime'],
} as const;

describe('Valdi deferred child ownership', () => {
	it.each([
		[
			'component children',
			'import { useState } from "octane";',
			'<Child><label value={useState(0)[0]} /></Child>',
		],
		[
			'JSX-valued props',
			'import { useContext as read } from "octane";',
			'<Child fallback={<label value={read(ctx)} />} />',
		],
		[
			'block prop setup',
			'import { useContext as read } from "octane";',
			'<Child fallback={@{ const value = read(ctx); <label value={value} /> }} />',
		],
		[
			'custom hooks',
			'function useValue() { return 1; }',
			'<Child><label value={useValue()} /></Child>',
		],
		[
			'synchronously invoked closures',
			'import { useState } from "octane";',
			'<Child><label value={(() => useState(0)[0])()} /></Child>',
		],
		[
			'context hook members',
			'const hooks = { useContext: () => 1 };',
			'<Child><label value={hooks.useContext()} /></Child>',
		],
	])('rejects parent hooks inside deferred %s', (_, setup, jsx) => {
		const source = `${setup} import { Child } from './child'; export function Scene({ctx}) @{ ${jsx} }`;
		expect(() => compile(source, '/src/Scene.tsrx', { renderer, hmr: false })).toThrow(
			/hooks inside deferred children/,
		);
	});

	it('keeps parent hooks evaluated before creating children', () => {
		const source = `import { useState } from 'octane'; import { Child } from './child';
		export function Scene() @{ const [value] = useState(0); <Child><label value={value} /></Child> }`;
		expect(compile(source, '/src/Scene.tsrx', { renderer, hmr: false }).diagnostics).toEqual([]);
	});

	it.each([
		[
			'hooks',
			'function row() { const [n] = useState(0); return <label value={n}/>; }',
			'row()',
			/hooks inside/,
		],
		[
			'hooks in defaults',
			'function row(n = useState(0)[0]) { return <label value={n}/>; }',
			'row()',
			/hooks inside/,
		],
		['async helpers', 'async function row() { return <label />; }', 'row()', /synchronous/],
		['missing arguments', 'const row = (n) => <label value={n} />;', 'row', /arguments/],
		['reassignment', 'function row() { return <label/>; } row = null;', 'row', /reassigned/],
		['mutable bindings', 'let row = () => <label/>;', 'row', /const/],
		[
			'nested self tags',
			'const row = function Self() { return <Self/>; };',
			'row()',
			/nested component/,
		],
	])('diagnoses %s in local JSX helpers', (_, declaration, call, error) => {
		const source = `import { useState } from 'octane'; export function Scene() @{ ${declaration} <view>{${call}}</view> }`;
		expect(() => compile(source, '/Scene.tsrx', { renderer, hmr: false })).toThrow(error);
	});

	it('rejects a nested helper used as a tag through a const alias', () => {
		const source =
			'export function Scene() @{ const row = () => <label/>; const Local = row; <Local/> }';
		expect(() => compile(source, '/Scene.tsrx', { renderer, hmr: false })).toThrow(
			/nested component declarations/,
		);
	});

	it.each([
		[
			'function declaration',
			'function makeBadge() { function Badge() @{ <span/> } return Badge; }',
			'const Badge = makeBadge();',
			'<Badge/>',
		],
		[
			'const alias',
			'const makeBadge = () => { const badge = () => <span/>; return badge; };',
			'const Local = makeBadge(); const Badge = Local;',
			'<Badge/>',
		],
		[
			'computed tag',
			'const makeBadge = () => () => <span/>;',
			'const Badge = makeBadge();',
			'<{Badge}/>',
		],
		[
			'optional call',
			'const makeBadge = () => () => <span/>;',
			'const Badge = makeBadge?.();',
			'<Badge/>',
		],
		[
			'export declaration',
			'function makeBadge() { function Badge() @{ <span/> } return Badge; }',
			'export const Badge = makeBadge();',
			'<view/>',
		],
		[
			'export specifier',
			'function makeBadge() { function Badge() @{ <span/> } return Badge; }',
			'const Local = makeBadge(); export { Local as Badge };',
			'<view/>',
		],
	])('rejects a factory-local component used as a tag or export (%s)', (_, factory, setup, tag) => {
		const source = `${factory} ${setup} export function Scene() @{ ${tag} }`;
		for (const output of ['js', 'ts'] as const) {
			expect(() =>
				compile(source, '/Scene.tsrx', { renderer, hmr: false, strong: true, output }),
			).toThrow(/nested component declarations/);
		}
	});

	it('accepts a factory returning a module-level descriptor', () => {
		const source = `function Badge() @{ <span/> }
			function makeBadge() { return Badge; }
			const Component = makeBadge();
			export function Scene() @{ <Component/> }`;
		expect(compile(source, '/Scene.tsrx', { renderer, hmr: false }).diagnostics).toEqual([]);
	});

	it('accepts a factory-local JSX helper when called as an ordinary function', () => {
		const source = `function makeRow() { function row() @{ <span/> } return row; }
			const row = makeRow();
			export function Scene() @{ <view>{row()}</view> }`;
		expect(compile(source, '/Scene.tsrx', { renderer, hmr: false }).diagnostics).toEqual([]);
	});

	it('accepts a destructured export read from a factory-local JSX helper', () => {
		const source = `function makeBadge() { function Badge() @{ <span/> } return Badge; }
			export const { name, length: arity } = makeBadge();
			export function Scene() @{ <label value={name} /> }`;
		for (const output of ['js', 'ts'] as const) {
			expect(compile(source, '/Scene.tsrx', { renderer, hmr: false, output }).diagnostics).toEqual(
				[],
			);
		}
	});

	it('rejects a var that redeclares a factory-local JSX helper', () => {
		const source = `function makeBadge() {
				function Badge() @{ <span/> }
				var Badge = () => null;
				return Badge;
			}
			const Badge = makeBadge();
			export function Scene() @{ <Badge/> }`;
		expect(() => compile(source, '/Scene.tsrx', { renderer, hmr: false })).toThrow(
			/helper bindings must not be reassigned/,
		);
	});

	it('rejects calling a tagged descriptor through a const alias', () => {
		const source = `function row() { return <label/>; }
			const Row = row;
			export function Scene() @{ <view><Row/>{row()}</view> }`;
		expect(() => compile(source, '/Scene.tsrx', { renderer, hmr: false })).toThrow(/descriptor/);
	});

	it('retains the earlier writer restriction without component-runtime', () => {
		const source = 'export function Scene() @{ const row = () => <label/>; <view>{row()}</view> }';
		expect(() =>
			compile(source, '/Scene.tsrx', {
				renderer: { ...renderer, capabilities: ['host-text-site'] },
				hmr: false,
			}),
		).toThrow(/JSX in JavaScript setup/);
	});

	it('does not classify ordinary runtime APIs as hooks', () => {
		const source = `import { flushSync } from 'octane'; import { Child } from './child';
		export function Scene() @{ <Child><label value={flushSync(() => 1)} /></Child> }`;
		expect(compile(source, '/src/Scene.tsrx', { renderer, hmr: false }).diagnostics).toEqual([]);
	});

	it('keeps aliased context reads exempt from slot restrictions in keyed loops', () => {
		const source = `import { useContext as useTheme } from 'octane';
		export function Scene({ctx, items}) @{ @for (const item of items; key item.id) { <label value={useTheme(ctx)} /> } }`;
		expect(compile(source, '/src/Scene.tsrx', { renderer, hmr: false }).diagnostics).toEqual([]);
	});
});
