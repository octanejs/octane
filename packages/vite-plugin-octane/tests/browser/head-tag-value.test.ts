// The report about a tag that stays in the page, from the dev server's generated
// entry. It calls the page inside a wrapper, so the page has no scope of its own.
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { createServer } from 'vite';
import { launchBrowser } from '../../../../test-utils/playwright-browser.js';
import { createTempProject } from '../../../octane/tests/_temp-project.js';

const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
const files = {
	'index.html': `<!doctype html>
<html><head><!--ssr-head--></head><body><div id="root"><!--ssr-body--></div></body></html>`,
	'vite.config.ts': `import { defineConfig } from 'vite';
import { octane } from '@octanejs/vite-plugin';
export default defineConfig({ plugins: [octane()] });`,
	'octane.config.ts': `import { defineConfig, RenderRoute } from '@octanejs/vite-plugin';
const entry = '/src/Page.tsrx';
export default defineConfig({ router: { routes: [
	new RenderRoute({ path: '/', entry }),
	new RenderRoute({ path: '/layout', entry, layout: '/src/Layout.tsrx' }),
] } });`,
	'src/Page.tsrx': `const tags = ['og:title', 'og:type', 'og:url'];
function Row({ name }) @{
	<li>{name && <meta name={name} />}</li>
}
export function Page({ url }) @{
	<main>
		{url && <link rel="canonical" href={String(url)} />}
		<ul>{tags.map((tag) => <li key={tag}>{url && <meta property={tag} />}</li>)}</ul>
		<Row name="robots" />
	</main>
}`,
	'src/Layout.tsrx': `export function Layout({ url, children }) @{
	<section>
		{url && <meta name="layout" />}
		{children}
	</section>
}`,
};

it('names the place in the page and in its layout', { timeout: 180_000 }, async () => {
	const project = createTempProject('octane-vite-head-tag');
	let server: Awaited<ReturnType<typeof createServer>> | undefined;
	let browser: Awaited<ReturnType<typeof launchBrowser>> | undefined;
	try {
		for (const [file, contents] of Object.entries(files)) {
			mkdirSync(dirname(join(project.root, file)), { recursive: true });
			writeFileSync(join(project.root, file), contents);
		}
		for (const [name, target] of [
			['octane', join(packageRoot, '../octane')],
			['@octanejs/vite-plugin', packageRoot],
			['vite', join(packageRoot, 'node_modules/vite')],
		]) {
			const link = join(project.root, 'node_modules', name);
			mkdirSync(dirname(link), { recursive: true });
			symlinkSync(target, link, 'dir');
		}
		server = await createServer({
			root: project.root,
			logLevel: 'silent',
			server: { host: '127.0.0.1', port: 0 },
		});
		await server.listen();
		const address = server.httpServer!.address();
		if (!address || typeof address !== 'object') throw new Error('dev server has no address');
		browser = await launchBrowser({ headless: true });

		const page = [
			'<link rel="canonical"> stays in the page, outside of the <head>, in the <main> at /src/Page.tsrx:6:1. It is a JSX value.',
			'<meta property="og:title"> (and 2 more like it) stays in the page, outside of the <head>, in the <li> at /src/Page.tsrx:8:25. It is a JSX value.',
			'<meta name="robots"> stays in the page, outside of the <head>, in the <li> at /src/Page.tsrx:3:1. It is a JSX value that is rendered by <Row> (/src/Page.tsrx:2:0), or passed to it.',
		];
		const layout =
			'<meta name="layout"> stays in the page, outside of the <head>, in the <section> at /src/Layout.tsrx:2:1. It is a JSX value.';
		for (const [path, expected] of [
			['/', page],
			['/layout', [...page, layout]],
		] as const) {
			const tab = await browser.newPage();
			const messages: string[] = [];
			tab.on('console', (message) => {
				if (message.type() === 'error') messages.push(message.text());
			});
			tab.on('pageerror', (error) => messages.push(error.message));
			await tab.goto(`http://127.0.0.1:${address.port}${path}`, { waitUntil: 'networkidle' });
			const reports = () =>
				messages.map((text) => /^Octane: (.*) React moves/.exec(text)?.[1] ?? text).sort();
			await expect.poll(reports, { timeout: 30_000 }).toEqual([...expected].sort());
		}
	} finally {
		await browser?.close();
		await server?.close();
		project.dispose();
	}
});
