import { describe, it, expect, vi } from 'vitest';
import { installTestClock } from 'octane/testing';
import { __serverRpc, __serverRpcPreload } from 'octane/internal/server-rpc';
import * as devalue from 'devalue';
import {
	executeServerFunction,
	executeServerFunctionStream,
	type ServerCallContext,
} from 'octane/server';
import { __registerServerFunction, __setServerCallContextSource } from 'octane/internal/server';

// As a compiled module with server function stubs does.
__serverRpcPreload();

// The dev RPC executor the vite plugin loads via ssrLoadModule('octane/server').
// Wire format is devalue on both sides, mirroring @ripple-ts/adapter's client
// stub: request body = devalue.stringify(args), response = devalue-encoded
// { value } envelope read as devalue.parse(text).value.

function clientCall(args: unknown[]) {
	return devalue.stringify(args);
}
function clientRead(response: string) {
	return devalue.parse(response).value;
}

describe('executeServerFunction', () => {
	it('injects host context without accepting a browser-provided viewer', async () => {
		const request = new Request('https://octane.test/');
		const context = { request, signal: request.signal, viewer: 'authorized-viewer' };
		const read = __registerServerFunction(
			async (id: string, context: ServerCallContext<string>) => ({ id, viewer: context.viewer }),
			1,
			{ id: 'deadbeef', module: '/read.ts', export: 'read' },
		);

		const result = await executeServerFunction(read, clientCall(['A']), context);
		expect(clientRead(result)).toEqual({ id: 'A', viewer: 'authorized-viewer' });
		await expect(
			executeServerFunction(read, clientCall(['A', { viewer: 'attacker' }]), context),
		).rejects.toMatchObject({ code: 'OCTANE_INVALID_RPC_PAYLOAD' });
	});

	it('preserves an omitted optional argument before trusted context', async () => {
		const request = new Request('https://octane.test/');
		const read = __registerServerFunction(
			(label = 'default', context: ServerCallContext<string>) => label + ':' + context.viewer,
			1,
			{ id: 'deadbeef', module: '/read.ts', export: 'read' },
		);
		const result = await executeServerFunction(read, clientCall([]), {
			request,
			signal: request.signal,
			viewer: 'viewer',
		});
		expect(clientRead(result)).toBe('default:viewer');
	});

	it('reauthorizes aliased in-process calls and keeps cancellation local', async () => {
		const request = new Request('https://octane.test/');
		const controller = new AbortController();
		const targets: string[] = [];
		__setServerCallContextSource({
			getStore: () => ({
				invoke(target, options, execute) {
					targets.push(target.export);
					return execute({
						request,
						signal: options.signal ?? request.signal,
						viewer: 'trusted',
					});
				},
			}),
		});
		try {
			const read = __registerServerFunction(
				(_id: string, context: ServerCallContext) => ({
					viewer: context.viewer,
					localSignal: context.signal === controller.signal,
					frozen: Object.isFrozen(context),
				}),
				1,
				{ id: 'deadbeef', module: '/read.ts', export: 'read' },
			);
			const alias = read;
			await expect(alias('A', { signal: controller.signal })).resolves.toEqual({
				viewer: 'trusted',
				localSignal: true,
				frozen: true,
			});
			await alias('B');
			expect(targets).toEqual(['read', 'read']);
			controller.abort();
			await expect(alias('C', { signal: controller.signal })).rejects.toMatchObject({
				name: 'AbortError',
			});
			expect(targets).toEqual(['read', 'read']);
		} finally {
			__setServerCallContextSource({ getStore: () => undefined });
		}
	});

	it('requires trusted request context and never falls back to global authority', async () => {
		const read = __registerServerFunction((context: ServerCallContext) => context.viewer, 0, {
			id: 'deadbeef',
			module: '/read.ts',
			export: 'read',
		});
		__setServerCallContextSource({ getStore: () => undefined });
		await expect(read()).rejects.toThrow('active server request');
		await expect(executeServerFunction(read, clientCall([]))).rejects.toThrow(
			'trusted request context',
		);
	});

	it('applies the decoded argument array and returns the { value } envelope', async () => {
		const add = (a: number, b: number) => a + b;
		const response = await executeServerFunction(add, clientCall([2, 40]));
		expect(clientRead(response)).toBe(42);
	});

	it('awaits async server functions', async () => {
		const fn = async (name: string) => `hi ${name}`;
		const response = await executeServerFunction(fn, clientCall(['octane']));
		expect(clientRead(response)).toBe('hi octane');
	});

	it('round-trips rich values JSON cannot represent', async () => {
		const echo = (v: unknown) => v;
		const shared = { label: 'shared' };
		const cycle: { self?: unknown } = {};
		cycle.self = cycle;
		const payload = {
			when: new Date(0),
			tags: new Map([['a', 1]]),
			set: new Set([1, 2]),
			missing: undefined,
			aliases: [shared, shared],
			cycle,
		};
		const response = await executeServerFunction(echo, clientCall([payload]));
		const out = clientRead(response) as typeof payload;
		expect(out.when).toBeInstanceOf(Date);
		expect(out.when.getTime()).toBe(0);
		expect(out.tags).toBeInstanceOf(Map);
		expect(out.tags.get('a')).toBe(1);
		expect(out.set).toBeInstanceOf(Set);
		expect('missing' in out && out.missing === undefined).toBe(true);
		expect(out.aliases[0]).toBe(out.aliases[1]);
		expect(out.cycle.self).toBe(out.cycle);
	});

	it('propagates a thrown server error as a rejection', async () => {
		const boom = () => {
			throw new Error('nope');
		};
		await expect(executeServerFunction(boom, clientCall([]))).rejects.toThrow('nope');
	});

	it.each(['{', '{}', 'null', '"value"', '[999]'])(
		'rejects malformed or non-array server-function payload %s before invocation',
		async (body) => {
			let invoked = false;
			const fn = () => {
				invoked = true;
			};

			await expect(executeServerFunction(fn, body)).rejects.toMatchObject({
				code: 'OCTANE_INVALID_RPC_PAYLOAD',
			});
			expect(invoked).toBe(false);
		},
	);

	it('is NOT plain-JSON compatible (the devalue graph format is intentional)', async () => {
		const first = (...args: unknown[]) => args.length;
		const response = await executeServerFunction(first, clientCall([1, 2]));
		expect(clientRead(response)).toBe(2);
		// A JSON.parse of the same body would mis-split the indexed graph into
		// the wrong argument count; pin that the encoding really is devalue.
		expect(JSON.parse(clientCall([1, 2]))).not.toEqual([1, 2]);
	});
});

