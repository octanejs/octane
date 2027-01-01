import {
	existsSync,
	lstatSync,
	mkdtempSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRsbuild } from '@rsbuild/core';
import { pluginReact } from '@rsbuild/plugin-react';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pluginOctane } from '../src/index.js';

const repositoryRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
let sharedBrowser: import('playwright').Browser | undefined;

async function getBrowser() {
	if (sharedBrowser) return sharedBrowser;
	try {
		const { chromium } = await import('playwright');
		sharedBrowser = await chromium.launch({ headless: true });
		return sharedBrowser;
	} catch (error) {
		throw new Error(
			'[rsbuild-plugin integration] Chromium is required ' +
				'(run `pnpm exec playwright install chromium`): ' +
				(error instanceof Error ? error.message.split('\n')[0] : String(error)),
		);
	}
}

afterAll(async () => {
	await sharedBrowser?.close();
});

function write(root: string, relativePath: string, content: string) {
	const file = join(root, relativePath);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);
	return file;
}

function link(root: string, packageName: string, target: string) {
	const destination = join(root, 'node_modules', ...packageName.split('/'));
	mkdirSync(dirname(destination), { recursive: true });
	if (existsSync(destination) || lstatMaybe(destination)) rmSync(destination, { recursive: true });
	symlinkSync(target, destination, 'dir');
}

function lstatMaybe(file: string) {
	try {
		return lstatSync(file);
	} catch {
		return null;
	}
}

function listFiles(root: string, current = root): string[] {
	if (!existsSync(current)) return [];
	return readdirSync(current, { withFileTypes: true }).flatMap((entry) => {
		const file = join(current, entry.name);
		return entry.isDirectory() ? listFiles(root, file) : [file.slice(root.length + 1)];
	});
}

function readJavaScript(root: string) {
	return listFiles(root)
		.filter((file) => /\.m?js$/.test(file))
		.map((file) => readFileSync(join(root, file), 'utf8'))
		.join('\n');
}

/** Answer the page's requests to `origin` from a finished build. */
async function serveBuild(page: import('playwright').Page, origin: string, root: string) {
	const { handler } = (await import(pathToFileURL(join(root, 'build/server/entry.js')).href)) as {
		handler: (request: Request) => Promise<Response>;
	};
	await page.route(`${origin}/**`, async (route) => {
		const { pathname } = new URL(route.request().url());
		if (pathname.includes('.'))
			return route.fulfill({ path: join(root, 'build/client', pathname) });
		const response = await handler(new Request(route.request().url()));
		return route.fulfill({ contentType: 'text/html', body: await response.text() });
	});
}

async function build(root: string, rsbuildConfig: Record<string, unknown>) {
	const instance = await createRsbuild({ cwd: root, rsbuildConfig: rsbuildConfig as any });
	await instance.build();
}

function writeRoutedApp(
	root: string,
	render: 'buffered' | 'streaming' = 'buffered',
	{ trustProxy = false } = {},
) {
	const descriptorSlot = render === 'buffered';
	write(root, 'public/favicon.svg', '<svg data-rsbuild-public="ready"></svg>\n');
	write(
		root,
		'index.html',
		`<!doctype html>
<html>
	<head><!--ssr-head--></head>
	<body><div id="root"><!--ssr-body--></div></body>
</html>
`,
	);
	write(
		root,
		'src/Page.tsrx',
		`${descriptorSlot ? "import { Slot } from './slot-barrel.ts';\n" : ''}import { vendorLabel } from './vendor.js';
import './page.css';

(globalThis as typeof globalThis & {
	__loadRsbuildDeferredHydrationAsset?: () => Promise<unknown>;
}).__loadRsbuildDeferredHydrationAsset = () => import('./deferred-hydration.js?octane-hydrate=0');

export function Page() @{
	${descriptorSlot ? '<Slot><main class="route vendor" data-rsbuild-ssr="ready">Rsbuild route{vendorLabel as string}</main></Slot>' : '<main class="route vendor" data-rsbuild-ssr="ready">Rsbuild route{vendorLabel as string}</main>'}
}
`,
	);
	if (descriptorSlot) {
		write(
			root,
			'src/Slot.tsrx',
			`import { Children, cloneElement, descriptorChildren } from 'octane';

function Impl(props: { children?: unknown }) {
	return cloneElement(Children.only(props.children), { 'data-descriptor-slot': 'marked' });
}

export const Slot = descriptorChildren(Impl);
`,
		);
		write(root, 'src/slot-barrel.ts', `export { Slot } from './Slot.tsrx';\n`);
	}
	write(root, 'src/page.css', '.route { color: rebeccapurple; }\n');
	write(
		root,
		'src/Layout.tsrx',
		`import { Hydrate, type OctaneNode } from 'octane';
import { interaction } from 'octane/hydration';
import { LayoutDeferredHydrationProof } from './layout-deferred-hydration.tsrx';

export default function Layout(props: { children: OctaneNode }) @{
	<section class="layout">
		<Hydrate when={interaction()}>
			<LayoutDeferredHydrationProof />
		</Hydrate>
		{props.children}
	</section>
}
`,
	);
	write(
		root,
		'src/layout-deferred-hydration.tsrx',
		`import { useState } from 'octane';
import './layout-deferred-hydration.css';

export function LayoutDeferredHydrationProof() @{
	const [clicks, setClicks] = useState(0);
	<button class="rsbuild-layout-deferred-hydration-proof" onClick={() => setClicks((count) => count + 1)}>
		{'rsbuild-layout-deferred-hydration-chunk-proof: ' + clicks}
	</button>
}
`,
	);
	write(
		root,
		'src/layout-deferred-hydration.css',
		'.rsbuild-layout-deferred-hydration-proof { color: teal; }\n',
	);
	write(
		root,
		'src/deferred-hydration.js',
		`import './deferred-hydration.css';

export const deferredHydrationProof = 'rsbuild-deferred-hydration-chunk-proof';
`,
	);
	write(root, 'src/deferred-hydration.css', '.rsbuild-deferred-hydration-proof { color: teal; }\n');
	write(
		root,
		'src/vendor.js',
		`import './vendor.css';

export const vendorLabel = ' with split assets';
`,
	);
	write(root, 'src/vendor.css', '.vendor { font-weight: 600; }\n');
	write(
		root,
		'src/actions.tsrx',
		`module server {
	export async function projectRpc(value: string) {
		return 'project-rpc:' + value;
	}
}
`,
	);
	write(
		root,
		'octane.config.ts',
		`import { compose, defineConfig, is_rpc_request, RenderRoute, ServerRoute } from '@octanejs/rsbuild-plugin';

export default defineConfig({
	build: { outDir: 'build', minify: false },
	middlewares: [
		(context, next) =>
			context.request.headers.get('x-fixture-rpc-authorization') === 'deny'
				? new Response('Unauthorized', { status: 401 })
				: next(),
	],
	router: {
		routes: [
			new RenderRoute({ path: '/', entry: '/src/Page.tsrx', layout: '/src/Layout.tsrx' }),
			new ServerRoute({
				path: '/api/health',
				handler: (context) => compose([])(context, () => Response.json({
					ok: true,
					integration: 'rsbuild',
					rpc: is_rpc_request(context.url.pathname),
					origin: context.url.origin,
				})),
			}),
		],
	},
	server: { render: ${JSON.stringify(render)}, trustProxy: ${JSON.stringify(trustProxy)} },
});
`,
	);
}

