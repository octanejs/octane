// A RouterRoute serves an octane/router route tree: the server answers posts,
// runs `load()` for the status, redirect and head, and seeds the browser's
// router, so hydration runs no loader. Production build and dev server both.
import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { build, createServer } from 'vite';
import type { Browser, Page } from 'playwright';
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
	'octane.config.ts': `import { defineConfig, RouterRoute } from '@octanejs/vite-plugin';
export default defineConfig({
	router: { routes: [new RouterRoute({ path: '/', routes: '/src/routes.ts' })] },
});`,
	// Contextual server functions, so a batch can join their calls.
	'src/server.tsrx': `module server {
	import type { ServerCallContext } from 'octane/server';

	const replies = ['First'];

	export async function readReplies(_call: ServerCallContext) {
		return [...replies];
	}

	export async function addReply(body: string, _call: ServerCallContext) {
		replies.push(body);
	}

	export async function readBoard(id: string, _call: ServerCallContext) {
		return { id, name: 'Board ' + id };
	}

	export async function readTopic(id: string, _call: ServerCallContext) {
		return { title: 'Topic ' + id };
	}

	// Still pending when load() returns: it settles while the page streams.
	export async function countReplies(_call: ServerCallContext) {
		await new Promise((resolve) => setTimeout(resolve, 50));
		return replies.length;
	}
}

import { addReply, countReplies, readBoard, readReplies, readTopic } from 'server';

export { addReply, countReplies, readBoard, readReplies, readTopic };
`,
	'src/routes.ts': `import { fail, notFound, redirect, route } from 'octane/router';
import { addReply, countReplies, readBoard, readReplies, readTopic } from './server.tsrx';
import { Board, Home, Missing, Shell, Stats, Topic } from './views.tsrx';

const fixture = globalThis as typeof globalThis & { __loaderCalls?: string[] };
/** Loaders the browser ran. */
function ran(name: string) {
	if (typeof window !== 'undefined') (fixture.__loaderCalls ??= []).push(name);
}

const home = route('/', {
	loader: () => {
		ran('home');
		return readReplies();
	},
	head: () => ({ title: 'Replies' }),
	action: async ({ formData }) => {
		const body = String(formData.get('body') ?? '');
		if (body === '') return fail(422, { error: 'Write a reply first' });
		await addReply(body);
		return { added: body };
	},
	component: Home,
});

const board = route('board/$id', {
	loader: ({ params }) => {
		ran('board');
		return readBoard(params.id);
	},
	component: Board,
	children: [
		route('/', {
			loader: ({ params }) => {
				ran('topic');
				return readTopic(params.id);
			},
			component: Topic,
		}),
	],
});

export default {
	routes: [
		route('/', {
			component: Shell,
			children: [
				home,
				board,
				route('stats', {
					defer: {
						count: () => {
							ran('count');
							return countReplies();
						},
					},
					component: Stats,
				}),
				route('old', {
					beforeLoad: () => {
						throw redirect('/board/1');
					},
				}),
				route('gone', {
					beforeLoad: () => {
						throw notFound();
					},
				}),
			],
		}),
	],
	notFound: Missing,
	singleFlight: true,
};
`,
	'src/views.tsrx': `import {
	Form,
	Link,
	Outlet,
	useActionData,
	useDeferred$,
	useLoaderData,
} from 'octane/router';

export function Shell() @{
	<div>
		<nav>
			<Link id="to-board" to="/board/1" preload={false}>{'Board'}</Link>
		</nav>
		<Outlet />
	</div>
}

export function Home() @{
	const replies = useLoaderData<string[]>();
	const result = useActionData<{ error?: string }>();
	<main>
		<ul data-replies="">
			@for (const reply of replies; key reply) {
				<li>{reply as string}</li>
			}
		</ul>
		@if (result?.error) {
			<p data-error="">{result.error as string}</p>
		}
		<Form>
			<input name="body" />
			<button type="submit">{'Reply'}</button>
		</Form>
	</main>
}

export function Board() @{
	const board = useLoaderData<{ id: string; name: string }>();
	<section data-board={board.id}>
		<h1>{board.name as string}</h1>
		<Outlet />
	</section>
}

export function Topic() @{
	const topic = useLoaderData<{ title: string }>();
	<p data-topic="">{topic.title as string}</p>
}

export function Stats() @{
	<section>
		@try {
			<Count />
		} @pending {
			<p data-counting="">{'Counting'}</p>
		}
	</section>
}

function Count() @{
	const count = useDeferred$<number>('count').get();
	<p data-count="">{String(count) as string}</p>
}

export function Missing() @{
	<p data-missing="">{'Missing'}</p>
}
`,
};

