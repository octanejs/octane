// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build, parseAst } from 'vite';
import { octane } from 'octane/compiler/vite';
import { slotHooks } from '../src/compiler/slot-hooks.js';

// Effects, Effect Events, imperative handles and layout measurements never run
// during a server render, so nothing they import belongs in the server bundle.
// A module reached only from one of them can be unable to load on the server at
// all: a Node-only CommonJS dependency stopped a Cloudflare Worker from starting
// (octanejs/octane#3691). Each callback below imports its own module, so a
// bundle that keeps any one of them names that module. `plain` is imported by a
// custom hook in a plain module, which a separate compiler pass slots.
const BROWSER_ONLY = [
	'effect',
	'layout',
	'insertion',
	'handle',
	'event',
	'measure',
	'tracked',
	'plain',
];

const files = {
	...Object.fromEntries(
		BROWSER_ONLY.map((name) => [`${name}.ts`, `export const value = '${name}';`]),
	),
	'scan.ts': `import { useEffect } from 'octane';
export function useScan(label: string) {
	useEffect(() => {
		import('./plain.ts');
	});
	return label.toUpperCase();
}`,
	'App.tsrx': `import {
	cache,
	useEffect,
	useEffectEvent,
	useImperativeHandle,
	useInsertionEffect,
	useLayoutEffect,
	useLayoutSnapshot,
	useRef,
	useState,
	useTrackedLayoutSnapshot,
} from 'octane';
import { useScan } from './scan.ts';

export function Scanner(props: { label: string }) @{
	const label = useScan(props.label);
	const handle = useRef<{ load(): Promise<unknown> } | null>(null);
	const [status, setStatus] = useState('idle');
	const onScan = useEffectEvent(() => {
		import('./event.ts').then((module) => setStatus(module.value));
	});
	useEffect(() => {
		import('./effect.ts').then((module) => setStatus(module.value));
		onScan();
	});
	useLayoutEffect(() => {
		import('./layout.ts');
	}, [props.label]);
	useInsertionEffect(() => {
		import('./insertion.ts');
	});
	useImperativeHandle(handle, () => ({ load: () => import('./handle.ts') }));
	const width = useLayoutSnapshot(
		() => {
			import('./measure.ts');
			return 1;
		},
		{ initial: 0 },
	);
	const height = useTrackedLayoutSnapshot(
		() => {
			import('./tracked.ts');
			return 1;
		},
		{ initial: 0 },
		[props.label],
	);
	<p>{\`\${label}:\${status}:\${width}x\${height}\`}</p>
}

const readCached = cache(() => {
	useEffect(() => {
		import('./effect.ts');
	});
	return 'cached';
});

export function CachedScanner() @{
	<b>{readCached() as string}</b>
}`,
	'entry.ts': `export { Scanner } from './App.tsrx';
export { hydrateRoot } from 'octane';`,
	'entry.server.ts': `export { CachedScanner, Scanner } from './App.tsrx';
export { renderToStaticMarkup } from 'octane/server';`,
};

type Server = {
	CachedScanner: unknown;
	Scanner: unknown;
	renderToStaticMarkup: (...args: any[]) => { html: string };
};
const modules: Record<'client' | 'server', Set<string>> = { client: new Set(), server: new Set() };
let server: Server;
let root: string;

beforeAll(async () => {
	root = realpathSync(mkdtempSync(join(tmpdir(), 'octane-ssr-browser-only-')));
	mkdirSync(join(root, 'node_modules'));
	symlinkSync(resolve(import.meta.dirname, '..'), join(root, 'node_modules/octane'), 'dir');
	writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
	for (const [name, source] of Object.entries(files)) writeFileSync(join(root, name), source);
	for (const ssr of [false, true]) {
		const result = await build({
			root,
			configFile: false,
			logLevel: 'silent',
			plugins: [octane({ hmr: false, ssr })],
			define: { 'process.env.NODE_ENV': '"production"' },
			ssr: { noExternal: true },
			build: {
				write: false,
				minify: false,
				...(ssr
					? { ssr: join(root, 'entry.server.ts') }
					: { lib: { entry: join(root, 'entry.ts'), formats: ['es' as const] } }),
			},
		});
		const chunks = (Array.isArray(result) ? result : [result]).flatMap((output) =>
			'output' in output ? output.output : [],
		);
		for (const chunk of chunks) {
			if (chunk.type !== 'chunk') continue;
			for (const id of chunk.moduleIds) modules[ssr ? 'server' : 'client'].add(id);
			if (ssr && chunk.isEntry)
				server = await import(
					`data:text/javascript;base64,${Buffer.from(chunk.code).toString('base64')}`
				);
		}
	}
}, 60_000);

