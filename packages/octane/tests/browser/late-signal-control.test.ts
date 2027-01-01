import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Browser } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { build } from 'vite';
import { octane } from 'octane/compiler/vite';
import { launchBrowser } from '../../../../test-utils/playwright-browser.js';
import { deferred, type Deferred } from '../_server-stream.js';
import { createTempProject, type TempProject } from '../_temp-project.js';

// A signal-bound input arrives after the shell of a response that stays open.
// Only a parser runs the inline script that records what is typed, so this needs
// a real response. The gates decide when its parts and the client code arrive.
const files = {
	'package.json': '{"type":"module"}',
	'App.tsrx': `import { Hydrate, Suspense, use, useState } from 'octane';
import { condition } from 'octane/hydration';
import { signal$ } from 'octane/signals';
export const data = { load: (name) => Promise.resolve(name), loaded: {} };
const read = (name) => (data.loaded[name] ??= data.load(name));
const draft$ = signal$('server');
function Field() @{ <label>{use(read('field')) as string}<input value={draft$} /></label> }
function End() @{ <p>{use(read('end')) as string}</p> }
export function App({ sleeping }) @{
	const [awake, setAwake] = useState(false);
	<main>
		@if (sleeping) {
			<Hydrate split={false} when={condition(awake)}>
				<Suspense fallback={<i>Wait</i>}><Field /></Suspense>
			</Hydrate>
		} @else {
			<Suspense fallback={<i>Wait</i>}><Field /></Suspense>
		}
		<button onClick={() => setAwake(true)}>{awake ? 'Awake' : 'Wake'}</button>
		<output>{draft$}</output>
		<Suspense fallback={<i>Wait</i>}><End /></Suspense>
	</main>
}`,
	'client.ts': `import { hydrateRoot } from 'octane';
import { App } from './App.tsrx';
hydrateRoot(document.getElementById('root'), App, { sleeping: location.pathname === '/sleeping' });
document.documentElement.dataset.started = 'yes';`,
	'server.ts': `export { renderToPipeableStream } from 'octane/server';
export { App, data } from './App.tsrx';`,
};
type Gate = 'field' | 'end' | 'client';

let project: TempProject;
let browser: Browser;
let server: Server;
let origin: string;
let gates: Record<Gate, Deferred<string>>;

beforeAll(async () => {
	project = createTempProject('octane-late-signal-control');
	const { root } = project;
	mkdirSync(join(root, 'node_modules'));
	symlinkSync(
		fileURLToPath(new URL('../../', import.meta.url)),
		join(root, 'node_modules/octane'),
		'dir',
	);
	for (const [file, contents] of Object.entries(files)) writeFileSync(join(root, file), contents);
	for (const name of ['client', 'server'])
		await build({
			root,
			configFile: false,
			logLevel: 'error',
			define: { 'process.env.NODE_ENV': '"production"' },
			plugins: [octane({ hmr: false })],
			ssr: { noExternal: true },
			build: {
				outDir: name,
				ssr: name === 'server',
				rolldownOptions: {
					input: join(root, `${name}.ts`),
					output: { codeSplitting: false, entryFileNames: `${name}.js` },
				},
			},
		});
	const client = readFileSync(join(root, 'client/client.js'));
	const { App, data, renderToPipeableStream } = await import(
		pathToFileURL(join(root, 'server/server.js')).href
	);

	server = createServer(async (request, response) => {
		const { pathname } = new URL(request.url!, 'http://localhost');
		if (pathname === '/client.js') {
			await gates.client.promise;
			response.setHeader('content-type', 'text/javascript');
			response.end(client);
			return;
		}
		if (pathname !== '/plain' && pathname !== '/sleeping') {
			response.writeHead(204).end();
			return;
		}
		data.loaded = {};
		data.load = (name: Gate) => gates[name].promise;
		response.setHeader('content-type', 'text/html; charset=utf-8');
		response.setHeader('content-security-policy', "script-src 'nonce-page'");
		response.write(
			'<!doctype html><html><head><script nonce="page" type="module" async src="/client.js"></script></head><body><div id="root">',
		);
		renderToPipeableStream(App, { sleeping: pathname === '/sleeping' }, { nonce: 'page' }).pipe({
			write: (chunk: string) => response.write(chunk),
			end: () => response.end('</div></body></html>'),
		});
	});
	await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
	const address = server.address();
	origin = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
	browser = await launchBrowser({ headless: true });
}, 120_000);

afterAll(async () => {
	await browser?.close();
	server?.closeAllConnections();
	await new Promise((done) => (server ? server.close(done) : done(undefined)));
	project?.dispose();
});

it.each([
	['before the client code runs', '/plain', ['field', 'type', 'client', 'end']],
	[
		'before the client code runs, in a sleeping part',
		'/sleeping',
		['field', 'type', 'client', 'end'],
	],
	['after the client code has run', '/plain', ['client', 'field', 'type', 'end']],
	[
		'after the client code has run, in a sleeping part',
		'/sleeping',
		['client', 'field', 'type', 'end'],
	],
] as const)('keeps what is typed into a late input %s', async (_name, path, steps) => {
	gates = { field: deferred(), end: deferred(), client: deferred() };
	const page = await browser.newPage();
	const errors: string[] = [];
	page.on('pageerror', (error) => errors.push(error.message));
	page.on('console', (message) => {
		if (message.type() === 'error') errors.push(message.text());
	});
	try {
		await page.goto(origin + path, { waitUntil: 'commit' });
		const input = page.getByRole('textbox');
		await page.getByRole('button').waitFor();
		expect(await input.count()).toBe(0);
		for (const step of steps) {
			if (step !== 'type') gates[step].resolve(step);
			if (step === 'field') await input.waitFor();
			if (step === 'client') await page.locator('html[data-started]').waitFor();
			if (step === 'type') {
				expect(await page.evaluate(() => document.readyState)).toBe('loading');
				await input.fill('');
				await input.pressSequentially('typed');
			}
		}
		await page.getByText('end').waitFor();
		await page.getByRole('button').click();
		await page.getByText('Awake').waitFor();
		await expect.poll(() => page.locator('output').textContent()).toBe('typed');
		expect(await input.inputValue()).toBe('typed');
		expect(errors).toEqual([]);
	} finally {
		for (const gate of Object.values(gates)) gate.resolve('');
		await page.close();
	}
});
