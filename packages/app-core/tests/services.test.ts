// @vitest-environment node
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { provides, service, take } from 'octane/inject';
import { createServiceHost } from 'octane/inject/host';
import { __registerServerFunction } from 'octane/internal/server';
import { __serverRpc, __serverRpcPreload } from 'octane/internal/server-rpc';
import type { ServerCallContext } from 'octane/server';
import { createServerFunctions } from '../src/server/server-functions.js';
import { services } from '../src/server/services.js';

__serverRpcPreload();

const MODULE = '/src/notes.tsrx';
const SERVICE = '/src/store.service.tsrx';
const id = (name: string, module = MODULE) =>
	createHash('sha256')
		.update(module + '#' + name)
		.digest('hex')
		.slice(0, 8);

interface Store {
	name: string;
	closed: boolean;
}
interface Words {
	locale: string;
	serial: number;
}
const Store = service<Store>('store');
const Words = service<Words>('words', { each: 'request' });

function storePlugin(name: string) {
	return provides(Store, {
		setup({ provide, undo }) {
			const store: Store = { name, closed: false };
			undo(() => {
				store.closed = true;
			});
			provide(Store, store);
		},
	});
}

async function app(log: string[] = []) {
	let made = 0;
	const host = createServiceHost();
	await host.add(
		storePlugin('one'),
		provides(Words, {
			each({ request, undo }) {
				const words = { locale: request.headers.get('accept-language') ?? 'en', serial: ++made };
				undo(() => log.push(`done ${words.locale}`));
				return words;
			},
		}),
	);
	// As the compiler emits a `module server` block. `describe` takes a trusted
	// call context, so a page render calls it through the nested-call host.
	const describe = __registerServerFunction(
		(_call: ServerCallContext) => {
			const words = take(Words);
			return `${words.locale}#${words.serial}@${take(Store).name}`;
		},
		0,
		{ id: id('describe'), module: MODULE, export: 'describe' },
	);
	const server = createServerFunctions({
		modules: {
			[MODULE]: { _$_server_$_: { describe, plugin: () => 'an app function named plugin' } },
			[SERVICE]: {
				_$_server_$_: { plugin: () => (log.push('plugin ran'), storePlugin('leaked')) },
			},
		},
		middlewares: [services(host)],
	});
	return { host, server, describe };
}

const page = (locale: string) =>
	new Request('https://app.test/notes', { headers: { 'accept-language': locale } });

/** Route the browser's stubs to `handle`, as the app's server would. */
function browser(server: Awaited<ReturnType<typeof app>>['server'], locale: string) {
	vi.stubGlobal('location', new URL('https://app.test/notes'));
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const headers = new Headers(init?.headers);
		headers.set('accept-language', locale);
		const request = new Request(new URL(String(input), 'https://app.test'), { ...init, headers });
		return (await server.handle(request)) ?? new Response('page');
	});
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe('services middleware', () => {
	it("gives a browser's call the services of its own request", async () => {
		const { server } = await app();
		browser(server, 'fr');
		await expect(__serverRpc(id('describe'), [])).resolves.toBe('fr#1@one');
		browser(server, 'de');
		await expect(__serverRpc(id('describe'), [])).resolves.toBe('de#2@one');
	});

	it('shares one per-request service between a page and the server functions it calls', async () => {
		const { server, describe } = await app();
		const response = await server.respond(page('fr'), async () => {
			const own = take(Words);
			// Two nested calls, each on its own copy of the request state.
			const [first, second] = await Promise.all([describe(), describe()]);
			return new Response(`${own.serial}|${first}|${second}`);
		});
		await expect(response.text()).resolves.toBe('1|fr#1@one|fr#1@one');
	});

	it('shares it when a nested call is the first to ask', async () => {
		const { server, describe } = await app();
		const response = await server.respond(page('fr'), async () => {
			const first = await describe();
			return new Response(`${first}|${await describe()}|${take(Words).serial}`);
		});
		await expect(response.text()).resolves.toBe('fr#1@one|fr#1@one|1');
	});

	it('keeps concurrent requests apart', async () => {
		const { server } = await app();
		const render = (locale: string) =>
			server.respond(page(locale), async () => {
				await new Promise((resolve) => setTimeout(resolve, locale === 'fr' ? 5 : 0));
				return new Response(take(Words).locale);
			});
		const pages = await Promise.all(['fr', 'de', 'ja'].map(render));
		await expect(Promise.all(pages.map((response) => response.text()))).resolves.toEqual([
			'fr',
			'de',
			'ja',
		]);
	});

	it('keeps a streaming request on its services until the body ends', async () => {
		const log: string[] = [];
		const { host, server } = await app(log);
		let send!: (chunk: string | null) => void;
		const response = await server.respond(page('fr'), async () => {
			take(Words);
			const old = take(Store);
			return new Response(
				new ReadableStream({
					start(controller) {
						send = (chunk) => {
							if (chunk === null) return controller.close();
							// A later section still sees the request's own services.
							controller.enqueue(new TextEncoder().encode(`${chunk}:${old.closed}`));
						};
					},
				}),
			);
		});
		const reader = response.body!.getReader();
		const read = async () => new TextDecoder().decode((await reader.read()).value);

		await host.replace(storePlugin('two'));
		send('late');
		await expect(read()).resolves.toBe('late:false');
		expect(log).toEqual([]);

		send(null);
		await expect(reader.read()).resolves.toMatchObject({ done: true });
		await vi.waitFor(() => expect(log).toEqual(['done fr']));
		send = () => {};
	});

	it('closes the request when the reader cancels or the handler throws', async () => {
		const log: string[] = [];
		const { server } = await app(log);
		const streamed = await server.respond(page('fr'), async () => {
			take(Words);
			return new Response(new ReadableStream({ pull() {} }));
		});
		await streamed.body!.cancel();
		await vi.waitFor(() => expect(log).toEqual(['done fr']));

		await expect(
			server.respond(page('de'), async () => {
				take(Words);
				throw new Error('render failed');
			}),
		).rejects.toThrow('render failed');
		await vi.waitFor(() => expect(log).toEqual(['done fr', 'done de']));
	});

	it('keeps the response status and headers', async () => {
		const { server } = await app();
		const response = await server.respond(
			page('fr'),
			async () => new Response('gone', { status: 410, headers: { 'x-kept': 'yes' } }),
		);
		expect([response.status, response.headers.get('x-kept')]).toEqual([410, 'yes']);
		const empty = await server.respond(page('fr'), async () => new Response(null, { status: 204 }));
		expect([empty.status, empty.body]).toEqual([204, null]);
	});

	it("refuses a service file's plugin export to the browser, and no other function", async () => {
		const log: string[] = [];
		const { server } = await app(log);
		browser(server, 'fr');
		await expect(__serverRpc(id('plugin', SERVICE), [])).rejects.toThrow();
		expect(log).toEqual([]);
		await expect(__serverRpc(id('plugin'), [])).resolves.toBe('an app function named plugin');
	});

	it('fails take() outside a request', async () => {
		await app();
		expect(() => take(Store)).toThrow(/no services are running/);
	});
});
