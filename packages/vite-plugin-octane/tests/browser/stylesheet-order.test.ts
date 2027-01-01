// Pages import their own CSS before or after a shared component, whose CSS is then a file of
// its own. All rules are equally strong, so the stylesheet that comes last wins. The dev
// server adds them in the order of the imports; a production build has to link them that way.
import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { build, createServer } from 'vite';
import { launchBrowser } from '../../../../test-utils/playwright-browser.js';
import { createTempProject } from '../../../octane/tests/_temp-project.js';
import { createNodeServer } from '../../../app-core/src/server/node-http.js';

const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
const repoRoot = path.resolve(packageRoot, '../..');
const projects: Array<ReturnType<typeof createTempProject>> = [];

afterAll(() => {
	for (const project of projects) project.dispose();
});

const note = (name: string) => `import './${name}Note.css';
export function ${name}Note() @{ <p class="${name}">{'note'}</p> }`;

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
			new RenderRoute({ path: '/before', entry: '/src/Before.tsrx' }),
			new RenderRoute({ path: '/after', entry: '/src/After.tsrx' }),
			new RenderRoute({ path: '/block', entry: '/src/Block.tsrx' }),
		],
	},
});`,
	'src/card.css': '.card { color: rgb(1, 1, 1); }',
	'src/Before.css': '.card { color: rgb(2, 2, 2); }',
	'src/After.css': '.card { color: rgb(3, 3, 3); }',
	'src/Block.css': '.card { color: rgb(4, 4, 4); }',
	'src/BeforeNote.css': '.Before { margin: 1px; }',
	'src/AfterNote.css': '.After { margin: 1px; }',
	'src/text.css': '.text { margin: 1px; }',
	'src/Card.tsrx': `import './card.css';
export function Card() @{ <button class="card" type="button">{'card'}</button> }`,
	'src/BeforeNote.tsrx': note('Before'),
	'src/AfterNote.tsrx': note('After'),
	// Only this page has its note, so the note's CSS is in the page's own file.
	'src/Before.tsrx': `import './Before.css';
import { Card } from './Card.tsrx';
import { BeforeNote } from './BeforeNote.tsrx';
export function Before() @{ <main><Card /><BeforeNote /></main> }`,
	// The first two imports are strings and add no rules to the page.
	'src/After.tsrx': `import text from './text.css?inline';
import url from './text.css?url';
import { Card } from './Card.tsrx';
import { AfterNote } from './AfterNote.tsrx';
import './After.css';
export function After() @{ <main data-text={text} data-url={url}><Card /><AfterNote /></main> }`,
	'src/Late.tsrx': `import { Card } from './Card.tsrx';
import './Block.css';
export function Late() @{ <Card /> }`,
	'src/Block.tsrx': `import { Hydrate } from 'octane';
import { load } from 'octane/hydration';
import { Late } from './Late.tsrx';
export function Block() @{ <main><Hydrate when={load()}><Late /></Hydrate></main> }`,
};

function createProject() {
	const project = createTempProject('octane-vite-stylesheet-order');
	projects.push(project);
	const root = project.root;
	for (const [file, contents] of Object.entries(files)) {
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
	return root;
}

async function expectColors(address: ReturnType<Server['address']>) {
	const port = typeof address === 'object' && address ? address.port : 0;
	const browser = await launchBrowser({ headless: true });
	try {
		const page = await browser.newPage();
		const colors: Record<string, string> = {};
		for (const path of ['/before', '/after', '/block']) {
			await page.goto(`http://127.0.0.1:${port}${path}`, { waitUntil: 'networkidle' });
			colors[path] = await page
				.locator('.card')
				.evaluate((button) => getComputedStyle(button).color);
		}
		expect(colors).toEqual({
			'/before': 'rgb(1, 1, 1)',
			'/after': 'rgb(3, 3, 3)',
			'/block': 'rgb(4, 4, 4)',
		});
	} finally {
		await browser.close();
	}
}

describe('stylesheet order', { timeout: 180_000 }, () => {
	it('follows the imports in a production build', async () => {
		const root = createProject();
		await build({ root, logLevel: 'silent' });
		const { handler } = await import(pathToFileURL(path.join(root, 'dist/server/entry.js')).href);
		const server: Server = createNodeServer(handler, {
			staticDir: path.join(root, 'dist/client'),
		}).listen(0);
		await once(server, 'listening');
		try {
			await expectColors(server.address());
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	});

	it('follows them on the dev server', async () => {
		const server = await createServer({
			root: createProject(),
			logLevel: 'silent',
			server: { host: '127.0.0.1', port: 0 },
		});
		await server.listen();
		try {
			await expectColors(server.httpServer!.address() as ReturnType<Server['address']>);
		} finally {
			await server.close();
		}
	});
});
