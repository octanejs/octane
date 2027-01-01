// An app can put its modules into chunks of its own. The chunk that starts a page must not
// run app code early, so the build stops if a group takes in what that chunk needs. It only
// warns about independent parts, because a browser-only app runs them from any chunk.
import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, type Rollup } from 'vite';
import { octane as compiler } from 'octane/compiler/vite';
import { createTempProject } from '../../octane/tests/_temp-project.js';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const projects: Array<ReturnType<typeof createTempProject>> = [];

afterAll(() => {
	for (const project of projects) project.dispose();
});

const files = {
	'index.html': `<!doctype html>
<html><head><!--ssr-head--></head><body><div id="root"><!--ssr-body--></div></body></html>`,
	'vite.config.ts': `import { octane } from '@octanejs/vite-plugin';
export default { plugins: [octane()] };`,
	'octane.config.ts': `import { defineConfig, RenderRoute } from '@octanejs/vite-plugin';
export default defineConfig({
	router: {
		routes: [
			new RenderRoute({ path: '/one', entry: '/src/One.tsrx' }),
			new RenderRoute({ path: '/two', entry: '/src/Two.tsrx' }),
		],
	},
});`,
	'src/main.ts': `import { One } from './One.tsrx';
console.log(One);`,
	'src/Card.tsrx': `import { Hydrate } from 'octane';
import { load } from 'octane/hydration';
import { Late } from './Late.tsrx';
export function Card() @{ <section>{'card'}<Hydrate when={load()}><Late /></Hydrate></section> }`,
	'src/Late.tsrx': `export function Late() @{ <p>{'late'}</p> }`,
	'src/One.tsrx': `import { Card } from './Card.tsrx';
export function One() @{ <main>{'one'}<Card /></main> }`,
	'src/Two.tsrx': `import { Card } from './Card.tsrx';
export function Two() @{ <main>{'two'}<Card /></main> }`,
};

const independentCard = files['src/Card.tsrx'].replace('<Hydrate ', '<Hydrate independent ');

/** Write an app with two pages that share a card. */
function createApp(card: string) {
	const project = createTempProject('octane-vite-chunk-groups');
	projects.push(project);
	const { root } = project;
	for (const [file, contents] of Object.entries({ ...files, 'src/Card.tsrx': card })) {
		fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		fs.writeFileSync(path.join(root, file), contents);
	}
	return root;
}

const warnings: string[] = [];
const onLog = (level: string, log: Rollup.RollupLog) => {
	if (level === 'warn' && log.message.includes('Independent <Hydrate>')) warnings.push(log.message);
};

/** Build the app and serve its first page. */
async function buildAndServe(output: Rollup.OutputOptions, card = files['src/Card.tsrx']) {
	warnings.length = 0;
	const root = createApp(card);
	for (const [name, target] of [
		['octane', path.join(packageRoot, '../octane')],
		['@octanejs/vite-plugin', packageRoot],
		['vite', path.join(packageRoot, 'node_modules/vite')],
	]) {
		const destination = path.join(root, 'node_modules', name);
		fs.mkdirSync(path.dirname(destination), { recursive: true });
		fs.symlinkSync(target, destination, 'dir');
	}
	await build({ root, logLevel: 'silent', build: { rolldownOptions: { output, onLog } } });
	const { handler } = await import(pathToFileURL(path.join(root, 'dist/server/entry.js')).href);
	return (await handler(new Request('http://localhost/one'))).text();
}

describe('chunk groups of an app', { timeout: 120_000 }, () => {
	const group = { name: 'ui', test: /Card/ };

	// The strict order adds Rolldown's own helpers to the chunk, which must not hide the card.
	it("says how to keep Octane's runtime out of a group", async () => {
		await expect(
			buildAndServe({ codeSplitting: { groups: [group] }, strictExecutionOrder: true }),
		).rejects.toThrow(/\.tsrx.*`codeSplitting: \{ includeDependenciesRecursively: false/);
	});

	const alone = { includeDependenciesRecursively: false, groups: [group] };
	it.each([
		['with that setting', alone, false],
		['with that setting and a strict order', alone, true],
		['with a strict order and no group', { groups: [] }, true],
	])('builds %s', async (_, codeSplitting, strictExecutionOrder) => {
		const html = await buildAndServe({ codeSplitting, strictExecutionOrder });
		expect(html).toContain('<p>late</p>');
	});

	const warning = [
		expect.stringMatching(
			/Card\.tsrx\?octane-hydrate=0\..*`codeSplitting: \{ includeDependenciesRecursively: false/,
		),
	];

	it('says how to keep independent parts out of a group', async () => {
		const html = await buildAndServe({ codeSplitting: alone }, independentCard);
		expect(html).toContain('<p>late</p>');
		expect(warnings).toEqual(warning);
		const test = (id: string) => !id.includes('octane-hydrate=') && /Card/.test(id);
		const codeSplitting = { ...alone, groups: [{ ...group, test }] };
		expect(await buildAndServe({ codeSplitting }, independentCard)).toContain('<p>late</p>');
		expect(warnings).toEqual([]);
	});

	// Without server HTML, a shared file works: the page imports the part itself.
	it.each([
		['its own files', {}, []],
		['a group', { codeSplitting: alone }, warning],
		['a single file', { codeSplitting: false }, warning],
	])('builds independent parts of a browser-only app into %s', async (_, output, expected) => {
		warnings.length = 0;
		const root = createApp(independentCard);
		await build({
			root,
			configFile: false,
			logLevel: 'silent',
			plugins: [compiler()],
			build: {
				write: false,
				rolldownOptions: {
					input: path.join(root, 'src/main.ts'),
					external: /^octane/,
					output,
					onLog,
				},
			},
		});
		expect(warnings).toEqual(expected);
	});
});