describe('streamed server-function results', () => {
	it.each([
		['consumer', 'unread'],
		['consumer', 'first pull'],
		['request', 'unread'],
		['request', 'first pull'],
		['timeout', 'unread'],
		['timeout', 'first pull'],
	] as const)(
		'releases a late upstream after %s cancellation with %s',
		async (cancellation, reading) => {
			if (cancellation === 'timeout') {
				vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			}
			const setup = Promise.withResolvers<AsyncIterable<string>>();
			const started = Promise.withResolvers<void>();
			const cancellationController = new AbortController();
			const cancelled = vi.fn();
			const upstream = new ReadableStream<string>({ cancel: cancelled }, { highWaterMark: 0 });
			const iterable = upstream.values();
			const request = new Request('https://octane.test/', {
				signal: cancellationController.signal,
			});
			const stream = executeServerFunctionStream(
				() => {
					started.resolve();
					return setup.promise;
				},
				'[1,["array",[]]]',
				{ request, signal: request.signal, viewer: undefined },
				cancellation === 'timeout' ? { timeoutMs: 10 } : undefined,
			);
			await started.promise;
			const reader = reading === 'first pull' ? stream.getReader() : undefined;
			const pending = reader?.read();
			await new Promise<void>((resolve) => setImmediate(resolve));
			try {
				if (cancellation === 'timeout') vi.advanceTimersByTime(10);
				else if (cancellation === 'request') cancellationController.abort();
				else if (reader) await reader.cancel();
				else await stream.cancel();
				setup.resolve(iterable);
				await new Promise<void>((resolve) => setImmediate(resolve));
				await pending?.catch(() => {});
				expect(cancelled).toHaveBeenCalledOnce();
				expect(upstream.locked).toBe(false);
			} finally {
				setup.resolve(iterable);
				cancellationController.abort();
				if (reader) {
					await reader.cancel().catch(() => {});
					reader.releaseLock();
				} else await stream.cancel().catch(() => {});
				await iterable.return?.();
				if (cancellation === 'timeout') vi.useRealTimers();
			}
		},
	);

	function endpoint(fn: (...args: any[]) => unknown) {
		return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
			const request = new Request(new URL(String(input), document.baseURI), init);
			expect(new URL(request.url).origin).toBe(location.origin);
			return new Response(
				executeServerFunctionStream(fn, await request.text(), {
					request,
					signal: request.signal,
					viewer: 'viewer',
				}),
				{ headers: { 'Content-Type': 'application/x-octane-rpc+ndjson' } },
			);
		});
	}

	it.each(['throws', 'rejects'] as const)(
		'keeps unread cancellation settled when late source cleanup %s',
		async (failure) => {
			const setup = Promise.withResolvers<AsyncIterable<unknown>>();
			const started = Promise.withResolvers<void>();
			let released = false;
			const stream = executeServerFunctionStream(() => {
				started.resolve();
				return setup.promise;
			}, '[1,["array",[]]]');
			await started.promise;
			await stream.cancel();
			setup.resolve({
				[Symbol.asyncIterator]() {
					return {
						async next() {
							return { value: undefined, done: true };
						},
						return() {
							released = true;
							const error = new Error('Source cleanup failed');
							if (failure === 'throws') throw error;
							return Promise.reject(error);
						},
					};
				},
			});
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(released).toBe(true);
		},
	);

	it('leaves source values demand driven and releases the source after normal completion', async () => {
		const produced: string[] = [];
		const upstream = new ReadableStream<string>(
			{
				pull(controller) {
					if (produced.length === 2) controller.close();
					else {
						const value = produced.length === 0 ? 'first' : 'second';
						produced.push(value);
						controller.enqueue(value);
					}
				},
			},
			{ highWaterMark: 0 },
		);
		const iterable = upstream.values();
		const fetch = endpoint(() => iterable);
		try {
			const values = (await __serverRpc('deadbeef', [], {}, true)) as AsyncIterable<string>;
			const iterator = values[Symbol.asyncIterator]();
			expect(produced).toEqual([]);
			await expect(iterator.next()).resolves.toEqual({ value: 'first', done: false });
			expect(produced).toEqual(['first']);
			await expect(iterator.next()).resolves.toEqual({ value: 'second', done: false });
			expect(produced).toEqual(['first', 'second']);
			await expect(iterator.next()).resolves.toEqual({ value: undefined, done: true });
			expect(upstream.locked).toBe(false);
		} finally {
			fetch.mockRestore();
			await iterable.return?.();
		}
	});

	it('round-trips ready values on the page origin despite an external document base', async () => {
		const fetch = endpoint(() => ({ missing: undefined, value: -0 }));
		const base = document.createElement('base');
		base.href = 'https://external-base.test/';
		document.head.prepend(base);
		try {
			await expect(__serverRpc('deadbeef', [], {}, true)).resolves.toEqual({
				missing: undefined,
				value: -0,
			});
		} finally {
			base.remove();
			fetch.mockRestore();
		}
	});

	it('publishes each yielded value and closes the producer when iteration ends early', async () => {
		let closed = false;
		const fetch = endpoint(async function* () {
			try {
				yield 'first';
				yield 'second';
			} finally {
				closed = true;
			}
		});
		try {
			const values = (await __serverRpc('deadbeef', [], {}, true)) as AsyncIterable<string>;
			const iterator = values[Symbol.asyncIterator]();
			await expect(iterator.next()).resolves.toEqual({ value: 'first', done: false });
			await iterator.return?.();
			expect(closed).toBe(true);
		} finally {
			fetch.mockRestore();
		}
	});

	it('orders overlapping next calls and accepts a stream exceeding one mebibyte', async () => {
		const value = 'x'.repeat(600_000);
		const fetch = endpoint(async function* () {
			yield value;
			yield value + '!';
		});
		try {
			const values = (await __serverRpc('deadbeef', [], {}, true)) as AsyncIterable<string>;
			const iterator = values[Symbol.asyncIterator]();
			await expect(
				Promise.all([iterator.next(), iterator.next(), iterator.next()]),
			).resolves.toEqual([
				{ value, done: false },
				{ value: value + '!', done: false },
				{ value: undefined, done: true },
			]);
		} finally {
			fetch.mockRestore();
		}
	});

	it('rejects unresolved Promise arguments without dispatching the server function', async () => {
		let invoked = false;
		const fetch = endpoint(() => {
			invoked = true;
		});
		try {
			await expect(__serverRpc('deadbeef', [Promise.resolve(1)], {}, true)).rejects.toThrow();
			expect(invoked).toBe(false);
		} finally {
			fetch.mockRestore();
		}
	});

	it('rejects an incomplete response rather than treating the last value as complete', async () => {
		const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response('[1,0,"value",["string","partial"]]\n', {
				headers: { 'Content-Type': 'application/x-octane-rpc+ndjson' },
			}),
		);
		try {
			await expect(__serverRpc('deadbeef', [], {}, true)).rejects.toThrow('terminal frame');
		} finally {
			fetch.mockRestore();
		}
	});

	it('rejects reordered result frames before publishing their values', async () => {
		const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response('[1,99,"value",["string","stale"]]\n[1,100,"complete",null]\n', {
				headers: { 'Content-Type': 'application/x-octane-rpc+ndjson' },
			}),
		);
		try {
			await expect(__serverRpc('deadbeef', [], {}, true)).rejects.toThrow('out-of-order');
		} finally {
			fetch.mockRestore();
		}
	});

	it('distinguishes pre-dispatch cancellation, rejected authorization, and lost acknowledgement', async () => {
		const fetch = vi.spyOn(globalThis, 'fetch');
		const cancellation = new AbortController();
		cancellation.abort();
		try {
			await expect(
				__serverRpc('deadbeef', [], { signal: cancellation.signal }, true),
			).rejects.toMatchObject({ name: 'AbortError' });
			expect(fetch).not.toHaveBeenCalled();
			fetch.mockResolvedValueOnce(
				new Response('{"error":"Denied"}', {
					status: 403,
					headers: { 'Octane-RPC-Outcome': 'rejected' },
				}),
			);
			await expect(__serverRpc('deadbeef', [], {}, true)).rejects.toMatchObject({ status: 403 });
			fetch.mockRejectedValueOnce(new TypeError('Connection lost after accepting the write'));
			await expect(__serverRpc('deadbeef', [], {}, true)).rejects.toMatchObject({
				code: 'OCTANE_RPC_UNCERTAIN',
			});
		} finally {
			fetch.mockRestore();
		}
	});

	it.each(['before any value', 'after a yielded value'])(
		'keeps completed server work uncertain when delivery fails %s',
		async (phase) => {
			const saved: string[] = [];
			const fetch = endpoint(
				phase === 'before any value'
					? () => {
							saved.push('saved');
							throw new Error('private token and database details');
						}
					: async function* () {
							saved.push('saved');
							yield 'first';
							throw new Error('private token and database details');
						},
			);
			try {
				let result = __serverRpc('deadbeef', [], {}, true);
				if (phase === 'after a yielded value') {
					const values = (await result) as AsyncIterable<string>;
					const iterator = values[Symbol.asyncIterator]();
					await expect(iterator.next()).resolves.toEqual({ value: 'first', done: false });
					result = iterator.next();
				}
				await expect(result).rejects.toMatchObject({
					message: 'Server function failed',
					code: 'OCTANE_RPC_UNCERTAIN',
				});
				expect(saved).toEqual(['saved']);
				expect(fetch).toHaveBeenCalledTimes(1);
			} finally {
				fetch.mockRestore();
			}
		},
	);

	it('includes stalled response headers in the invocation deadline', async () => {
		const clock = installTestClock();
		const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(
			(_url, options) =>
				new Promise((_, reject) => {
					options?.signal?.addEventListener('abort', () => reject(options.signal!.reason), {
						once: true,
					});
				}),
		);
		let outcome: unknown;
		try {
			void __serverRpc('deadbeef', [], {}, true, { timeoutMs: 10 }).catch((error) => {
				outcome = error;
			});
			await clock.advance(9);
			expect(outcome).toBeUndefined();
			await clock.advance(1);
			expect(outcome).toMatchObject({ code: 'OCTANE_RPC_UNCERTAIN' });
		} finally {
			fetch.mockRestore();
			clock.uninstall();
		}
	});

	it('settles authoritative HTTP rejection without waiting for an unframed error body', async () => {
		vi.useFakeTimers();
		const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(new ReadableStream({ cancel: () => new Promise(() => {}) }), {
				status: 403,
				headers: { 'Octane-RPC-Outcome': 'rejected' },
			}),
		);
		let outcome: unknown;
		try {
			void __serverRpc('deadbeef', [], {}, true, { timeoutMs: 10 }).catch((error) => {
				outcome = error;
			});
			await vi.advanceTimersByTimeAsync(20);
			expect(outcome).toMatchObject({ status: 403 });
			expect(outcome).not.toHaveProperty('code', 'OCTANE_RPC_UNCERTAIN');
		} finally {
			fetch.mockRestore();
			vi.useRealTimers();
		}
	});

	it('settles a malformed-result error even when transport cancellation never settles', async () => {
		vi.useFakeTimers();
		const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode('invalid\n'));
					},
					cancel: () => new Promise(() => {}),
				}),
				{ headers: { 'Content-Type': 'application/x-octane-rpc+ndjson' } },
			),
		);
		let outcome: unknown;
		try {
			void __serverRpc('deadbeef', [], {}, true, { timeoutMs: 10 }).catch((error) => {
				outcome = error;
			});
			await vi.advanceTimersByTimeAsync(20);
			expect(outcome).toMatchObject({ code: 'OCTANE_RPC_UNCERTAIN' });
		} finally {
			fetch.mockRestore();
			vi.useRealTimers();
		}
	});
});

