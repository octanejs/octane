import { act, flushSync, hydrateRoot } from 'octane';
import { renderToString } from 'octane/server';
import { JSDOM } from 'jsdom';
import { hydrate } from '@tanstack/router-core/ssr/client';
import { attachRouterServerSsrUtils } from '@tanstack/router-core/ssr/server';
import { renderRouterToStream, renderRouterToString } from '@octanejs/tanstack-router/ssr/server';
import { StartClient } from '@octanejs/tanstack-start/client';
import { expect, it, vi } from 'vitest';
import { StartClient as CompiledStartClient } from '@octanejs/tanstack-start/compiled/client';
import * as compiledFixture from './_fixtures/document-hydration-compiled.tsrx';
// @ts-expect-error the shared fixture plugin compiles the router graph for the server
import * as compiledServer from './_fixtures/document-hydration-compiled.tsrx?octane-ssr';
import * as fixture from './_fixtures/document-hydration.tsx';
// @ts-expect-error the shared fixture plugin compiles the router graph for the server
import * as server from './_fixtures/document-hydration.tsx?octane-ssr';

// The browser export omits the server-only scroll script. The separately bundled
// server fixture retains its Node export and the real script content.
vi.mock('@tanstack/router-core/scroll-restoration-script', async () => {
	const { createRequire } = await import('node:module');
	const { dirname, join } = await import('node:path');
	const { pathToFileURL } = await import('node:url');
	const require = createRequire(import.meta.url);
	const manifest = require.resolve('@tanstack/router-core/package.json');
	const { exports } = require(manifest);
	const entry = exports['./scroll-restoration-script'].browser.import.default;
	return import(/* @vite-ignore */ pathToFileURL(join(dirname(manifest), entry)).href);
});

async function openServerDocument(server: any, serverRouter: any, transport: boolean) {
	let html: string;
	if (transport) {
		await serverRouter.serverSsr.dehydrate();
		html = await (
			await renderRouterToString({
				router: serverRouter,
				responseHeaders: new Headers(),
				App: server.StartServer,
			})
		).text();
	} else {
		({ html } = renderToString(server.StartServer, { router: serverRouter }));
	}
	// Execute the real transport's self-removing tags before adopting the DOM,
	// as the browser does before the Start client entry hydrates the app.
	const parsed = transport
		? new JSDOM(html, {
				runScripts: 'dangerously',
				url: 'https://fixture.test/',
				beforeParse(window: Pick<Window, 'scrollTo'>) {
					// jsdom has no layout; real-browser tests own scroll-position behavior.
					window.scrollTo = () => {};
				},
			})
		: undefined;
	// Hydrate in the parsed document so the app retains its document-level SSR context.
	const doc = parsed?.window.document ?? new DOMParser().parseFromString(html, 'text/html');
	return { html, doc, parsed };
}

const modes = [
	{ mode: 'normal', StartClient, fixture, server },
	{
		mode: 'compiled',
		StartClient: CompiledStartClient,
		fixture: compiledFixture,
		server: compiledServer,
	},
];

