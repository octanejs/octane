// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { compile } from 'octane/compiler';
import { resolveRendererForFile } from 'octane/compiler/renderers';

const writer = {
	module: '@example/writer',
	server: 'unsupported',
	target: 'valdi',
	text: 'host',
	capabilities: ['host-text-site', 'component-runtime', 'signal-bindings'],
	signalsModule: '@example/graph',
} as const;

function emit(source: string) {
	const filename = 'meter.tsrx';
	const renderer = resolveRendererForFile(
		{ default: 'native', registry: { native: writer } },
		filename,
	);
	return compile(source, filename, { renderer }).code;
}

describe('Valdi signal writer', () => {
	it('routes local signals and binds dynamic values without enrolling a static sibling', () => {
		const code = emit(`import {useSignal$ as local} from 'octane/signals/client';
			export function Meter() @{ const level$ = local(4); <view label={level$}>{level$}</view> }
			export function Unit() @{ <view>kg</view> }`);
		expect(code).toContain('@example/graph/universal');
		expect(code).toMatch(/AssertValdiCompilerAbi\(5\)/);
		expect(code).toContain('signalJsx');
		expect(code).toMatch(/\bjsx as/);
		expect(code.match(/readsSignals: true/g)).toHaveLength(1);
		expect(code).not.toContain('octane/internal/client');
	});

	it('leaves modules without signals on ABI 4', () => {
		const code = emit('export function Unit() @{ <view>kg</view> }');
		expect(code).toMatch(/AssertValdiCompilerAbi\(4\)/);
		expect(code).not.toContain('enableValdiSignals');
	});

	it('routes core imports only on an opted-in native writer', () => {
		const source =
			"import 'octane/signals/core'; export function Meter(p) @{ <view>{p.value}</view> }";
		expect(emit(source)).toContain('@example/graph/core');
		const plain = { ...writer, id: 'plain', capabilities: ['host-text-site', 'component-runtime'] };
		expect(() => compile(source, 'meter.tsrx', { renderer: plain })).toThrow(/unsupported/);
		expect(compile(source, 'meter.tsrx').code).not.toContain('@example/graph');
	});
});

it('scopes declarations to keyed rows and delegates pending reads to a native boundary', () => {
	const code = emit(`import {signal$} from 'octane/signals';
		export function List(p) @{
			<view>@for (const n of p.items; key n) {
				const number$ = signal$(n);
				@try { <label value={number$.get()} /> } @pending { <spinner /> }
			}</view>
		}`);
	expect(code).toContain('renderValdiSignalRegion');
	expect(code).toContain('renderValdiSignalBoundary');
	expect(code).not.toContain('octane/internal/client');
});

it('requires a component runtime and keeps other renderers out of the opt-in', () => {
	const source = "import 'octane/signals'; export function Unit() @{ <view /> }";
	expect(() =>
		compile(source, 'unit.tsrx', {
			renderer: { ...writer, id: 'native', capabilities: ['signal-bindings'] },
		}),
	).toThrow(/component-runtime/);
	expect(() =>
		resolveRendererForFile(
			{ default: 'other', registry: { other: { ...writer, target: 'universal' } } },
			'unit.tsrx',
		),
	).toThrow(/signalsModule/);
});

it('rejects an empty direct adapter entry and namespace hook calls with no statically known slot', () => {
	const renderer = { ...writer, id: 'native', signalsModule: '  ' };
	const input = "import 'octane/signals'; export function Meter() @{ <view /> }";
	expect(() => compile(input, 'meter.tsrx', { renderer })).toThrow(/signalsModule/);
	expect(() =>
		emit(`import * as S from 'octane/signals/client';
		export function Meter() @{ <view>{S['useSignal$'](4)}</view> }`),
	).toThrow(/named imports/);
});