function createProject() {
	const project = createTempProject('octane-vite-router-route');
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

const form = (body: string) => new URLSearchParams({ body });

/** Status, redirect and head come from the request's `router.load()`; posts run the action. */
async function expectServedRoutes(origin: string) {
	const home = await fetch(origin + '/');
	expect(home.status).toBe(200);
	const html = await home.text();
	const head = html.slice(0, html.indexOf('</head>'));
	expect(head).toContain('<title>Replies</title>');
	expect(html).toContain('<li>First</li>');

	const gone = await fetch(origin + '/gone');
	expect(gone.status).toBe(404);
	expect(await gone.text()).toContain('Missing');
	const unmatched = await fetch(origin + '/no/such/page');
	expect(unmatched.status).toBe(404);
	expect(await unmatched.text()).toContain('Missing');

	const moved = await fetch(origin + '/old', { redirect: 'manual' });
	expect(moved.status).toBe(307);
	expect(moved.headers.get('location')).toBe(origin + '/board/1');

	// A native form post runs the action and answers with a 303 back to the page.
	const posted = await fetch(origin + '/', {
		method: 'POST',
		body: form('Over HTTP'),
		redirect: 'manual',
	});
	expect(posted.status).toBe(303);
	expect(posted.headers.get('location')).toBe(origin + '/');
	expect(await (await fetch(origin + '/')).text()).toContain('<li>Over HTTP</li>');

	// `fail()` re-renders the page with its status and the action's data.
	const failed = await fetch(origin + '/', { method: 'POST', body: form('') });
	expect(failed.status).toBe(422);
	expect(await failed.text()).toContain('Write a reply first');

	// Another site's form cannot run an action.
	const forged = await fetch(origin + '/', {
		method: 'POST',
		headers: { Origin: 'https://attacker.example' },
		body: form('Forged'),
		redirect: 'manual',
	});
	expect(forged.status).toBe(403);
	expect(await (await fetch(origin + '/')).text()).not.toContain('Forged');
}

function track(page: Page) {
	const errors: string[] = [];
	const rpc: string[] = [];
	const routePosts: Array<string | undefined> = [];
	page.on('pageerror', (error) => errors.push(error.message));
	page.on('console', (message) => {
		if (message.type() === 'error') errors.push(message.text());
	});
	page.on('request', (request) => {
		if (request.url().includes('_$_ripple_rpc_$_')) rpc.push(request.url());
		else if (request.method() === 'POST') routePosts.push(request.headers().accept);
	});
	const loaderCalls = () =>
		page.evaluate(() => (globalThis as { __loaderCalls?: string[] }).__loaderCalls);
	return { errors, rpc, routePosts, loaderCalls };
}

async function expectRouterInBrowser(origin: string, browser: Browser) {
	const page = await browser.newPage();
	const seen = track(page);
	await page.goto(origin + '/', { waitUntil: 'networkidle' });
	expect(await page.locator('[data-replies] li').first().textContent()).toBe('First');
	const replies = await page.locator('[data-replies] li').count();
	// Every match was seeded, so the browser ran no loader and called no server function.
	expect(await seen.loaderCalls()).toBeUndefined();
	expect(seen.rpc).toEqual([]);

	// The router's state is written after the page has rendered, so it carries
	// the deferred value that settled while the page streamed.
	await page.goto(origin + '/stats', { waitUntil: 'networkidle' });
	expect(await page.locator('[data-count]').textContent()).toBe(String(replies));
	expect(await seen.loaderCalls()).toBeUndefined();
	expect(seen.rpc).toEqual([]);
	await page.goto(origin + '/', { waitUntil: 'networkidle' });

	// The board and its topic load together; their server calls share one request.
	await page.click('#to-board');
	await expect.poll(() => page.locator('[data-topic]').textContent()).toBe('Topic 1');
	expect(await page.locator('[data-board] h1').textContent()).toBe('Board 1');
	expect(page.url()).toBe(origin + '/board/1');
	expect(await seen.loaderCalls()).toEqual(['board', 'topic']);
	expect(seen.rpc).toHaveLength(1);
	expect(seen.errors).toEqual([]);
	await page.close();

	// Single flight: the post returns the action's data and the page's fresh loader
	// values in one response, so the browser loads nothing itself.
	const submitting = await browser.newPage();
	const flight = track(submitting);
	await submitting.goto(origin + '/', { waitUntil: 'networkidle' });
	// A response from another build would reload the document instead.
	await submitting.evaluate(
		() => ((globalThis as { __sameDocument?: boolean }).__sameDocument = true),
	);
	await submitting.fill('input[name="body"]', 'From the browser');
	await submitting.click('button[type="submit"]');
	await expect
		.poll(() => submitting.locator('[data-replies] li').allTextContents())
		.toContain('From the browser');
	expect(flight.routePosts).toEqual(['application/x-octane-route']);
	expect(
		await submitting.evaluate(() => (globalThis as { __sameDocument?: boolean }).__sameDocument),
	).toBe(true);
	expect(flight.rpc).toEqual([]);
	expect(await flight.loaderCalls()).toBeUndefined();
	expect(submitting.url()).toBe(origin + '/');
	expect(flight.errors).toEqual([]);
	await submitting.close();

	// Without JavaScript the same form posts natively and follows the 303.
	const context = await browser.newContext({ javaScriptEnabled: false });
	try {
		const native = await context.newPage();
		await native.goto(origin + '/');
		await native.fill('input[name="body"]', 'Without JavaScript');
		const [response] = await Promise.all([
			native.waitForResponse((r) => r.request().method() === 'POST'),
			native.click('button[type="submit"]'),
		]);
		expect(response.status()).toBe(303);
		await native.waitForLoadState();
		expect(await native.locator('[data-replies] li').allTextContents()).toContain(
			'Without JavaScript',
		);
	} finally {
		await context.close();
	}
}

describe('RouterRoute', { timeout: 180_000 }, () => {
	it('serves and hydrates a route tree from a production build', async () => {
		const root = createProject();
		await build({ root, logLevel: 'silent' });
		const { handler } = await import(pathToFileURL(path.join(root, 'dist/server/entry.js')).href);
		const server: Server = createNodeServer(handler, {
			staticDir: path.join(root, 'dist/client'),
		}).listen(0);
		await once(server, 'listening');
		const address = server.address();
		const origin = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
		const browser = await launchBrowser({ headless: true });
		try {
			await expectServedRoutes(origin);
			// A route parameter that cannot be decoded is the client's error.
			expect((await fetch(origin + '/board/%E0%A4%A')).status).toBe(400);
			await expectRouterInBrowser(origin, browser);
		} finally {
			await browser.close();
			await new Promise((resolve) => server.close(resolve));
		}
	});

	it('does the same from the dev server', async () => {
		const root = createProject();
		const server = await createServer({
			root,
			logLevel: 'silent',
			server: { host: '127.0.0.1', port: 0 },
		});
		await server.listen();
		const address = server.httpServer!.address();
		const origin = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
		const browser = await launchBrowser({ headless: true });
		try {
			await expectServedRoutes(origin);
			await expectRouterInBrowser(origin, browser);
		} finally {
			await browser.close();
			await server.close();
		}
	});
});
