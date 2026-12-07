// @vitest-environment node
import { expect, it } from 'vitest';
import { loadCompiledFixtureSource } from './_server-fixture.js';
import { createWriterRecorder } from './_valdi-writer.js';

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
		const renderer = {
			id: 'native',
			module: '@example/writer',
			target: 'valdi',
			text: 'host',
			capabilities: ['host-text-site', 'component-runtime', 'signal-bindings'],
			signalsModule: '@example/graph',
		} as const;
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
