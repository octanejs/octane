// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'vite';
import { octane } from 'octane/compiler/vite';

// Effects, Effect Events, imperative handles and layout measurements never run
// during a server render, so nothing they import belongs in the server bundle.
// A module reached only from one of them can be unable to load on the server at
// all: a Node-only CommonJS dependency stopped a Cloudflare Worker from starting
// (octanejs/octane#3691). Each callback below imports its own module, so a
// bundle that keeps any one of them names that module.
const BROWSER_ONLY = ['effect', 'layout', 'insertion', 'handle', 'event', 'measure', 'tracked'];

const files = {
	...Object.fromEntries(
		BROWSER_ONLY.map((name) => [`${name}.ts`, `export const value = '${name}';`]),
	),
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

export function Scanner(props: { label: string }) @{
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
	<p>{\`\${props.label}:\${status}:\${width}x\${height}\`}</p>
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
			'<p>device:idle:0x0</p>',
		);
	});

	it('still rejects an effect inside cache() on the server', () => {
		expect(() => server.renderToStaticMarkup(server.CachedScanner, {})).toThrow(
			/Minified Octane error #377/,
		);
	});
});