// A page's first call loads the response reader on demand. The request and the
// argument snapshot must not wait for it.
describe('first server call on a page', () => {
	type Reader = typeof import('../src/server-rpc-response.js');
	const reader = (): Promise<Reader> => import('../src/server-rpc-response.js');

	// While the document is loading, the reader waits for its load event, which
	// these tests dispatch only when they mean to. A test that controls the reader
	// hands this client its own loader instead of mocking the module: a module
	// mock is shared by every test, so one test's unfinished load could answer
	// the next test's import.
	async function freshClient(load?: () => Promise<Reader>) {
		vi.resetModules();
		const readyState = vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading');
		try {
			const client = await import('../src/server-rpc-client.js');
			if (load) client.registerResponseReader(load);
			else (await import('../src/internal/server-rpc.js')).__serverRpcPreload();
			return client;
		} finally {
			readyState.mockRestore();
		}
	}

	it('loads the reader once the page has loaded and gone idle, before any call', async () => {
		const load = vi.fn(reader);
		await freshClient(load);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(load).not.toHaveBeenCalled();
		window.dispatchEvent(new Event('load'));
		await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
		await load.mock.results[0]!.value;
	});

	it.each([false, true])(
		'sends the request at call time with the arguments it was called with (stream: %s)',
		async (stream) => {
			const { __serverRpc } = await freshClient();
			const response = Promise.withResolvers<Response>();
			const fetch = vi.spyOn(globalThis, 'fetch').mockReturnValue(response.promise);
			try {
				const input = { text: 'original' };
				const result = __serverRpc('deadbeef', [input], {}, stream);
				input.text = 'mutated after the call';
				expect(fetch).toHaveBeenCalledOnce();
				const body = String(fetch.mock.calls[0]![1]!.body);
				expect(body).toContain('original');
				expect(body).not.toContain('mutated');
				response.resolve(
					stream
						? new Response(
								executeServerFunctionStream(() => 'answer', '[1,["array",[]]]'),
								{ headers: { 'Content-Type': 'application/x-octane-rpc+ndjson' } },
							)
						: new Response(devalue.stringify({ value: 'answer' })),
				);
				await expect(result).resolves.toBe('answer');
			} finally {
				fetch.mockRestore();
			}
		},
	);

	it.each([
		['lost', () => Promise.reject(new TypeError('Connection lost after accepting the write'))],
		[
			'aborted',
			(_: unknown, init: RequestInit) =>
				new Promise((_resolve, reject) =>
					init.signal!.addEventListener('abort', () => reject(init.signal!.reason)),
				),
		],
	] as const)(
		'settles a request %s before the reader loads at once, as uncertain',
		async (_, request) => {
			// Like a chunk fetched over the network, the reader arrives later.
			const arrival = Promise.withResolvers<void>();
			const load = vi.fn(async () => {
				await arrival.promise;
				return reader();
			});
			const { __serverRpc } = await freshClient(load);
			// A plain function: a spy would observe the rejected request itself.
			vi.stubGlobal('fetch', request);
			const unhandled = vi.fn();
			process.on('unhandledRejection', unhandled);
			try {
				const cancellation = new AbortController();
				const call = __serverRpc('deadbeef', [], { signal: cancellation.signal }, true);
				cancellation.abort();
				await expect(call).rejects.toMatchObject({ code: 'OCTANE_RPC_UNCERTAIN' });
				arrival.resolve();
				await load.mock.results[0]!.value;
				await new Promise((resolve) => setTimeout(resolve, 10));
				expect(unhandled).not.toHaveBeenCalled();
			} finally {
				arrival.resolve();
				process.off('unhandledRejection', unhandled);
				vi.unstubAllGlobals();
			}
		},
	);

	it('reports a reader that fails to load as uncertain and retries it on the next call', async () => {
		const load = vi.fn(reader).mockRejectedValueOnce(new Error('chunk failed to load'));
		const { __serverRpc } = await freshClient(load);
		const fetch = vi
			.spyOn(globalThis, 'fetch')
			.mockImplementation(async () => new Response(devalue.stringify({ value: 'answer' })));
		try {
			await expect(__serverRpc('deadbeef', [])).rejects.toMatchObject({
				code: 'OCTANE_RPC_UNCERTAIN',
			});
			await expect(__serverRpc('deadbeef', [])).resolves.toBe('answer');
			expect(fetch).toHaveBeenCalledTimes(2);
		} finally {
			fetch.mockRestore();
		}
	});
});
