// The production hydrate entry ships only what its client graph uses: a void
// root when every page and layout is a proven void `@{}` body, and no root
// boundary, independent island or streamed signal code the build never compiled.
// Controls keep the general entry whenever a proof or a feature is missing.
import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { build, type Plugin } from 'vite';
import type { Page } from 'playwright';
import { launchBrowser } from '../../../../test-utils/playwright-browser.js';
import { createTempProject } from '../../../octane/tests/_temp-project.js';
import { createNodeServer } from '../../../app-core/src/server/node-http.js';

const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
const repoRoot = path.resolve(packageRoot, '../..');
const projects: Array<ReturnType<typeof createTempProject>> = [];

afterAll(() => {
	for (const project of projects) project.dispose();
});

const files = {
	'index.html': `<!doctype html>
<html><head><!--ssr-head--></head><body><div id="root"><!--ssr-body--></div></body></html>`,
	'vite.config.ts': `import { defineConfig } from 'vite';
import { octane } from '@octanejs/vite-plugin';
export default defineConfig({ plugins: [octane()], logLevel: 'silent' });`,
	'octane.config.ts': `import { defineConfig, RenderRoute } from '@octanejs/vite-plugin';
export default defineConfig({
	router: {
		routes: [
			new RenderRoute({ path: '/', entry: ['Page', '/src/Page.tsrx'] }),
			new RenderRoute({ path: '/bare', entry: '/src/Bare.tsrx' }),
		],
	},
});`,
	'src/Page.tsrx': `import { useState } from 'octane';
export function Page({ url }) @{
  const [count, setCount] = useState(0);
  <button type="button" data-url={url as string} onClick={() => setCount(count + 1)}>{\`Count \${count}\`}</button>
}`,
	'src/Bare.tsrx': `export default function Bare() @{
  <p>{'Bare'}</p>
}`,
};

type Graph = Map<string, { rendered: string[]; dynamicImports: string[]; facade: string | null }>;

async function buildProject(overrides: Record<string, string> = {}) {
	const project = createTempProject('octane-vite-hydrate-entry');
	projects.push(project);
	const root = project.root;
	for (const [file, contents] of Object.entries({ ...files, ...overrides })) {
		fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		fs.writeFileSync(path.join(root, file), contents);
	}
	const link = (name: string, target: string) => {
		const destination = path.join(root, 'node_modules', name);
		fs.mkdirSync(path.dirname(destination), { recursive: true });
		fs.symlinkSync(target, destination, 'dir');
	};
	link('octane', path.join(repoRoot, 'packages/octane'));
	link('@octanejs/vite-plugin', packageRoot);
	link('vite', path.join(packageRoot, 'node_modules/vite'));
	const graph: Graph = new Map();
	const probe: Plugin = {
		name: 'hydrate-entry-probe',
		generateBundle(_options, bundle) {
			if (this.environment?.config?.consumer === 'server') return;
			for (const output of Object.values(bundle)) {
				if (output.type !== 'chunk') continue;
				graph.set(output.fileName, {
					rendered: Object.entries(output.modules)
						.filter(([, module]) => module.renderedLength > 0)
						.map(([id]) => id),
					dynamicImports: output.dynamicImports,
					facade: output.facadeModuleId,
				});
			}
		},
	};
	await build({ root, logLevel: 'silent', plugins: [probe] });
	const renders = (module: RegExp) =>
		[...graph.values()].some((chunk) => chunk.rendered.some((id) => module.test(id)));
	return { root, graph, renders };
}

const returnReconciliation = /packages\/octane\/src\/runtime\/child-slots\.ts$/;
const streamedSignals = /packages\/octane\/src\/hydration\/streamed-signals\.ts$/;
const independentHydration = /packages\/octane\/src\/hydration\/independent[^/]*\.ts$/;

// Open `/` from the production server in a browser, with every logged error.
async function withPage(
	root: string,
	visit: (page: Page, errors: string[], origin: string) => Promise<void>,
	waitUntil: 'networkidle' | 'commit' = 'networkidle',
) {
	const { handler } = await import(pathToFileURL(path.join(root, 'dist/server/entry.js')).href);
	const server: Server = createNodeServer(handler, {
		staticDir: path.join(root, 'dist/client'),
	}).listen(0);
	await once(server, 'listening');
	const browser = await launchBrowser({ headless: true });
	try {
		const page = await browser.newPage();
		const errors: string[] = [];
		page.on('pageerror', (error) => errors.push(error.message));
		page.on('console', (message) => {
			if (message.type() === 'error') errors.push(message.text());
		});
		const address = server.address();
		const origin = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
		await page.goto(origin + '/', { waitUntil });
		await visit(page, errors, origin);
	} finally {
		await browser.close();
		await new Promise((resolve) => server.close(resolve));
	}
}