/** A routed app whose config names a `data` module: one store per request, seeded into the page. */
function writeDataApp(root: string) {
	write(
		root,
		'index.html',
		`<!doctype html>
<html>
	<head><!--ssr-head--></head>
	<body><div id="root"><!--ssr-body--></div></body>
</html>
`,
	);
	write(
		root,
		'src/data.ts',
		`import { createDataStore, read, type DataStore, type StandardSchema } from 'octane/data';

const list: StandardSchema<unknown, string[]> = {
	'~standard': { version: 1, vendor: 'fixture', validate: (value) => ({ value: value as string[] }) },
};
export const notes = read({ name: 'notes', output: list });

const fixture = globalThis as typeof globalThis & {
	__fixtureDataRequests?: string[];
	__fixtureStores?: DataStore[];
};

export default function open(seed: string | null): DataStore {
	const store = createDataStore({
		seed,
		transport: async (request) => {
			(fixture.__fixtureDataRequests ??= []).push(request.name);
			return { ok: true, value: ['Tides', 'Kelp'] };
		},
	});
	(fixture.__fixtureStores ??= []).push(store);
	return store;
}
`,
	);
	write(
		root,
		'src/Notes.tsrx',
		`import { useState } from 'octane';
import { useDataStore, useRead } from 'octane/data/octane';
import { notes } from './data.ts';

function List() @{
	const list = useRead(useDataStore().read(notes));
	<ul data-notes="">
		@for (const note of list; key note) {
			<li>{note}</li>
		}
	</ul>
}

export function Notes() @{
	const [clicks, setClicks] = useState(0);
	<main>
		<button data-clicks="" onClick={() => setClicks((count) => count + 1)}>{'clicks ' + clicks}</button>
		@try {
			<List />
		} @pending {
			<p>{'Loading'}</p>
		}
	</main>
}
`,
	);
	write(
		root,
		'octane.config.ts',
		`import { defineConfig, RenderRoute } from '@octanejs/rsbuild-plugin';

export default defineConfig({
	build: { outDir: 'build', minify: false },
	data: '/src/data.ts',
	router: { routes: [new RenderRoute({ path: '/', entry: '/src/Notes.tsrx' })] },
	server: { render: 'streaming' },
});
`,
	);
}

function writeRouterApp(root: string) {
	write(
		root,
		'index.html',
		`<!doctype html>
<html>
	<head><!--ssr-head--></head>
	<body><div id="root"><!--ssr-body--></div></body>
</html>
`,
	);
	write(
		root,
		'src/routes.ts',
		`import { redirect, route } from 'octane/router';
import { Board, Home, Shell } from './views.tsrx';

const fixture = globalThis as typeof globalThis & { __loaderCalls?: string[] };
function ran(name: string) {
	if (typeof window !== 'undefined') (fixture.__loaderCalls ??= []).push(name);
}

export default [
	route('/', {
		component: Shell,
		children: [
			route('/', {
				loader: () => {
					ran('home');
					return 'Home';
				},
				head: () => ({ title: 'Home' }),
				component: Home,
			}),
			route('board/$id', {
				loader: ({ params }) => {
					ran('board');
					return 'Board ' + params.id;
				},
				component: Board,
			}),
			route('old', {
				beforeLoad: () => {
					throw redirect('/board/1');
				},
			}),
		],
	}),
];
`,
	);
	write(
		root,
		'src/views.tsrx',
		`import { Link, Outlet, useLoaderData } from 'octane/router';

export function Shell() @{
	<div>
		<Link id="to-board" to="/board/1" preload={false}>{'Board'}</Link>
		<Outlet />
	</div>
}

export function Home() @{
	<h1 data-home="">{useLoaderData<string>()}</h1>
}

export function Board() @{
	<h1 data-board="">{useLoaderData<string>()}</h1>
}
`,
	);
	write(
		root,
		'octane.config.ts',
		`import { defineConfig, RouterRoute } from '@octanejs/rsbuild-plugin';

export default defineConfig({
	build: { outDir: 'build', minify: false },
	router: { routes: [new RouterRoute({ path: '/', routes: '/src/routes.ts' })] },
});
`,
	);
}

// Two pages show the same twelve independent parts, two of them with another part
// inside. The pages use the parts' component too, so Rspack leaves it out of the
// parts' chunks. Each page has its own CSS.
function writeIndependentApp(root: string) {
	write(
		root,
		'index.html',
		`<!doctype html>
<html>
	<head><!--ssr-head--></head>
	<body><div id="root"><!--ssr-body--></div></body>
</html>
`,
	);
	write(
		root,
		'src/Count.tsrx',
		`import { useState } from 'octane';
import styles from './count.module.css';

globalThis.countRuns = (globalThis.countRuns ?? 0) + 1;

export function Count({ id, children }) @{
	const [count, setCount] = useState(0);
	<section>
		<button id={id as string} class={styles.count} type="button" onClick={() => setCount(count + 1)}>
			{\`\${id} \${count}\`}
		</button>
		{children}
	</section>
}
`,
	);
	write(root, 'src/count.module.css', '.count { color: rgb(1, 2, 3); }\n');
	write(root, 'src/admin.ts', `import { Count } from './Count.tsrx';\nconsole.log(Count);\n`);
	const parts = Array.from({ length: 12 }, (_, index) => {
		const inner =
			index === 1 || index === 11
				? `<Hydrate independent when={interaction()}><Count id="part-${index}-0" /></Hydrate>`
				: '';
		return `<Hydrate independent when={load()}><Count id="part-${index}">${inner}</Count></Hydrate>`;
	});
	write(
		root,
		'src/Parts.tsrx',
		`import { Hydrate } from 'octane';
import { interaction, load } from 'octane/hydration';
import { Count } from './Count.tsrx';

export function Parts() @{
	<div>
		${parts.join('\n\t\t')}
	</div>
}
`,
	);
	for (const [name, color] of [
		['Red', 'rgb(200, 0, 0)'],
		['Green', 'rgb(0, 200, 0)'],
	]) {
		// As specific as `.count`, which comes later in each page's stylesheet and wins.
		write(root, `src/${name}.css`, `[type] { background-color: ${color}; color: ${color}; }\n`);
		write(
			root,
			`src/${name}.tsrx`,
			`import './${name}.css';
import { Count } from './Count.tsrx';
import { Parts } from './Parts.tsrx';

export function ${name}() @{
	<main data-independent-page="">
		<Count id="page" />
		<Parts />
	</main>
}
`,
		);
	}
	write(
		root,
		'octane.config.ts',
		`import { defineConfig, RenderRoute } from '@octanejs/rsbuild-plugin';

export default defineConfig({
	router: {
		routes: [
			new RenderRoute({ path: '/red', entry: ['Red', '/src/Red.tsrx'] }),
			new RenderRoute({ path: '/green', entry: ['Green', '/src/Green.tsrx'] }),
		],
	},
	build: { outDir: 'build' },
});
`,
	);
}

