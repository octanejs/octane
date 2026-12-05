import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { compile } from 'octane/compiler';

const { parseModule } = createRequire(import.meta.url)('@tsrx/core') as {
	parseModule(source: string, filename: string): { body: any[] };
};

describe('layout snapshots in Strong mode', () => {
	it('allows committed ref reads and an options object', () => {
		const source = `"use strong";
import { useLayoutSnapshot, useRef } from 'octane';
export function App() @{
  const ref = useRef(null);
  const height = useLayoutSnapshot(() => ref.current?.offsetHeight, { initial: 0 });
  <div ref={ref}>{height as number}</div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it.each([
		["import { useLayoutSnapshot as measure } from 'octane';", 'measure'],
		["import * as Octane from 'octane';", 'Octane.useLayoutSnapshot'],
	])('rejects synchronous state writes in the measurement callback', (imports, hook) => {
		const source = `"use strong";
${imports}
import { useState } from 'octane';
export function App() @{
  const [value, setValue] = useState(0);
  const measured = ${hook}(() => { setValue(1); return 1; });
  <div>{value + measured as number}</div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).toThrow('OCTANE_STRONG_EFFECT_STATE_UPDATE');
	});

	it('rejects a state write in the equality callback', () => {
		const source = `"use strong";
import { useLayoutSnapshot, useState } from 'octane';
export function App() @{
  const [value, setValue] = useState(0);
  const measured = useLayoutSnapshot(() => value, {
    initial: 0,
    equal: (previous, next) => { setValue(next); return previous === next; },
  });
  <div>{measured as number}</div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).toThrow('OCTANE_STRONG_EFFECT_STATE_UPDATE');
	});

	it('tracks an equality callback through local option aliases and spreads', () => {
		const source = `"use strong";
import { useLayoutSnapshot, useState } from 'octane';
export function App() @{
  const [value, setValue] = useState(0);
  const equal = (previous, next) => { setValue(next); return previous === next; };
  const options = { equal };
  const copied = { ...options, initial: 0 };
  const measured = useLayoutSnapshot(() => value, copied);
  <div>{measured as number}</div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).toThrow('OCTANE_STRONG_EFFECT_STATE_UPDATE');
	});

	it('treats a returned function as snapshot data, not effect cleanup', () => {
		const source = `"use strong";
import { useLayoutSnapshot } from 'octane';
export function App() @{
  const measured = useLayoutSnapshot(() => () => {});
  <div>{String(measured) as string}</div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('rejects resources acquired by measurement that cannot be cleaned up', () => {
		const source = `"use strong";
import { useLayoutSnapshot } from 'octane';
export function App() @{
  const measured = useLayoutSnapshot(() => {
    const onResize = () => {};
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  });
  <div>{String(measured) as string}</div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).toThrow('OCTANE_STRONG_EFFECT_RESOURCE_LEAK');
		// The returned function is the snapshot, so cleanup advice would be wrong.
		expect(() => compile(source, '/src/App.tsrx')).toThrow(
			'Its return value is the snapshot, not cleanup',
		);
	});

	it('explains that a measurement cannot cancel a promise continuation', () => {
		const source = `"use strong";
import { useLayoutSnapshot, useState } from 'octane';
export function App(props) @{
  const [data, setData] = useState(null);
  const measured = useLayoutSnapshot(() => {
    fetch(props.url).then((response) => setData(response));
    return 1;
  });
  <div>{String(data) + measured as string}</div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).toThrow('OCTANE_STRONG_EFFECT_DATA_FETCH');
		expect(() => compile(source, '/src/App.tsrx')).toThrow(
			'it cannot return cleanup that cancels the update',
		);
	});

	it.each([
		['an async', 'async () => 1'],
		['a generator', 'function* () { yield 1; }'],
	])('rejects %s measurement that can never converge', (_kind, measure) => {
		const source = `"use strong";
import { useLayoutSnapshot } from 'octane';
export function App() @{
  const measured = useLayoutSnapshot(${measure});
  <div>{String(measured) as string}</div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).toThrow('OCTANE_STRONG_LAYOUT_SNAPSHOT_ASYNC');
	});

	it('keeps a synchronous measurement that awaits nothing legal', () => {
		const source = `"use strong";
import { useLayoutSnapshot, useRef } from 'octane';
export function App() @{
  const ref = useRef(null);
  const measured = useLayoutSnapshot(function () { return ref.current?.offsetWidth ?? 0; }, {
    initial: 0,
  });
  <div ref={ref}>{measured as number}</div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).not.toThrow();
	});

	it('rejects pre-paint scheduled state writes from measurement', () => {
		const source = `"use strong";
import { useLayoutSnapshot, useState } from 'octane';
export function App() @{
  const [value, setValue] = useState(0);
  const measured = useLayoutSnapshot(() => { queueMicrotask(() => setValue(1)); return value; });
  <div>{measured as number}</div>
}`;
		expect(() => compile(source, '/src/App.tsrx')).toThrow('OCTANE_STRONG_EFFECT_STATE_UPDATE');
	});
});

describe('tracked layout snapshots in Strong mode', () => {
	const tracked = (measure: string, rest = '') => `"use strong";
import { useRef, useState, useTrackedLayoutSnapshot } from 'octane';
export function App({ selected }: { selected: string }) @{
  const ref = useRef<HTMLDivElement>(null);
  const [count, setCount] = useState(0);
  const measured = useTrackedLayoutSnapshot(${measure}, { initial: 0 }${rest});
  <div ref={ref} data-selected={selected} onClick={() => setCount(count + 1)}>{String(measured) + count as string}</div>
}`;

	it('accepts a measurement whose inputs the compiler infers', () => {
		expect(() =>
			compile(
				tracked("() => ref.current?.querySelector<HTMLElement>('#' + selected)?.offsetLeft ?? 0"),
				'/src/App.tsrx',
			),
		).not.toThrow();
	});

	it.each([
		[
			'a DOM write',
			"() => { ref.current!.style.height = 'auto'; return ref.current!.scrollHeight; }",
			'OCTANE_STRONG_LAYOUT_SNAPSHOT_WRITE',
		],
		['an async measurement', 'async () => 1', 'OCTANE_STRONG_LAYOUT_SNAPSHOT_ASYNC'],
		[
			'an unreleased observer',
			'() => { new ResizeObserver(() => {}).observe(ref.current!); return 1; }',
			'OCTANE_STRONG_EFFECT_RESOURCE_LEAK',
		],
		['a state update', '() => { setCount(1); return 1; }', 'OCTANE_STRONG_EFFECT_STATE_UPDATE'],
	])('checks %s like a layout snapshot measurement', (_label, measure, code) => {
		expect(() => compile(tracked(measure), '/src/App.tsrx')).toThrow(code);
	});

	it.each([
		['an explicit input list', ', [selected]', 'OCTANE_STRONG_EXPLICIT_DEPENDENCIES'],
		['null inputs', ', null', 'OCTANE_STRONG_UNTRACKED_EFFECT'],
	])('rejects %s, since Strong owns input inference', (_label, inputs, code) => {
		expect(() =>
			compile(tracked('() => ref.current?.offsetWidth ?? 0', inputs), '/src/App.tsrx'),
		).toThrow(code);
	});
});

describe('layout snapshots on unsupported renderer targets', () => {
	const source = `import { useLayoutSnapshot } from 'octane';
export function App() @{ const value = useLayoutSnapshot(() => 1); <div>{value as number}</div> }`;

	it.each([
		['universal', { id: 'object', module: 'octane/universal', target: 'universal' }],
		[
			'Valdi',
			{
				id: 'native',
				module: '@test/valdi-writer',
				target: 'valdi',
				server: 'unsupported',
				text: 'reject',
			},
		],
	] as const)('rejects %s with a named diagnostic', (_name, renderer) => {
		expect(() => compile(source, '/src/App.tsrx', { renderer, hmr: false })).toThrow(
			/useLayoutSnapshot.*(?:capabilities: \["layout-snapshot"\]|Valdi writer implementation)/,
		);
	});

	it.each([
		[
			'a universal renderer with the layout-snapshot capability',
			{
				id: 'object',
				module: '@test/object-renderer',
				target: 'universal',
				capabilities: ['layout-snapshot'],
			},
		],
		[
			'Valdi',
			{
				id: 'native',
				module: '@test/valdi-writer',
				target: 'valdi',
				server: 'unsupported',
				text: 'reject',
			},
		],
	] as const)(
		'keeps useTrackedLayoutSnapshot to the DOM renderer, rejecting %s',
		(_name, renderer) => {
			const tracked = `import { useTrackedLayoutSnapshot } from 'octane';
export function App() @{ const value = useTrackedLayoutSnapshot(() => 1, {}); <div>{value as number}</div> }`;
			expect(() => compile(tracked, '/src/App.tsrx', { renderer, hmr: false })).toThrow(
				/useTrackedLayoutSnapshot.*(?:has no universal renderer implementation|Valdi writer implementation)/,
			);
		},
	);

	it.each(['getPhase', 'readLayout', 'setLayoutSnapshotTiming'])(
		'rejects %s on a universal renderer without the layout-snapshot capability',
		(name) => {
			const imported = `import { ${name} } from 'octane';
export function App() @{ <div value={${name} as unknown} /> }`;
			expect(() =>
				compile(imported, '/src/App.tsrx', {
					renderer: { id: 'object', module: 'octane/universal', target: 'universal' },
					hmr: false,
				}),
			).toThrow(`runtime import "${name}" requires renderer capabilities: ["layout-snapshot"]`);
		},
	);
});

describe('layout snapshots on a universal renderer with the layout-snapshot capability', () => {
	const renderer = {
		id: 'object',
		module: '@test/object-renderer',
		target: 'universal',
		capabilities: ['layout-snapshot'],
	} as const;

	it.each([false, true])('imports the layout API from the renderer module (hmr: %s)', (hmr) => {
		const source = `import {
	RenderingPhase,
	flushLayoutSync,
	getPhase,
	readLayout,
	setLayoutSnapshotTiming,
	useLayoutSnapshot,
	useRef,
	writeLayout,
} from 'octane';
export function App() @{
	const ref = useRef(null);
	const value = useLayoutSnapshot(() => ref.current?.width);
	const read = () => readLayout(() => writeLayout(() => flushLayoutSync()));
	<view ref={ref} value={value} phase={getPhase() === RenderingPhase.READ} read={read} timing={setLayoutSnapshotTiming} />
}`;
		const { code } = compile(source, '/src/App.tsrx', { renderer, hmr });
		const modules = new Map<string, string>();
		for (const statement of parseModule(code, '/dist/App.js').body) {
			if (statement.type !== 'ImportDeclaration') continue;
			for (const specifier of statement.specifiers) {
				if (specifier.type === 'ImportSpecifier') {
					modules.set(specifier.imported.name, statement.source.value);
				}
			}
		}
		for (const name of [
			'RenderingPhase',
			'flushLayoutSync',
			'getPhase',
			'readLayout',
			'setLayoutSnapshotTiming',
			'useLayoutSnapshot',
			'writeLayout',
		]) {
			expect(modules.get(name), name).toBe('@test/object-renderer');
		}
	});
});