// Load `/` and `/bare` from the production server: the server button is adopted
// and live, its page props arrive, and nothing logs an error.
async function expectHydrates(root: string, buttonSelector: string) {
	await withPage(root, async (page, errors, origin) => {
		const button = page.locator(buttonSelector);
		await button.evaluate((element) => ((globalThis as any).__serverButton = element));
		await button.click();
		await expect.poll(() => button.textContent()).toBe('Count 1');
		// Hydration adopted the server button rather than replacing it.
		expect(await button.evaluate((element) => element === (globalThis as any).__serverButton)).toBe(
			true,
		);
		expect(await button.getAttribute('data-url')).toBe('/');
		await page.goto(origin + '/bare', { waitUntil: 'networkidle' });
		expect(await page.locator('p').textContent()).toBe('Bare');
		expect(errors).toEqual([]);
	});
}

describe('production hydrate entry features', { timeout: 180_000 }, () => {
	it('hydrates proven void pages without optional runtime code', async () => {
		const { root, graph, renders } = await buildProject();
		expect(renders(returnReconciliation)).toBe(false);
		expect(renders(streamedSignals)).toBe(false);
		expect(renders(independentHydration)).toBe(false);
		// The entry lazily loads only the app's own route modules.
		const entry = [...graph.values()].find((chunk) => chunk.facade === '\0virtual:octane-hydrate')!;
		expect(
			entry.dynamicImports.map((file) => graph.get(file)?.facade?.replace(root, '')).sort(),
		).toEqual(['/src/Bare.tsrx', '/src/Page.tsrx']);

		await expectHydrates(root, 'button');
	});

	it('hydrates a page through its layout on a void root', async () => {
		const { root } = await buildProject({
			'octane.config.ts': `import { defineConfig, RenderRoute } from '@octanejs/vite-plugin';
export default defineConfig({
	router: {
		routes: [
			new RenderRoute({ path: '/', entry: ['Page', '/src/Page.tsrx'], layout: '/src/Layout.tsrx' }),
			new RenderRoute({ path: '/bare', entry: '/src/Bare.tsrx', layout: '/src/Layout.tsrx' }),
		],
	},
});`,
			'src/Layout.tsrx': `export default function Layout({ children }) @{
  <main>{children}</main>
}`,
		});
		await expectHydrates(root, 'main > button');
	});

	it('keeps return reconciliation when any routed component returns a value', async () => {
		const { renders } = await buildProject({
			'src/Bare.tsrx': `export default function Bare() {
  return 'Bare';
}`,
		});
		expect(renders(returnReconciliation)).toBe(true);
	});

	// The external import also proves the build walks past modules it cannot load.
	it('keeps streamed signal hydration when a compiled module declares signals', async () => {
		const { renders } = await buildProject({
			'src/state.tsrx': `import 'https://cdn.example.test/analytics.js';
import { signal$ } from 'octane/signals';
export const count$ = signal$(1);`,
			'src/Bare.tsrx': `import { count$ } from './state.tsrx';
export default function Bare() @{
  <p>{\`\${count$.get()}\`}</p>
}`,
		});
		expect(renders(streamedSignals)).toBe(true);
	});

	// The entry starts once the response is complete, so everything before is typed
	// without the client code. The input arrives after the shell.
	it('keeps what is typed into an input that streams in late', async () => {
		const gates = { field: Promise.withResolvers<string>(), end: Promise.withResolvers<string>() };
		(globalThis as any).__lateInputGates = gates;
		const { root } = await buildProject({
			'src/Page.tsrx': `import { Suspense, use } from 'octane';
import { signal$ } from 'octane/signals';
const draft$ = signal$('server');
const loaded = {};
const read = (name) => (loaded[name] ??= globalThis.__lateInputGates?.[name].promise ?? Promise.resolve(name));
function Field() @{ <label>{use(read('field')) as string}<input value={draft$} /></label> }
function End() @{ <p>{use(read('end')) as string}</p> }
export function Page() @{
  <main>
    <output>{draft$}</output>
    <Suspense fallback={<i>wait</i>}><Field /></Suspense>
    <Suspense fallback={<i>wait</i>}><End /></Suspense>
  </main>
}`,
		});
		await withPage(
			root,
			async (page, errors) => {
				await page.locator('output').waitFor();
				const input = page.locator('input');
				expect(await input.count()).toBe(0);
				gates.field.resolve('field');
				await input.fill('typed');
				expect(await page.evaluate(() => document.readyState)).toBe('loading');
				expect(await page.locator('output').textContent()).toBe('server');
				gates.end.resolve('end');
				await expect.poll(() => page.locator('output').textContent()).toBe('typed');
				expect(await input.inputValue()).toBe('typed');
				expect(errors).toEqual([]);
			},
			'commit',
		);
	});

	const independentPage = {
		'src/Count.tsrx': `import { useState } from 'octane';
export function Count({ id, children }) @{
  const [count, setCount] = useState(0);
  <section>
    <button id={id as string} type="button" onClick={() => setCount(count + 1)}>{\`\${id} \${count}\`}</button>
    {children}
  </section>
}`,
		'src/Price.tsrx': `export function Price() @{ <p>{'Price'}</p> }`,
		'src/Page.tsrx': `import { Hydrate } from 'octane';
import { interaction, load } from 'octane/hydration';
import { Count } from './Count.tsrx';
import { Price } from './Price.tsrx';
export function Page() @{
  <main>
    <Price />
    <Count id="page" />
    <Hydrate independent when={load()}><Count id="loaded" /></Hydrate>
    <Hydrate independent when={interaction()}><Count id="clicked" /></Hydrate>
    <Hydrate independent when={load()}>
      <Count id="outer"><Hydrate independent when={interaction()}><Count id="inner" /></Hydrate></Count>
    </Hydrate>
  </main>
}`,
	};

	it('starts a page with independent parts when no module uses signals', async () => {
		const { root, renders } = await buildProject(independentPage);
		expect(renders(independentHydration)).toBe(true);
		expect(renders(streamedSignals)).toBe(false);
		await withPage(root, async (page, errors) => {
			for (const id of ['page', 'loaded', 'clicked', 'outer', 'inner']) {
				const button = page.locator(`#${id}`);
				await button.click();
				await expect.poll(() => button.textContent()).toBe(`${id} 1`);
			}
			expect(errors).toEqual([]);
		});
	});

	it('starts each of twelve independent parts with its own code', async () => {
		// Parts 1 and 11 have another part inside.
		const inner = (id: string) =>
			`<Hydrate independent when={interaction()}><Count id="${id}" /></Hydrate>`;
		const parts = Array.from({ length: 12 }, (_, index) => {
			const nested = index === 1 || index === 11 ? inner(`part-${index}-0`) : '';
			return `<Hydrate independent when={load()}><Count id="part-${index}">${nested}</Count></Hydrate>`;
		});
		const { root } = await buildProject({
			...independentPage,
			'src/Page.tsrx': `import { Hydrate } from 'octane';
import { interaction, load } from 'octane/hydration';
import { Count } from './Count.tsrx';
export function Page() @{ <main>${parts.join('')}</main> }`,
			// Vite sorts the chunks by file name, and here 1.0, 10 and 11 come before 1.
			'vite.config.ts': `import { defineConfig } from 'vite';
import { octane } from '@octanejs/vite-plugin';
const chunkFileNames = ({ facadeModuleId }) => {
	const part = facadeModuleId?.split('octane-hydrate=')[1] ?? '';
	return \`assets/\${9 - part.length}-[hash].js\`;
};
export default defineConfig({
	plugins: [octane()],
	logLevel: 'silent',
	build: { rollupOptions: { output: { chunkFileNames } } },
});`,
		});
		await withPage(root, async (page, errors) => {
			const ids = await page.locator('button').evaluateAll((all) => all.map((button) => button.id));
			expect(new Set(ids).size).toBe(14);
			for (const id of ids) {
				const button = page.locator(`#${id}`);
				await button.click();
				await expect.poll(() => button.textContent()).toBe(`${id} 1`);
			}
			expect(errors).toEqual([]);
		});
	});

	it('reports signals that only the server build has', async () => {
		const { root, renders } = await buildProject({
			...independentPage,
			'src/Price.server.tsrx': `import { query$ } from 'octane/signals';
const price$ = query$(() => 'tea', async (name) => name + ' 3', { key: 'price' });
export function Price() @{ <p>{price$}</p> }`,
			'vite.config.ts': `import { defineConfig } from 'vite';
import { octane } from '@octanejs/vite-plugin';
const serverPrice = {
	name: 'server-price',
	enforce: 'pre',
	resolveId(id, importer) {
		if (id === './Price.tsrx' && this.environment.config.consumer === 'server')
			return this.resolve('./Price.server.tsrx', importer);
	},
};
export default defineConfig({ plugins: [serverPrice, octane()], logLevel: 'silent' });`,
		});
		expect(renders(streamedSignals)).toBe(false);
		await withPage(root, async (_page, errors) => {
			expect(errors).toHaveLength(1);
			expect(errors[0]).toContain('Streamed signals reached a client build that compiled none.');
		});
	});
});