afterAll(() => {
	if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

describe('browser-only hook callbacks in a production SSR build', () => {
	it('leaves every module they import out of the server bundle', () => {
		const shipped = (target: 'client' | 'server') =>
			BROWSER_ONLY.filter((name) => modules[target].has(join(root, `${name}.ts`)));
		expect({ client: shipped('client'), server: shipped('server') }).toEqual({
			client: BROWSER_ONLY,
			server: [],
		});
	});

	it('still renders the component on the server', () => {
		expect(server.renderToStaticMarkup(server.Scanner, { label: 'device' }).html).toBe(
			'<p>DEVICE:idle:0x0</p>',
		);
	});

	it('still rejects an effect inside cache() on the server', () => {
		expect(() => server.renderToStaticMarkup(server.CachedScanner, {})).toThrow(
			/Minified Octane error #377/,
		);
	});
});

// The plain-module pass edits source text and emits no source map, so a stack
// trace from a plain hook module points at its authored lines only while every
// line stays where it was written.
describe.each([
	['LF', '\n'],
	['CRLF', '\r\n'],
])('a plain hook module on the server (%s)', (_, newline) => {
	const source = [
		"import { lazy, useEffect, useLayoutEffect } from 'octane';",
		"import { signal$ } from 'octane/signals';",
		'export function useScan(route, label) {',
		'	useLayoutEffect(() => route.usePreload());',
		'	useEffect(() => {',
		'		const count$ = signal$(0);',
		"		const Preview = lazy(() => import('./preview.js'));",
		"		import('./plain.js').then(() => count$.set(Preview ? 1 : 0));",
		'	});',
		"	if (!label) throw new Error('missing label');",
		'	return label;',
		'}',
	].join(newline);
	const compile = (environment: 'client' | 'server') =>
		slotHooks(source, '/src/scan.js', { environment })!.code;

	it('drops the callback and keeps each later line where it was written', () => {
		const code = compile('server');
		expect(() => parseAst(code)).not.toThrow();
		expect(code).not.toContain('./plain.js');
		expect(code).not.toContain('./preview.js');
		const line = (text: string) =>
			text.split(newline).findIndex((row) => row.includes('missing label'));
		expect(line(code)).toBe(line(source));
	});

	it('keeps the callback for the browser', () => {
		const code = compile('client');
		expect(code).toContain('./plain.js');
		expect(code).toContain('./preview.js');
	});
});

it('drops the callback inside a signal producer, whose server twin also stays valid', () => {
	const source = `import { lazy, useEffect } from 'octane';
import { derived$, signal$ } from 'octane/signals';
export function useCount$() {
	const count$ = signal$(0);
	function read$() {
		useEffect(() => {
			const local$ = signal$(0);
			const Preview = lazy(() => import('./preview.js'));
			import('./plain.js').then(() => local$.set(Preview ? 1 : 0));
		});
		return count$.get();
	}
	return derived$(read$);
}`;
	const compile = (environment: 'client' | 'server') =>
		slotHooks(source, '/src/count.js', { environment })!.code;
	const server = compile('server');
	expect(() => parseAst(server)).not.toThrow();
	expect(server).not.toContain('./plain.js');
	expect(server).not.toContain('./preview.js');
	expect(compile('client')).toContain('./plain.js');
});

it('keeps a plain hook callback for a universal host, which runs effects in Node', () => {
	const source = `import { useEffect } from 'octane';
export function useScan() {
	useEffect(() => {
		import('./plain.js');
	});
}`;
	const renderer = { id: 'terminal', target: 'universal' as const };
	expect(slotHooks(source, '/src/scan.js', { environment: 'server', renderer })!.code).toContain(
		'./plain.js',
	);
});