it.each(modes.flatMap((mode) => [false, true].map((transport) => ({ ...mode, transport }))))(
	'adopts the $mode document and its scripts without replacing user input (transport: $transport)',
	async ({ StartClient, fixture, server, transport }) => {
		const serverRouter = server.makeDocumentRouter(true);
		if (transport) attachRouterServerSsrUtils({ router: serverRouter, manifest: undefined });
		await serverRouter.load();
		expect(serverRouter.state.matches.map((match: { status: string }) => match.status)).toEqual([
			'success',
			'success',
		]);
		const { html, doc, parsed } = await openServerDocument(server, serverRouter, transport);
		if (transport) {
			expect(html).toContain('data-tsr-stream-part');
			expect(doc.querySelectorAll('script[data-tsr-stream-part]')).toHaveLength(0);
		}
		const container = doc.querySelector('#__app')!;
		expect(container.querySelectorAll('#counter')).toHaveLength(1);
		const button = container.querySelector<HTMLButtonElement>('#counter')!;
		const main = container.querySelector('main');
		const input = container.querySelector<HTMLInputElement>('#draft')!;
		const routeScript = container.querySelector<HTMLScriptElement>('#route-data')!;
		const scrollScript = container.querySelector<HTMLScriptElement>('script:not(#route-data)')!;
		expect(routeScript.textContent).toBe('{"value":"retained"}');
		expect(routeScript.nonce).toBe('fixture-nonce');
		expect(scrollScript.nonce).toBe('fixture-nonce');
		input.value = 'typed before hydration';
		expect(button.textContent?.trim()).toBe('Count: 0');
		const serverScripts = new Set<Node>(container.querySelectorAll('script'));
		const addedScripts: Node[] = [];
		const recordScripts = (records: MutationRecord[]) => {
			for (const record of records) {
				for (const node of record.addedNodes) {
					if (node.nodeType !== 1) continue;
					const element = node as Element;
					if (element.matches('script') && !serverScripts.has(element)) addedScripts.push(element);
					for (const script of element.querySelectorAll('script')) {
						if (!serverScripts.has(script)) addedScripts.push(script);
					}
				}
			}
		};
		const observer = new MutationObserver(recordScripts);
		observer.observe(container, { childList: true, subtree: true });
		const messages: unknown[][] = [];
		const warn = vi.spyOn(console, 'warn').mockImplementation((...args) => messages.push(args));
		const error = vi.spyOn(console, 'error').mockImplementation((...args) => messages.push(args));
		const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});

		const clientRouter = fixture.makeDocumentRouter(false);
		await clientRouter.load();
		expect(clientRouter.state.matches.map((match) => match.status)).toEqual(['success', 'success']);
		const errors: unknown[] = [];
		const ready = vi.fn(() => container.querySelector('#counter'));
		vi.stubGlobal('$_TSR', { h: ready });
		const root = hydrateRoot(
			container,
			StartClient,
			{ router: clientRouter },
			{
				onRecoverableError: (error) => errors.push(error),
			},
		);
		try {
			flushSync(() => {});
			expect.soft(container.querySelectorAll('main')).toHaveLength(1);
			expect.soft(container.querySelector('main')).toBe(main);
			expect.soft(container.querySelector('#draft')).toBe(input);
			expect
				.soft(container.querySelector<HTMLInputElement>('#draft')?.value)
				.toBe('typed before hydration');
			expect.soft(container.querySelector('#counter')).toBe(button);
			flushSync(() => button.click());
			expect.soft(button.textContent?.trim()).toBe('Count: 1');
			expect(errors).toEqual([]);
			await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
			expect(ready).toHaveReturnedWith(button);
			expect(container.querySelector('#route-data')).toBe(routeScript);
			expect(routeScript.textContent).toBe('{"value":"retained"}');
			expect(routeScript.nonce).toBe('fixture-nonce');
			expect(scrollScript.isConnected).toBe(false);
			expect(Array.from(container.querySelectorAll('script'))).toEqual([routeScript]);
			recordScripts(observer.takeRecords());
			expect(addedScripts).toEqual([]);
			expect(messages).toEqual([]);
		} finally {
			observer.disconnect();
			warn.mockRestore();
			error.mockRestore();
			scrollTo.mockRestore();
			root.unmount();
			container.remove();
			vi.unstubAllGlobals();
			parsed?.window.close();
		}
	},
);

it.each(modes.flatMap((mode) => [false, true].map((transport) => ({ ...mode, transport }))))(
	'shows only the error when the $mode document fails after hydration (transport: $transport)',
	async ({ StartClient, fixture, server, transport }) => {
		const serverRouter = server.makeDocumentRouter(true, true);
		if (transport) attachRouterServerSsrUtils({ router: serverRouter, manifest: undefined });
		await serverRouter.load();
		const { doc, parsed } = await openServerDocument(server, serverRouter, transport);
		const container = doc.querySelector('#__app')!;
		const main = container.querySelector('main');
		const clientRouter = fixture.makeDocumentRouter(false, true);
		await clientRouter.load();
		const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
		const caught = vi.fn();
		const root = hydrateRoot(
			container,
			StartClient,
			{ router: clientRouter },
			{ onCaughtError: caught },
		);
		try {
			flushSync(() => {});
			expect(container.querySelector('main')).toBe(main);
			for (let round = 1; round <= 2; round++) {
				await act(() => container.querySelector<HTMLButtonElement>('#break')!.click());
				expect(container.textContent).toMatch(/^Something went wrong!/);
				expect(container.querySelector('main')).toBeNull();
				expect(caught).toHaveBeenCalledTimes(round);

				// The router resets its boundaries when it loads again.
				await act(() => clientRouter.invalidate());
				expect(container.textContent).not.toContain('Something went wrong!');
				expect(container.querySelectorAll('main')).toHaveLength(1);
			}
		} finally {
			root.unmount();
			scrollTo.mockRestore();
			parsed?.window.close();
		}
	},
);