/** Every rule for a button is equally strong, so the last stylesheet that has one wins. */
function writeStyledApp(root: string) {
	write(
		root,
		'index.html',
		`<!doctype html>
<html>
	<head><!--ssr-head--></head>
	<body><div id="root"><!--ssr-body--></div></body>
</html>
`,
	);
	write(root, 'src/card.css', '.card, .late, .later { color: rgb(1, 1, 1); }\n');
	write(root, 'src/late.css', '.late, .later { color: rgb(2, 2, 2); }\n');
	write(root, 'src/later.css', '.later { color: rgb(3, 3, 3); }\n');
	write(root, 'src/extra.css', '.extra { color: rgb(4, 4, 4); }\n');
	write(
		root,
		'src/Extra.tsrx',
		`import './extra.css';
export function Extra() @{ <button class="extra" type="button">extra</button> }
`,
	);
	write(
		root,
		'src/Later.tsrx',
		`import './later.css';
export function Later() @{ <button class="later" type="button">later</button> }
`,
	);
	write(
		root,
		'src/Late.tsrx',
		`import { Hydrate } from 'octane';
import { load } from 'octane/hydration';
import './late.css';
import { Later } from './Later.tsrx';

export function Late() @{
	<div>
		<button class="late" type="button">late</button>
		<Hydrate when={load()}><Later /></Hydrate>
	</div>
}
`,
	);
	write(
		root,
		'src/Card.tsrx',
		`import { Hydrate } from 'octane';
import { load } from 'octane/hydration';
import './card.css';
import { Late } from './Late.tsrx';

export function Card() @{
	<section>
		<button class="card" type="button">card</button>
		<Hydrate when={load()}><Late /></Hydrate>
	</section>
}
`,
	);
	for (const [name, color] of [
		['Red', 'rgb(200, 0, 0)'],
		['Green', 'rgb(0, 200, 0)'],
	]) {
		write(root, `src/${name}.css`, `.card, .late, .later, .extra { color: ${color}; }\n`);
		write(
			root,
			`src/${name}.tsrx`,
			`import { Hydrate } from 'octane';
import { load } from 'octane/hydration';
import { Card } from './Card.tsrx';
import { Extra } from './Extra.tsrx';
import './${name}.css';

export function ${name}() @{
	<main>
		<Card />
		<Hydrate when={load()}><Extra /></Hydrate>
	</main>
}
`,
		);
	}
	write(
		root,
		'octane.config.ts',
		`import { defineConfig, RenderRoute } from '@octanejs/rsbuild-plugin';

export default defineConfig({
	build: { outDir: 'build' },
	router: {
		routes: [
			new RenderRoute({ path: '/red', entry: ['Red', '/src/Red.tsrx'] }),
			new RenderRoute({ path: '/green', entry: ['Green', '/src/Green.tsrx'] }),
		],
	},
});
`,
	);
}

function writeClientOnlyRendererApp(root: string) {
	write(
		root,
		'index.html',
		`<!doctype html>
<html>
	<head><!--ssr-head--></head>
	<body><div id="root"><!--ssr-body--></div></body>
</html>
`,
	);
	write(root, 'src/object-renderer.ts', `export * from 'octane/universal';\n`);
	write(
		root,
		'src/scene-setup.ts',
		`const state = globalThis as typeof globalThis & {
	__rsbuildAuthoredSceneSetup?: number;
};

state.__rsbuildAuthoredSceneSetup = (state.__rsbuildAuthoredSceneSetup ?? 0) + 1;
`,
	);
	write(
		root,
		'src/Scene.object.tsrx',
		`import './scene-setup.ts';

export const sceneMetadata = 'authored-rsbuild-client-scene';

export function Scene() @{
	<scene label="rsbuild-client-only">
		<mesh kind="proof" />
	</scene>
}
`,
	);
	write(
		root,
		'src/ObjectCanvas.tsrx',
		`import { useLayoutEffect, useState } from 'octane';
import {
	createObjectContainer,
	createObjectDriver,
	createUniversalHostBoundary,
	createUniversalRoot,
} from 'octane/universal';

const ObjectBoundary = createUniversalHostBoundary('object');

interface FixtureState {
	__rsbuildObjectContainer?: ReturnType<typeof createObjectContainer>;
	__rsbuildObjectRegionCount?: number;
	__rsbuildObjectRootCount?: number;
}

export function Canvas(props: { children?: unknown }) @{
	const [root, setRoot] = useState<ReturnType<typeof createUniversalRoot> | null>(null);

	useLayoutEffect(() => {
		const fixture = globalThis as typeof globalThis & FixtureState;
		const container = createObjectContainer();
		const nextRoot = createUniversalRoot(container, createObjectDriver());
		fixture.__rsbuildObjectContainer = container;
		fixture.__rsbuildObjectRegionCount = (fixture.__rsbuildObjectRegionCount ?? 0) + 1;
		fixture.__rsbuildObjectRootCount = (fixture.__rsbuildObjectRootCount ?? 0) + 1;
		setRoot(nextRoot);
		return () => nextRoot.unmount();
	}, []);

	<section
		class="object-canvas-shell"
		data-object-canvas-shell=""
		data-object-region={root === null ? 'pending' : 'ready'}
	>
		<canvas aria-label="generic renderer canvas" />
		@if (root !== null && props.children !== undefined) {
			<ObjectBoundary root={root} children={props.children} />
		}
	</section>
}
`,
	);
	write(
		root,
		'src/pre-hydrate.ts',
		`interface FixtureHydrationState {
	__rsbuildSsrCanvasShell?: Element | null;
}

export default function preHydrate() {
	const fixture = globalThis as typeof globalThis & FixtureHydrationState;
	fixture.__rsbuildSsrCanvasShell = document.querySelector('[data-object-canvas-shell]');
}
`,
	);
	write(
		root,
		'src/Page.tsrx',
		`import { Canvas } from '@fixture/object-canvas';
import { Scene } from './Scene.object.tsrx';

export function Page() @{
	<main data-rsbuild-client-only="ready">
		<h1>Rsbuild client-only renderer</h1>
		<Canvas>
			<Scene />
		</Canvas>
	</main>
}
`,
	);
	write(
		root,
		'octane.config.ts',
		`import { defineConfig, RenderRoute } from '@octanejs/rsbuild-plugin';

export default defineConfig({
	build: { outDir: 'build', minify: false },
	compiler: {
		renderers: {
			registry: {
				object: {
					module: '/src/object-renderer.ts',
					server: 'client-only',
					text: 'host',
				},
			},
			rules: [{ include: 'src/**/*.object.tsrx', renderer: 'object' }],
			boundaries: {
				'@fixture/object-canvas': {
					Canvas: {
						ownerRenderer: 'dom',
						childRenderer: 'object',
						prop: 'children',
						server: 'omit-child',
					},
				},
			},
		},
	},
	router: {
		preHydrate: '/src/pre-hydrate.ts',
		routes: [new RenderRoute({ path: '/', entry: '/src/Page.tsrx' })],
	},
	server: { render: 'buffered' },
});
`,
	);
}

