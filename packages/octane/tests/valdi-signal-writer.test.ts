// @vitest-environment node
import { expect, it } from 'vitest';
import * as graph from 'octane/signals';
import { loadCompiledFixtureSource } from './_server-fixture.js';
import { createWriterRecorder } from './_valdi-writer.js';

const renderer = {
	id: 'native',
	module: '@example/writer',
	target: 'valdi',
	text: 'host',
	capabilities: ['host-text-site', 'component-runtime', 'signal-bindings'],
	signalsModule: '@example/graph',
} as const;

it.each(['', 'key={12}'])(
	'evaluates overwritten attributes but binds only their last value (%s)',
	(key) => {
		const recorder = createWriterRecorder(5);
		const reads: number[] = [];
		const writes: unknown[] = [];
		const writer = {
			...recorder.adapter,
			enableValdiSignals() {},
			signalJsx: {
				...recorder.adapter.jsx,
				setAttribute(name: string, value: unknown) {
					writes.push(value);
					recorder.adapter.jsx.setAttribute(name, value);
				},
			},
		};

		const { Meter } = loadCompiledFixtureSource(
			`import type { SignalHandle } from 'octane/signals';
		export function Meter(props) @{ <view ${key} value={props.read(1)} value={props.read(2)} /> }`,
			{
				id: '/meter.tsrx',
				mode: 'client',
				compileOptions: { renderer, hmr: false },
				runtimeModules: { [renderer.module]: writer, [renderer.signalsModule]: {} },
			},
		);
		const [node] = recorder.render(Meter, {
			read(n: number) {
				reads.push(n);
				return n;
			},
		});
		expect(reads).toEqual([1, 2]);
		expect(writes).toEqual([2]);
		expect(node!.props.value).toBe(2);
	},
);

it('preserves direct and nested child keys when a signal region renders into its parent', () => {
	const recorder = createWriterRecorder(5);
	const writer = {
		...recorder.adapter,
		enableValdiSignals() {},
		signalJsx: recorder.adapter.jsx,
		renderValdiSignalRegion(_prototype: unknown, key: string, render: () => void) {
			const scope = graph.createScope({ scopeKey: key });
			try {
				graph.runWithSignalOwner(scope, render);
			} finally {
				scope.dispose();
			}
		},
	};
	const { Rows } = loadCompiledFixtureSource(
		`import {signal$} from 'octane/signals';
		export function Rows(props) @{
			@for (const id of props.ids; key id) {
				const value$ = signal$(id);
				<>
					<label value={value$.get()} />
					@for (const column of [1]; key column) { <cell /> }
				</>
			}
		}`,
		{
			id: '/rows.tsrx',
			mode: 'client',
			compileOptions: { renderer, hmr: false },
			runtimeModules: { [renderer.module]: writer, [renderer.signalsModule]: graph },
		},
	);
	const keys = (ids: number[]) => recorder.render(Rows, { ids }).map((node) => node.key);
	const before = keys([1, 2]);
	expect(before).not.toContain(undefined);
	expect(new Set(before).size).toBe(4);
	expect(keys([2, 1])).toEqual([...before.slice(2), ...before.slice(0, 2)]);
});