it.each(
	modes.flatMap((mode) =>
		[
			{ button: '#search', pending: false },
			{ button: '#search-later', pending: false },
			{ button: '#search', pending: true },
		].map((way) => ({ ...mode, ...way })),
	),
)(
	'keeps the $mode page while its header waits ($button, pendingComponent: $pending)',
	async ({ StartClient, fixture, server, button, pending }) => {
		const serverRouter = server.makeWaitingRouter(true, pending);
		attachRouterServerSsrUtils({ router: serverRouter, manifest: undefined });
		await serverRouter.load();
		const { doc, parsed } = await openServerDocument(server, serverRouter, true);
		const container = doc.querySelector('#__app')!;
		const find = <T extends HTMLElement>(selector: string) => container.querySelector<T>(selector)!;
		const header = find('header');
		const main = find('main');
		vi.stubGlobal('$_TSR', (parsed!.window as any).$_TSR);
		vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
		const messages: unknown[][] = [];
		for (const level of ['warn', 'error'] as const)
			vi.spyOn(console, level).mockImplementation((...args) => messages.push(args));
		const clientRouter = fixture.makeWaitingRouter(false, pending);
		await hydrate(clientRouter);
		const { waiting } = fixture;
		waiting.cleanups = 0;
		let answer!: (text: string) => void;
		waiting.answer = new Promise((resolve) => (answer = resolve));
		const errors: unknown[] = [];
		const root = hydrateRoot(
			container,
			StartClient,
			{ router: clientRouter },
			{ onRecoverableError: (error) => errors.push(error) },
		);
		try {
			flushSync(() => {});
			flushSync(() => find('#count').click());
			flushSync(() => find('#counter').click());
			find<HTMLInputElement>('#text').value = 'typed';

			await act(() => find(button).click());
			expect(find('header')).toBe(header);
			expect(find('main')).toBe(main);
			expect(header.style.display).toBe(pending ? 'none' : '');
			expect(container.querySelector('#loading') !== null).toBe(pending);

			await act(() => answer('found it'));
			expect(find('header')).toBe(header);
			expect(header.style.display).toBe('');
			expect(container.querySelector('#loading')).toBeNull();
			expect(find('output').textContent).toBe('found it');
			expect(find<HTMLInputElement>('#text').value).toBe('typed');
			flushSync(() => find('#count').click());
			expect(find('#count').textContent).toBe('Count: 2');
			expect(find('main')).toBe(main);
			expect(find('#counter').textContent?.trim()).toBe('Count: 1');
			expect(waiting.cleanups).toBe(0);
			expect(errors).toEqual([]);
			expect(messages).toEqual([]);
		} finally {
			root.unmount();
			vi.restoreAllMocks();
			vi.unstubAllGlobals();
			parsed!.window.close();
		}
	},
);

it.each(modes)(
	'sends the whole $mode page when its header waits on the server',
	async ({ server }) => {
		const router = server.makeWaitingRouter(true);
		attachRouterServerSsrUtils({ router, manifest: undefined });
		await router.load();
		await router.serverSsr.dehydrate();
		server.waiting.first = new Promise((resolve) => setTimeout(() => resolve('found it'), 20));
		try {
			const { response } = await renderRouterToStream({
				request: new Request('https://fixture.test/'),
				router,
				responseHeaders: new Headers(),
				App: server.StartServer,
			});
			const html = await response.text();
			expect(html).toMatch(/^<!DOCTYPE html>(<!--[^>]*-->)*<html lang="en">/);
			const app = new DOMParser().parseFromString(html, 'text/html').querySelector('#__app')!;
			expect(app.querySelector('output')?.textContent).toBe('found it');
			expect(app.querySelectorAll('main')).toHaveLength(1);
		} finally {
			server.waiting.first = null;
		}
	},
);