function clientOnlyRendererConfig(root: string, hmr: boolean) {
	return {
		plugins: [pluginOctane({ hmr })],
		resolve: {
			alias: {
				'@fixture/object-canvas': join(root, 'src/ObjectCanvas.tsrx'),
			},
		},
	};
}

describe('programmatic Rsbuild 2 integration', () => {
	let root: string;
	let linkedRoot: string;
	let linkedAction: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'octane-rsbuild-build-'));
		linkedRoot = mkdtempSync(join(tmpdir(), 'octane-rsbuild-linked-'));
		write(
			linkedRoot,
			'package.json',
			JSON.stringify({
				name: '@fixture/octane-actions',
				private: true,
				type: 'module',
				exports: './src/index.tsx',
				peerDependencies: { octane: '*' },
			}) + '\n',
		);
		linkedAction = write(
			linkedRoot,
			'src/index.tsx',
			`module server {
	export async function linkedRpc(value: string) {
		return 'linked-rpc:' + value;
	}
}
`,
		);
		write(
			root,
			'package.json',
			JSON.stringify({
				name: 'octane-rsbuild-fixture',
				private: true,
				type: 'module',
				dependencies: { '@fixture/octane-actions': 'workspace:*' },
			}) + '\n',
		);
		write(
			root,
			'tsconfig.json',
			JSON.stringify({ compilerOptions: { allowJs: true, moduleResolution: 'Bundler' } }) + '\n',
		);
		link(root, 'octane', join(repositoryRoot, 'packages/octane'));
		link(root, '@octanejs/rsbuild-plugin', join(repositoryRoot, 'packages/rsbuild-plugin-octane'));
		link(root, '@fixture/octane-actions', linkedRoot);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
		rmSync(linkedRoot, { recursive: true, force: true });
	});

	it('preserves user entries and compiles TSRX without an Octane app config', async () => {
		write(
			root,
			'src/App.tsrx',
			`import { useState } from 'octane';

export function App() @{
	const [value] = useState('compiler-only');
	<main data-rsbuild-compiler-only>{value as string}</main>
}
`,
		);
		write(root, 'src/index.js', `export { App } from './App.tsrx';\n`);

		await build(root, {
			plugins: [pluginOctane({ hmr: false })],
			source: { entry: { custom: './src/index.js' } },
			output: {
				distPath: { root: 'dist-compiler' },
				minify: false,
				sourceMap: { js: 'source-map' },
			},
		});

		const outputRoot = join(root, 'dist-compiler');
		const files = listFiles(outputRoot);
		expect(files.some((file) => /custom(?:\.[^.]+)?\.js$/.test(file))).toBe(true);
		expect(files.some((file) => file.endsWith('.js.map'))).toBe(true);
		expect(readJavaScript(outputRoot)).toContain('data-rsbuild-compiler-only');
		expect(files).not.toContain('server/entry.js');
	}, 60_000);

	it('evaluates a hot TSRX module alongside the React plugin', async () => {
		const previousNodeEnv = process.env.NODE_ENV;
		process.env.NODE_ENV = 'development';
		let page: import('playwright').Page | undefined;
		let closeServer: (() => Promise<void>) | undefined;
		try {
			link(root, 'react', realpathSync(join(repositoryRoot, 'packages/octane/node_modules/react')));
			link(
				root,
				'react-dom',
				realpathSync(join(repositoryRoot, 'packages/octane/node_modules/react-dom')),
			);
			rmSync(join(root, 'node_modules/octane'), { recursive: true, force: true });
			write(
				root,
				'node_modules/octane/package.json',
				JSON.stringify({
					name: 'octane',
					exports: { '.': './index.cjs', './internal/client': './index.cjs' },
				}) + '\n',
			);
			write(
				root,
				'node_modules/octane/index.cjs',
				`module.exports = new Proxy({}, {
	get(_target, name) {
		if (name === 'template') return (html) => html;
		return (...args) => args[0];
	},
});
`,
			);
			write(root, 'index.html', '<!doctype html><html><body><div id="root"></div></body></html>\n');
			write(
				root,
				'src/Counter.tsrx',
				`import { useState } from 'octane';

export function Counter(props: { start: number }) @{
	const [count, setCount] = useState(props.start);
	<button onClick={() => setCount(count + 1)}>{'clicks: ' + count}</button>
}
`,
			);
			write(
				root,
				'src/index.tsx',
				`import { Counter } from './Counter.tsrx';

document.querySelector('#root')!.textContent = typeof Counter;
`,
			);

			const instance = await createRsbuild({
				cwd: root,
				rsbuildConfig: {
					plugins: [pluginOctane({ requireDirective: true }), pluginReact()],
					dev: { lazyCompilation: false },
					server: { host: '127.0.0.1' },
				},
			});
			const started = await instance.startDevServer({ getPortSilently: true });
			closeServer = () => started.server.close();
			const browser = await getBrowser();
			page = await browser.newPage();
			const errors: string[] = [];
			page.on('pageerror', (error) => errors.push(String(error)));
			await page.goto(`http://127.0.0.1:${started.port}/`, { waitUntil: 'load' });
			expect(errors).toEqual([]);
			expect(await page.locator('#root').textContent()).toBe('function');
		} finally {
			await page?.close();
			await closeServer?.();
			if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
			else process.env.NODE_ENV = previousNodeEnv;
		}
	}, 60_000);

	it('builds routed client/server environments and serves the production SSR handler', async () => {
		writeRoutedApp(root);

		await build(root, {
			plugins: [pluginOctane({ hmr: false })],
			tools: {
				rspack(config: any, context: { environment: { name: string } }) {
					if (context.environment.name !== 'web') return;
					config.optimization ??= {};
					config.optimization.splitChunks = {
						chunks: 'async',
						minSize: 0,
						cacheGroups: {
							default: false,
							defaultVendors: false,
							octaneTestVendor: {
								test: /[\\/]vendor\.(?:css|js)$/,
								name: '0-vendor',
								chunks: 'async',
								enforce: true,
							},
						},
					};
				},
			},
		});

		const clientRoot = join(root, 'build/client');
		const serverRoot = join(root, 'build/server');
		const clientCode = readJavaScript(clientRoot);
		const serverCode = readJavaScript(serverRoot);
		expect(clientCode).not.toContain('/src/Page.tsrx#Page');
		expect(serverCode).not.toContain('/src/Page.tsrx#Page');
		expect(existsSync(join(clientRoot, 'index.html'))).toBe(false);
		expect(existsSync(join(serverRoot, 'entry.js'))).toBe(true);
		expect(existsSync(join(serverRoot, 'index.html'))).toBe(true);
		expect(existsSync(join(serverRoot, 'octane-client-assets.json'))).toBe(true);
		// Production browser output must not depend on Node's absent `process`
		// global when Octane selects its production runtime branches.
		expect(clientCode).not.toContain('process.env.NODE_ENV');
		// The integration pins production mode for the Node graph so this fold does
		// not depend on minification (the fixture opts out for both environments).
		expect(serverCode).not.toContain('process.env.NODE_ENV');
		expect(serverCode).not.toContain('octane SSR: pipe() may only be called once.');
		expect(serverCode).toContain('https://octanejs.dev/errors/');

		const html = readFileSync(join(serverRoot, 'index.html'), 'utf8');
		expect(html).toContain('data-octane-hydrate');
		expect(html).toContain('<!--ssr-head-->');
		expect(html).toContain('<!--ssr-body-->');

		const assetMap = JSON.parse(
			readFileSync(join(serverRoot, 'octane-client-assets.json'), 'utf8'),
		);
		expect(assetMap['/src/Page.tsrx']).toEqual({
			js: expect.stringMatching(/\.js$/),
			css: [
				expect.stringMatching(/\.css$/),
				expect.stringMatching(/\.css$/),
				expect.stringMatching(/\.css$/),
			],
		});
		expect(assetMap['/src/Page.tsrx'].js).not.toContain('0-vendor');
		expect(assetMap['/src/Page.tsrx'].css.some((file: string) => file.includes('0-vendor'))).toBe(
			true,
		);
		expect(existsSync(join(clientRoot, assetMap['/src/Page.tsrx'].js))).toBe(true);
		for (const cssFile of assetMap['/src/Page.tsrx'].css) {
			expect(existsSync(join(clientRoot, cssFile))).toBe(true);
		}
		const deferredCss = listFiles(clientRoot).find(
			(file) =>
				file.endsWith('.css') &&
				readFileSync(join(clientRoot, file), 'utf8').includes('.rsbuild-deferred-hydration-proof'),
		);
		const deferredJavaScript = listFiles(clientRoot).find(
			(file) =>
				file.endsWith('.js') &&
				readFileSync(join(clientRoot, file), 'utf8').includes(
					'rsbuild-deferred-hydration-chunk-proof',
				),
		);
		expect(deferredCss).toBeTruthy();
		expect(deferredJavaScript).toBeTruthy();
		expect(assetMap['/src/Page.tsrx'].css).toContain(deferredCss);
		expect(assetMap['/src/Page.tsrx'].js).not.toBe(deferredJavaScript);
		const layoutDeferredCss = listFiles(clientRoot).find(
			(file) =>
				file.endsWith('.css') &&
				readFileSync(join(clientRoot, file), 'utf8').includes(
					'.rsbuild-layout-deferred-hydration-proof',
				),
		);
		const layoutDeferredJavaScript = listFiles(clientRoot).find(
			(file) =>
				file.endsWith('.js') &&
				readFileSync(join(clientRoot, file), 'utf8').includes(
					'rsbuild-layout-deferred-hydration-chunk-proof',
				),
		);
		expect(layoutDeferredCss).toBeTruthy();
		expect(layoutDeferredJavaScript).toBeTruthy();
		expect(assetMap['/src/Layout.tsrx'].css).toContain(layoutDeferredCss);
		expect(assetMap['/src/Layout.tsrx'].js).not.toBe(layoutDeferredJavaScript);

		const entry = pathToFileURL(join(serverRoot, 'entry.js'));
		entry.searchParams.set('test', String(Date.now()));
		const server = (await import(entry.href)) as {
			handler: (request: Request) => Promise<Response>;
		};
		expect(Object.keys(server)).toContain('handler');
		expect(server.handler).toBeTypeOf('function');
		const response = await server.handler(new Request('http://example.test/'));
		const body = await response.text();
		expect(response.status).toBe(200);
		expect(body).toContain('data-rsbuild-ssr="ready"');
		expect(body).toContain('data-descriptor-slot="marked"');
		expect(body).toContain('Rsbuild route');
		expect(body).toContain('rsbuild-layout-deferred-hydration-chunk-proof: 0');
		for (const cssFile of assetMap['/src/Page.tsrx'].css) expect(body).toContain(cssFile);
		expect(body).toContain(`<link rel="stylesheet" href="/${layoutDeferredCss}">`);
		expect(body).toContain(`<link rel="modulepreload" href="/${assetMap['/src/Page.tsrx'].js}">`);
		expect(body).not.toContain(`<link rel="modulepreload" href="/${deferredJavaScript}">`);
		expect(body).not.toContain(`<link rel="modulepreload" href="/${layoutDeferredJavaScript}">`);
		expect(body).toContain('id="__octane_data"');
		expect(body).not.toContain('<!--ssr-body-->');

		for (const [id, exportName, value, expected] of [
			['/src/actions.tsrx', 'projectRpc', 'project', 'project-rpc:project'],
			[
				realpathSync(linkedAction).replaceAll('\\', '/'),
				'linkedRpc',
				'linked',
				'linked-rpc:linked',
			],
		]) {
			const hash = createHash('sha256').update(`${id}#${exportName}`).digest('hex').slice(0, 8);
			const rpcResponse = await server.handler(
				new Request(`http://example.test/_$_ripple_rpc_$_/${hash}`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					// devalue.stringify([value])
					body: `[[1],${JSON.stringify(value)}]`,
				}),
			);
			expect(rpcResponse.status, id).toBe(200);
			const encoded = JSON.parse(await rpcResponse.text());
			expect(encoded[encoded[0].value]).toBe(expected);
		}

		const projectRpcHash = createHash('sha256')
			.update('/src/actions.tsrx#projectRpc')
			.digest('hex')
			.slice(0, 8);
		const rpcSecurityScenarios: Array<{
			name: string;
			method: string;
			headers: HeadersInit;
			body?: string;
			status: number;
		}> = [
			{
				name: 'non-POST request',
				method: 'GET',
				headers: {},
				status: 405,
			},
			{
				name: 'non-JSON content type',
				method: 'POST',
				headers: { 'Content-Type': 'text/plain' },
				body: '[[1],"invalid"]',
				status: 415,
			},
			{
				name: 'cross-origin request',
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Origin: 'https://attacker.test',
				},
				body: '[[1],"invalid"]',
				status: 403,
			},
			{
				name: 'malformed JSON',
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: '{',
				status: 400,
			},
			{
				name: 'application authorization rejection',
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'x-fixture-rpc-authorization': 'deny',
				},
				body: '[[1],"unauthorized"]',
				status: 401,
			},
		];
		for (const scenario of rpcSecurityScenarios) {
			const rpcResponse = await server.handler(
				new Request(`http://example.test/_$_ripple_rpc_$_/${projectRpcHash}`, {
					method: scenario.method,
					headers: scenario.headers,
					...(scenario.body === undefined ? {} : { body: scenario.body }),
				}),
			);
			expect(rpcResponse.status, scenario.name).toBe(scenario.status);
		}
	}, 120_000);

	it("opens the config's data store per request, seeds the page, and hydrates from the seed", async () => {
		writeDataApp(root);
		await build(root, { plugins: [pluginOctane({ hmr: false })] });

		const fixture = globalThis as typeof globalThis & {
			__fixtureDataRequests?: string[];
			__fixtureStores?: Array<{ retired: boolean }>;
		};
		delete fixture.__fixtureDataRequests;
		delete fixture.__fixtureStores;
		const entry = pathToFileURL(join(root, 'build/server/entry.js'));
		entry.searchParams.set('data-test', String(Date.now()));
		const server = (await import(entry.href)) as {
			handler: (request: Request) => Promise<Response>;
		};
		const response = await server.handler(new Request('http://example.test/'));
		const html = await response.text();
		expect(response.status).toBe(200);
		expect(html).toContain('<li>Tides</li>');
		// The seed follows the page's content, just before </body>.
		const seedAt = html.indexOf('<script id="__octane_seed:data" type="application/json">');
		expect(seedAt).toBeGreaterThan(html.indexOf('<li>Kelp</li>'));
		expect(seedAt).toBeLessThan(html.lastIndexOf('</body>'));
		expect(fixture.__fixtureDataRequests).toEqual(['notes']);
		// One store for the request, retired once its response ended.
		expect(fixture.__fixtureStores).toHaveLength(1);
		expect(fixture.__fixtureStores![0]!.retired).toBe(true);

		const instance = await createRsbuild({
			cwd: root,
			rsbuildConfig: {
				plugins: [pluginOctane({ hmr: false })],
				dev: { lazyCompilation: false },
				mode: 'development',
				server: { host: '127.0.0.1' },
			} as any,
		});
		const started = await instance.startDevServer({ getPortSilently: true });
		let page: import('playwright').Page | undefined;
		try {
			const browser = await getBrowser();
			page = await browser.newPage();
			const errors: string[] = [];
			page.on('console', (message) => {
				if (message.type() === 'error') errors.push(message.text());
			});
			page.on('pageerror', (error) => errors.push('pageerror: ' + String(error)));
			await page.goto(`http://127.0.0.1:${started.port}/`, { waitUntil: 'load' });
			// Interactive once hydrated.
			await page.locator('[data-clicks]').click();
			await page.locator('[data-clicks]', { hasText: 'clicks 1' }).waitFor({ timeout: 30_000 });
			expect(await page.locator('[data-notes] li').allTextContents()).toEqual(['Tides', 'Kelp']);
			// The browser's store started from the seed, so it asked for nothing.
			expect(
				await page.evaluate(
					() => (globalThis as { __fixtureDataRequests?: string[] }).__fixtureDataRequests,
				),
			).toBeUndefined();
			expect(errors).toEqual([]);
		} finally {
			await page?.close();
			await started.server.close();
		}
	}, 180_000);

	it('serves a RouterRoute from the production handler and hydrates it in dev', async () => {
		writeRouterApp(root);
		await build(root, { plugins: [pluginOctane({ hmr: false })] });
		const entry = pathToFileURL(join(root, 'build/server/entry.js'));
		entry.searchParams.set('router-test', String(Date.now()));
		const server = (await import(entry.href)) as {
			handler: (request: Request) => Promise<Response>;
		};
		const response = await server.handler(new Request('http://example.test/'));
		const html = await response.text();
		expect(response.status).toBe(200);
		expect(html).toContain('<title>Home</title>');
		expect(html).toContain('id="__octane_seed:router"');
		const moved = await server.handler(new Request('http://example.test/old'));
		expect(moved.status).toBe(307);
		expect(moved.headers.get('location')).toBe('http://example.test/board/1');

		const instance = await createRsbuild({
			cwd: root,
			rsbuildConfig: {
				plugins: [pluginOctane({ hmr: false })],
				dev: { lazyCompilation: false },
				mode: 'development',
				server: { host: '127.0.0.1' },
			} as any,
		});
		const started = await instance.startDevServer({ getPortSilently: true });
		let page: import('playwright').Page | undefined;
		try {
			const browser = await getBrowser();
			page = await browser.newPage();
			const errors: string[] = [];
			page.on('console', (message) => {
				if (message.type() === 'error') errors.push(message.text());
			});
			page.on('pageerror', (error) => errors.push('pageerror: ' + String(error)));
			const loaderCalls = () =>
				page!.evaluate(() => (globalThis as { __loaderCalls?: string[] }).__loaderCalls);
			await page.goto(`http://127.0.0.1:${started.port}/`, { waitUntil: 'networkidle' });
			expect(await page.locator('[data-home]').textContent()).toBe('Home');
			// Hydration was seeded: the browser ran no loader.
			expect(await loaderCalls()).toBeUndefined();
			// Hydrated, so the link navigates in place and runs only the board's loader.
			await page.locator('#to-board').click();
			await page.locator('[data-board]', { hasText: 'Board 1' }).waitFor({ timeout: 30_000 });
			expect(await loaderCalls()).toEqual(['board']);
			expect(errors).toEqual([]);
		} finally {
			await page?.close();
			await started.server.close();
		}
	}, 180_000);

	it.each(['production', 'development'] as const)(
		'starts independent parts that share a component with their pages in %s',
		async (mode) => {
			writeIndependentApp(root);
			const production = mode === 'production';
			const instance = await createRsbuild({
				cwd: root,
				rsbuildConfig: {
					plugins: [pluginOctane({ hmr: !production })],
					// The pages never load this entry, so it doesn't bring them the component.
					environments: {
						web: { source: { entry: { admin: { import: './src/admin.ts', html: false } } } },
					},
					dev: { lazyCompilation: false },
					mode,
					server: { host: '127.0.0.1' },
					// From 2.4, Rspack moves shared CSS by itself, and that changes its order.
					splitChunks: false,
				} as any,
			});
			const page = await (await getBrowser()).newPage();
			let started: Awaited<ReturnType<typeof instance.startDevServer>> | undefined;
			try {
				let origin = 'http://example.test';
				if (production) {
					await instance.build();
					await serveBuild(page, origin, root);
				} else {
					started = await instance.startDevServer({ getPortSilently: true });
					origin = `http://127.0.0.1:${started.port}`;
				}
				// The page's own code comes last, so no part can count on it.
				let heldBack = 0;
				await page.route('**/*.js', async (route) => {
					const file = join(root, 'build/client', new URL(route.request().url()).pathname);
					const response = production ? undefined : await route.fetch();
					const body = response ? await response.text() : readFileSync(file, 'utf8');
					if (body.includes('data-independent-page')) {
						heldBack++;
						await new Promise((resolve) => setTimeout(resolve, 1_000));
					}
					await route.fulfill({ response, contentType: 'text/javascript', body });
				});
				const errors: string[] = [];
				page.on('console', (message) => {
					if (message.type() === 'error') errors.push(message.text());
				});
				page.on('pageerror', (error) => errors.push('pageerror: ' + String(error)));
				for (const [path, background] of [
					['/red', 'rgb(200, 0, 0)'],
					['/green', 'rgb(0, 200, 0)'],
				]) {
					heldBack = 0;
					await page.goto(origin + path);
					const ids = await page
						.locator('button')
						.evaluateAll((buttons) => buttons.map((button) => button.id));
					expect(new Set(ids).size).toBe(15);
					for (const id of ids.filter((id) => id !== 'page')) {
						const button = page.locator(`#${id}`);
						await button.click();
						await expect.poll(() => button.textContent(), { timeout: 20_000 }).toBe(`${id} 1`);
					}
					// Unlike the parts, the page doesn't keep a click that comes too early.
					const own = page.locator('#page');
					await expect
						.poll(async () => (await own.click(), own.textContent()), { timeout: 20_000 })
						.not.toBe('page 0');
					expect(
						await page.locator('#part-11-0').evaluate((button) => {
							const { color, backgroundColor } = getComputedStyle(button);
							return [color, backgroundColor];
						}),
					).toEqual(['rgb(1, 2, 3)', background]);
					expect(await page.evaluate(() => (globalThis as { countRuns?: number }).countRuns)).toBe(
						1,
					);
					expect(heldBack).toBeGreaterThan(0);
				}
				expect(errors).toEqual([]);
			} finally {
				await page.close();
				await started?.server.close();
			}
		},
		180_000,
	);

	it("links a page's stylesheets in the order in which Rspack loads them", async () => {
		writeStyledApp(root);
		const page = await (await getBrowser()).newPage();
		const origin = 'http://example.test';
		// The shared file's name comes last in the alphabet, the ones of the pages first.
		const card = { test: /card\.css$/, name: 'z-card', chunks: 'async', enforce: true };
		try {
			await build(root, {
				mode: 'production',
				plugins: [pluginOctane({ hmr: false })],
				splitChunks: { cacheGroups: { card } },
			});
			await serveBuild(page, origin, root);
			for (const [path, color] of [
				['/red', 'rgb(200, 0, 0)'],
				['/green', 'rgb(0, 200, 0)'],
			]) {
				await page.goto(origin + path);
				const colors = await page
					.locator('button')
					.evaluateAll((buttons) => buttons.map((button) => getComputedStyle(button).color));
				expect(colors).toEqual([color, 'rgb(2, 2, 2)', 'rgb(3, 3, 3)', 'rgb(4, 4, 4)']);
			}
		} finally {
			await page.close();
		}
	}, 120_000);

	it('emits stable client-only chunks and hydrates one adopted generic region', async () => {
		writeClientOnlyRendererApp(root);
		await build(root, clientOnlyRendererConfig(root, false));

		const clientRoot = join(root, 'build/client');
		const serverRoot = join(root, 'build/server');
		const clientReferenceId = 'octane-client-reference-v1:object:/src/Scene.object.tsrx';
		const clientReferenceManifest = JSON.parse(
			readFileSync(join(clientRoot, 'octane-client-references.json'), 'utf8'),
		);
		const reference = clientReferenceManifest.references[clientReferenceId];
		expect(clientReferenceManifest.version).toBe(1);
		expect(reference).toEqual({
			moduleId: '/src/Scene.object.tsrx',
			renderer: 'object',
			chunks: [...reference.chunks].sort(),
		});
		expect(reference.chunks.length).toBeGreaterThan(0);
		for (const chunk of reference.chunks) {
			expect(existsSync(join(clientRoot, chunk))).toBe(true);
		}

		const serverCode = readJavaScript(serverRoot);
		expect(serverCode).not.toContain('__rsbuildAuthoredSceneSetup');
		expect(serverCode).not.toContain('authored-rsbuild-client-scene');
		delete (globalThis as any).__rsbuildAuthoredSceneSetup;
		const entry = pathToFileURL(join(serverRoot, 'entry.js'));
		entry.searchParams.set('client-only-test', String(Date.now()));
		const server = (await import(entry.href)) as {
			handler: (request: Request) => Promise<Response>;
		};
		const response = await server.handler(new Request('http://example.test/'));
		const serverHtml = await response.text();
		expect(response.status).toBe(200);
		expect(serverHtml).toContain('data-rsbuild-client-only="ready"');
		expect(serverHtml).toContain('data-object-canvas-shell=""');
		expect(serverHtml).toContain('data-object-region="pending"');
		expect((globalThis as any).__rsbuildAuthoredSceneSetup).toBeUndefined();

		const instance = await createRsbuild({
			cwd: root,
			rsbuildConfig: {
				// This milestone proves renderer hydration/adoption against a real dev server.
				// Rspack HMR execution is covered by Milestone 8, so keep this
				// browser proof on the same production-compatible compile path as the build.
				...clientOnlyRendererConfig(root, false),
				dev: { lazyCompilation: false },
				mode: 'development',
				server: { host: '127.0.0.1' },
			},
		});
		const started = await instance.startDevServer({ getPortSilently: true });
		const origin = `http://127.0.0.1:${started.port}`;
		let page: import('playwright').Page | undefined;
		try {
			const browser = await getBrowser();
			page = await browser.newPage();
			const errors: string[] = [];
			page.on('console', (message) => {
				if (message.type() === 'error') errors.push(message.text());
			});
			page.on('pageerror', (error) => errors.push('pageerror: ' + String(error)));
			await page.goto(origin + '/', { waitUntil: 'load' });
			try {
				await page.locator('[data-object-region="ready"]').waitFor({ timeout: 30_000 });
			} catch (error) {
				const browserState = await page.evaluate(() => {
					const fixture = globalThis as typeof globalThis & {
						__rsbuildAuthoredSceneSetup?: number;
						__rsbuildObjectRegionCount?: number;
						__rsbuildObjectRootCount?: number;
						__rsbuildSsrCanvasShell?: Element | null;
					};
					return {
						authoredSceneSetup: fixture.__rsbuildAuthoredSceneSetup,
						capturedServerShell: !!fixture.__rsbuildSsrCanvasShell,
						readyState: document.readyState,
						regionCount: fixture.__rsbuildObjectRegionCount,
						rootCount: fixture.__rsbuildObjectRootCount,
					};
				});
				throw new Error(
					`Rsbuild Canvas did not become ready. State: ${JSON.stringify(browserState)}. Browser errors: ${JSON.stringify(errors)}. HTML: ${await page.content()}`,
					{ cause: error },
				);
			}
			await page.evaluate(
				() =>
					new Promise<void>((resolveFrame) =>
						requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame())),
					),
			);
			const proof = await page.evaluate(() => {
				const fixture = globalThis as typeof globalThis & {
					__rsbuildAuthoredSceneSetup?: number;
					__rsbuildObjectContainer?: {
						children: Array<{ type: string; children: Array<{ type: string }> }>;
						commits: unknown[];
					};
					__rsbuildObjectRegionCount?: number;
					__rsbuildObjectRootCount?: number;
					__rsbuildSsrCanvasShell?: Element | null;
				};
				const shell = document.querySelector('[data-object-canvas-shell]');
				return {
					adoptedServerShell: fixture.__rsbuildSsrCanvasShell === shell,
					authoredSceneSetup: fixture.__rsbuildAuthoredSceneSetup,
					commits: fixture.__rsbuildObjectContainer?.commits.length,
					regionCount: fixture.__rsbuildObjectRegionCount,
					rootCount: fixture.__rsbuildObjectRootCount,
					scene: fixture.__rsbuildObjectContainer?.children.map((child) => ({
						type: child.type,
						children: child.children.map((nested) => nested.type),
					})),
					shellCount: document.querySelectorAll('[data-object-canvas-shell]').length,
				};
			});
			expect(proof).toEqual({
				adoptedServerShell: true,
				authoredSceneSetup: 1,
				commits: 1,
				regionCount: 1,
				rootCount: 1,
				scene: [{ type: 'scene', children: ['mesh'] }],
				shellCount: 1,
			});
			expect(errors).toEqual([]);
		} finally {
			await page?.close();
			await started.server.close();
		}
	}, 180_000);

	it('streams routed HTML and server routes through the Rsbuild Environment API in dev', async () => {
		writeRoutedApp(root, 'streaming', { trustProxy: true });
		const instance = await createRsbuild({
			cwd: root,
			rsbuildConfig: {
				plugins: [pluginOctane()],
				server: { host: '127.0.0.1' },
			},
		});
		const started = await instance.startDevServer({ getPortSilently: true });
		const origin = `http://127.0.0.1:${started.port}`;

		try {
			const response = await fetch(`${origin}/`);
			const body = await response.text();
			expect(response.status).toBe(200);
			expect(response.headers.get('content-type')).toContain('text/html');
			expect(body).toContain('data-rsbuild-ssr="ready"');
			expect(body).toContain('data-octane-hydrate');
			expect(body).toContain('id="__octane_data"');

			const script = body.match(/<script[^>]+data-octane-hydrate[^>]+src="([^"]+)"/i)?.[1];
			expect(script).toBeTruthy();
			const assetResponse = await fetch(new URL(script!, origin));
			expect(assetResponse.status).toBe(200);
			expect(assetResponse.headers.get('content-type')).toMatch(/javascript/);

			const publicResponse = await fetch(`${origin}/favicon.svg`);
			expect(publicResponse.status).toBe(200);
			expect(await publicResponse.text()).toContain('data-rsbuild-public="ready"');

			const apiResponse = await fetch(`${origin}/api/health`);
			expect(apiResponse.status).toBe(200);
			expect(await apiResponse.json()).toEqual({
				ok: true,
				integration: 'rsbuild',
				rpc: false,
				origin,
			});
			const proxiedResponse = await fetch(`${origin}/api/health`, {
				headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'app.example.com' },
			});
			expect((await proxiedResponse.json()).origin).toBe('https://app.example.com');
			// The whole path is //evil.example/api/health, which no route matches.
			const hostShapedPath = await fetch(`${origin}//evil.example/api/health`);
			expect(hostShapedPath.status).toBe(404);
			expect(await hostShapedPath.text()).not.toContain('"integration":"rsbuild"');

			write(
				root,
				'src/Page.tsrx',
				`import './page.css';

export function Page() @{
	<main class="route" data-rsbuild-ssr="updated">Updated Rsbuild route</main>
}
`,
			);
			let updatedBody = '';
			// The rebuild takes ~1s on an idle machine, but this suite shares the
			// box with the rest of the full run. Poll well inside the case budget
			// so a saturated machine reports the real HTML rather than a stale one.
			const deadline = Date.now() + 60_000;
			while (Date.now() < deadline) {
				await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
				updatedBody = await (await fetch(`${origin}/`)).text();
				if (updatedBody.includes('Updated Rsbuild route')) break;
			}
			expect(updatedBody).toContain('data-rsbuild-ssr="updated"');
			expect(updatedBody).toContain('Updated Rsbuild route');
		} finally {
			await started.server.close();
		}
	}, 120_000);
});
