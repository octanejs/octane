/**
 * Serve data contracts from any server that speaks `Request` and `Response`.
 * A handler is reachable only through its contract, which parses the input
 * before the handler runs and the output before it leaves, so a handler can
 * never see unvalidated input.
 */
import * as devalue from 'devalue';
import { encodeReply } from './codec.js';
import {
	DataError,
	localReads,
	parse,
	served,
	type AccountGrant,
	type DataReply,
	type DataRequest,
	type Feed,
	type FeedFrame,
	type FeedRequest,
	type LocalRead,
	type Read,
	type Served,
	type Transport,
	type View,
	type Write,
} from './contracts.js';
import {
	decodeForm,
	FORM_KEY,
	FORM_OPERATION,
	FORM_TOKEN,
	FORM_WRITE,
	issueMap,
	type FormSeed,
} from './form.js';
import type { ServerCallContext } from '../server-call.js';
import { setHostTimeout, clearHostTimeout } from '../host-task.js';

/**
 * What a server integration knows of a request beyond the `Request` itself:
 * the viewer its middleware authenticated and its platform bindings. A server
 * call's context and a middleware `Context` both have this shape.
 */
export interface DataCaller {
	readonly viewer?: unknown;
	readonly platform?: unknown;
}

/** Serves HTTP requests, and the same contracts in process for a server render. */
export interface DataServer {
	(request: Request): Promise<Response>;
	/**
	 * A transport for a store that renders `request` on this server. Calls run
	 * in process, under the context `request` authenticates, with the same
	 * validation as a call over HTTP.
	 */
	transport(request: Request): Transport;
	/**
	 * Answer one store request sent through a `module server` function, as
	 * `serverTransport` encodes it. The call's request and signal stand in for
	 * an HTTP request's, so the same handlers serve both:
	 *
	 * ```tsrx
	 * module server {
	 *   export async function data(request: string, call: ServerCallContext) {
	 *     return handler.serve(request, call);
	 *   }
	 * }
	 * ```
	 */
	serve(request: string, call: ServerCallContext): Promise<string>;
	/**
	 * Answer one feed connection sent through a `module server` function, as
	 * `serverListener` encodes it. Each event is validated before it leaves.
	 * A connection ends after 25 seconds, within a server call's limit, and
	 * the store connects again from its cursor:
	 *
	 * ```tsrx
	 * module server {
	 *   export function events(request: string, call: ServerCallContext) {
	 *     return handler.listen(request, call);
	 *   }
	 * }
	 * ```
	 */
	listen(request: string, call: ServerCallContext): AsyncIterable<string>;
	/**
	 * Serve feeds over a WebSocket the host has accepted for `request`, to a
	 * store whose `listen` is a `webSocketListener`. The socket's first message
	 * asks for one feed; each frame is a message after it, with no time limit.
	 * Pass the viewer the host's middleware authenticated as `caller`. A
	 * request from another origin is refused, since a page on any site can
	 * open a socket with the user's cookies.
	 */
	accept(socket: FeedSocket, request: Request, caller?: DataCaller): void;
	/**
	 * Call before rendering a page. Signs the page's forms for the request's
	 * account and, when the request is a form's native POST, runs its write.
	 * Middleware passes its context as `caller`, so `context` sees its viewer.
	 */
	forms(request: Request, caller?: DataCaller): Promise<FormSession>;
}

/** The part of a server's WebSocket `accept` uses, as Bun, Deno, Workers and `ws` provide it. */
export interface FeedSocket {
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
	addEventListener(type: 'close', listener: () => void): void;
}

export interface FormSession {
	/** Send this instead of the page: a 303 back to the page once a submission is accepted. */
	readonly response: Response | null;
	/** The page's status: 200, or 400 or 403 when it shows a refused submission. */
	readonly status: number;
	/** Pass to the page's `createDataStore({ form })`, whose seed carries it to the browser. */
	readonly form: FormSeed;
}

/** The explicit owner's verified sign-in, separate from the app's context keys. */
export const accountGrant = Symbol('accountGrant');

export interface DataCall {
	readonly request: Request;
	readonly signal: AbortSignal;
	/** Only an in-process transport under an explicit fence supplies this. */
	readonly [accountGrant]?: AccountGrant | undefined;
	/** The client's ID for this write; pass it to the store that deduplicates. Empty for a read. */
	readonly operationId: string;
	/** Run another read in process, under the same context. */
	read<I, O>(read: Read<I, O>, input: I): Promise<O>;
}

export interface DataHandler {
	readonly contract: Read<any, any> | Write<any, any> | Feed<any, any>;
	readonly run: (input: any, call: any) => unknown;
}

/**
 * The function that serves contract `T`; `call` carries the request's
 * context. A read or write's handler receives its parsed input and returns
 * its output.
 *
 * A view's handler receives its parameters and the window to serve, and
 * returns that window's records in the view's order, each with the records
 * the view joins it to under their relation names.
 *
 * A feed's handler yields its frames for one connection, from just after
 * `call.cursor` when the client has one, until `call.signal` aborts. When it
 * cannot resume from that cursor it yields `{ gap: true }` first. A handler
 * that resumes yields its position first when `call.cursor` is null: a
 * server render reads it to start the page's feed from it.
 */
export type Implementation<C, T> =
	T extends View<infer P, any, infer R>
		? (
				input: ([P] extends [void] ? {} : P) & { readonly offset: number; readonly limit: number },
				call: C & DataCall,
			) => R[] | Promise<R[]>
		: T extends Read<infer I, infer O> | Write<infer I, infer O>
			? (input: I, call: C & DataCall) => O | Promise<O>
			: T extends Feed<infer P, infer E>
				? (
						params: P,
						call: C & DataCall & { readonly cursor: string | null },
					) => AsyncIterable<{ event?: E; id?: string; cursor?: string; gap?: boolean }>
				: never;

/** Pair a contract with the function that serves it. */
export type Handle<C> = <T extends DataHandler['contract']>(
	contract: T,
	run: Implementation<C, T>,
) => DataHandler;

/**
 * One implementation for each contract a module exports, under its export
 * name, except a contract declared with its own. One declared with a function
 * that needs more context than `C` provides is `never`, so it cannot be served.
 */
export type Implementations<C, G> = {
	[
		K in keyof G as G[K] extends DataHandler['contract']
			? G[K] extends Served<C & DataCall>
				? never
				: K
			: never
	]: G[K] extends Served<any> ? never : Implementation<C, G[K]>;
};

/**
 * Serve every contract a module exports, given its namespace:
 * `defineHandler(Books, { stats: (input, call) => …, addBook: … })`. The
 * type requires exactly one implementation per contract, so adding one to
 * the module fails to compile until it is served. A contract declared with
 * its implementation, `read({ … }, (input, call) => …)`, is served by it;
 * when every one is, `defineHandler(Books)` needs no object. Other exports
 * are ignored.
 */
export type DefineHandler<C> = <G extends object>(
	group: G,
	...implementations: {} extends Implementations<C, G>
		? [implementations?: NoInfer<Implementations<C, G>>]
		: [implementations: NoInfer<Implementations<C, G>>]
) => DataHandler[];

const handle: Handle<any> = (contract, run) => ({ contract, run });

const defineHandler: DefineHandler<any> = (group: any, implementations?: any) => {
	const handlers: DataHandler[] = [];
	for (const key in group) {
		const contract = group[key];
		const kind = contract?.kind;
		if (kind !== 'read' && kind !== 'write' && kind !== 'feed') continue;
		const run = implementations?.[key] ?? served.get(contract);
		if (typeof run !== 'function') throw new Error(`octane/data: no handler for "${key}"`);
		handlers.push({ contract, run });
	}
	return handlers;
};

/** Compare a submitted token in time independent of where it differs. */
function same(submitted: unknown, token: string): boolean {
	if (typeof submitted !== 'string' || submitted.length !== token.length) return false;
	let difference = 0;
	for (let i = 0; i < token.length; i++)
		difference |= submitted.charCodeAt(i) ^ token.charCodeAt(i);
	return difference === 0;
}

/** How long one feed connection lasts, under a server call's 30 second limit. */
const FEED_CONNECTION = 25_000;

/** A write may ask for at most this many reads back; the rest reload on their own. */
const MAX_REFRESH = 8;

/**
 * A reply's or feed frame's text: JSON where JSON keeps it exactly, for a
 * client that asked (see codec.ts), and devalue for one that did not, which
 * reads nothing else.
 */
const replyText = (reply: DataReply | FeedFrame, payload?: DataRequest | FeedRequest) =>
	(payload as { json?: unknown } | undefined)?.json === true
		? encodeReply(reply)
		: devalue.stringify(reply);

function respond(status: number, reply: DataReply, payload?: DataRequest): Response {
	return new Response(replyText(reply, payload), {
		status,
		headers: { 'content-type': 'application/json' },
	});
}

/**
 * Options come first so the context type they produce types every handler:
 * `createDataHandler({ context }, (handle) => [handle(books, (input, call) => …)])`,
 * or a whole module's contracts at once with
 * `(handle, defineHandler) => defineHandler(Books, { … })`.
 */
export function createDataHandler<C extends object = {}>(
	options: {
		/** Authenticate the request and return what handlers need, such as the viewer. */
		context?: (request: Request, caller?: DataCaller) => C | Promise<C>;
		/** Origins other than the request's own that may call this endpoint. */
		allowedOrigins?: readonly string[];
		/**
		 * Signs form tokens. Required for `forms()`; keep it out of client code. At
		 * least 16 bytes (128 bits) of random text, the same for every server process.
		 */
		secret?: string;
		/** The account a request acts for. A form signed for one account is refused for another. */
		grant?: (context: C) => string;
	},
	define: (handle: Handle<C>, defineHandler: DefineHandler<C>) => readonly DataHandler[],
): DataServer {
	const { secret } = options;
	// A secret an attacker can guess lets them sign tokens for any account; an empty one from a
	// blank variable would otherwise fail on every form instead of at startup.
	if (
		secret !== undefined &&
		(typeof secret !== 'string' || new TextEncoder().encode(secret).length < 16)
	)
		throw new Error(
			'octane/data: createDataHandler needs a `secret` of at least 16 bytes (128 bits) of random text',
		);
	const byName = new Map<string, DataHandler>();
	for (const handler of define(handle, defineHandler)) {
		const { name } = handler.contract;
		if (byName.has(name)) throw new Error(`octane/data: two handlers are named "${name}"`);
		byName.set(name, handler);
	}

	async function run(
		kind: 'read' | 'write',
		name: unknown,
		input: unknown,
		call: C & DataCall,
		local?: LocalRead,
	): Promise<unknown> {
		const handler = typeof name === 'string' ? byName.get(name) : undefined;
		if (!handler || handler.contract.kind !== kind) throw new DataError('not_found');
		const { contract } = handler;
		const parsed = contract.input ? await parse(contract.input, input) : undefined;
		const output = await handler.run(parsed, call);
		if (!contract.output) return output;
		if (kind === 'read') {
			const schema = contract.output;
			if (local) local.output = schema;
			return parse(schema, output);
		}
		try {
			return await parse(contract.output, output);
		} catch (cause) {
			// The handler finished. A bad result cannot establish that its write was refused.
			throw new Error('octane/data: invalid write result', { cause });
		}
	}

	const contextFor = async (request: Request, caller?: DataCaller) =>
		options.context ? await options.context(request, caller) : ({} as C);

	function callFor(
		context: C,
		request: Request,
		operationId: string,
		signal = request.signal,
		grant?: AccountGrant,
	): C & DataCall {
		const call: C & DataCall = {
			...context,
			request,
			signal,
			[accountGrant]: grant,
			operationId,
			read: (read, input) => run('read', read.name, input, call) as Promise<any>,
		};
		return call;
	}

	const allowed = (request: Request) => {
		const origin = request.headers.get('origin');
		return (
			origin === null ||
			origin === new URL(request.url).origin ||
			!!options.allowedOrigins?.includes(origin)
		);
	};

	/**
	 * A feed's cursor now: the first frame its handler yields when it starts with
	 * no cursor, or null when that frame carries none.
	 */
	async function position(name: unknown, input: unknown, call: C & DataCall) {
		const handler = typeof name === 'string' ? byName.get(name) : undefined;
		if (!handler || handler.contract.kind !== 'feed') throw new DataError('not_found');
		const { contract } = handler;
		const params = contract.params ? await parse(contract.params, input) : undefined;
		const ended = new AbortController();
		const signal = AbortSignal.any([call.signal, ended.signal]);
		const frames = handler.run(params, {
			...call,
			signal,
			cursor: null,
		}) as AsyncIterable<FeedFrame>;
		const iterator = frames[Symbol.asyncIterator]();
		try {
			const first = await iterator.next();
			return !first.done && typeof first.value.cursor === 'string' ? first.value.cursor : null;
		} finally {
			ended.abort();
			void Promise.resolve(iterator.return?.()).catch(() => {});
		}
	}

	/** Answer one request. Anything but a reply means the outcome is unknown. */
	async function answer(
		payload: DataRequest,
		request: Request,
		server?: ServerCallContext,
		grant?: AccountGrant,
		signal = server?.signal,
		local?: LocalRead,
	): Promise<DataReply> {
		try {
			const operationId = payload.kind === 'write' ? String(payload.operationId ?? '') : '';
			const context = await contextFor(request, server);
			const call = callFor(context, request, operationId, signal, grant);
			if (payload.kind === 'position') {
				return { ok: true, value: await position(payload.name, payload.input, call) };
			}
			let value = await run(payload.kind, payload.name, payload.input, call, local);
			if (local) {
				// A wrapper can edit even a nested field once it sees the value. The
				// owner may reuse validation only if it is the first to read it.
				local.value = value;
				return (local.reply = {
					ok: true,
					get value() {
						local.reply = undefined;
						return value;
					},
					set value(next) {
						local.reply = undefined;
						value = next;
					},
				});
			}
			if (payload.kind !== 'write' || !Array.isArray(payload.refresh)) return { ok: true, value };
			// The write has committed. A read that fails here is left for the client to reload.
			const refreshed = [];
			for (const item of payload.refresh.slice(0, MAX_REFRESH)) {
				try {
					const fresh = await run('read', item.name, item.input, call);
					refreshed.push({ name: item.name, input: item.input, value: fresh });
				} catch {}
			}
			return { ok: true, value, refreshed };
		} catch (error) {
			if (!(error instanceof DataError)) throw error;
			return { ok: false, code: error.code, data: error.data, issues: error.issues };
		}
	}

	const serve = async (request: Request): Promise<Response> => {
		if (request.method !== 'POST' || !allowed(request)) {
			return respond(403, { ok: false, code: 'forbidden' });
		}
		try {
			// A refusal is an answer, not a transport failure: browsers log every 4xx fetch.
			const payload = devalue.parse(await request.text()) as DataRequest;
			return respond(200, await answer(payload, request), payload);
		} catch {
			// Not a reply: the client must not read an unexpected failure as a refusal.
			return new Response(null, { status: 500 });
		}
	};
	/**
	 * One feed connection's frames: an empty one once it is open, then each
	 * event validated, until `lifetime` ends.
	 */
	async function* frames(
		payload: FeedRequest,
		request: Request,
		caller: DataCaller & { readonly signal: AbortSignal },
		lifetime: number,
	): AsyncGenerator<FeedFrame> {
		const handler = typeof payload.name === 'string' ? byName.get(payload.name) : undefined;
		if (!handler || handler.contract.kind !== 'feed') throw new DataError('not_found');
		const contract = handler.contract;
		const params = contract.params ? await parse(contract.params, payload.params) : undefined;
		const ended = new AbortController();
		const signal = AbortSignal.any([caller.signal, ended.signal]);
		const call = {
			...callFor(await contextFor(request, caller), request, '', signal),
			cursor: typeof payload.cursor === 'string' ? payload.cursor : null,
		};
		const iterator = (handler.run(params, call) as AsyncIterable<FeedFrame>)[
			Symbol.asyncIterator
		]();
		const timeUp = new Promise<null>((resolve) => {
			if (lifetime === Infinity) return;
			const timer = setHostTimeout(() => resolve(null), lifetime);
			signal.addEventListener('abort', () => clearHostTimeout(timer), { once: true });
		});
		try {
			yield {};
			while (true) {
				const next = await Promise.race([iterator.next(), timeUp]);
				if (next === null || next.done) return;
				const { event, id, cursor, gap } = next.value;
				const position = typeof cursor === 'string' ? { cursor } : {};
				if (!('event' in next.value)) {
					yield gap === true ? { gap: true, ...position } : position;
					continue;
				}
				if (gap === true) yield { gap: true };
				let checked: { value: unknown } | null = null;
				try {
					checked = { value: await parse(contract.event, event) };
				} catch {}
				// An event that fails its contract never leaves; the client hears it missed one.
				yield checked
					? { event: checked.value, ...(typeof id === 'string' ? { id } : {}), ...position }
					: { gap: true, ...position };
			}
		} finally {
			ended.abort();
			void Promise.resolve(iterator.return?.()).catch(() => {});
		}
	}

	let signing: Promise<CryptoKey> | undefined;
	/** An HMAC of the account, so a token is valid only for the account it was issued to. */
	async function sign(message: string): Promise<string> {
		const { secret } = options;
		if (!secret) throw new Error('octane/data: forms() needs a `secret`');
		const encoder = new TextEncoder();
		signing ??= crypto.subtle.importKey(
			'raw',
			encoder.encode(secret),
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['sign'],
		);
		const mac = await crypto.subtle.sign('HMAC', await signing, encoder.encode(message));
		return btoa(String.fromCharCode(...new Uint8Array(mac)))
			.replace(/\+/g, '-')
			.replace(/\//g, '_')
			.replace(/=+$/, '');
	}

	async function forms(request: Request, caller?: DataCaller): Promise<FormSession> {
		const context = await contextFor(request, caller);
		const form: FormSeed = {
			token: await sign(`form\n${options.grant?.(context) ?? ''}`),
			nonce: `v2:${crypto.randomUUID()}`,
			outcome: null,
		};
		const type = request.headers.get('content-type') ?? '';
		const submitted =
			request.method === 'POST' &&
			(type.startsWith('application/x-www-form-urlencoded') ||
				type.startsWith('multipart/form-data'));
		const data = submitted ? await request.formData() : null;
		const name = data?.get(FORM_WRITE);
		if (!data || typeof name !== 'string') return { response: null, status: 200, form };

		const key = String(data.get(FORM_KEY) ?? '');
		const handler = byName.get(name);
		const fields = handler?.contract.kind === 'write' ? handler.contract.form : undefined;
		const decoded = fields ? decodeForm(fields, data) : undefined;
		try {
			if (!decoded) throw new DataError('not_found');
			if (!allowed(request) || !same(data.get(FORM_TOKEN), form.token)) {
				throw new DataError('forbidden');
			}
			if (decoded.issues.length > 0) throw new DataError('invalid', undefined, decoded.issues);
			const operation = data.get(FORM_OPERATION);
			const operationId =
				typeof operation === 'string' && operation.startsWith('v2:')
					? await sign(
							JSON.stringify([
								'submission',
								form.token,
								name,
								key,
								operation,
								Object.keys(decoded.input)
									.sort()
									.map((field) => [field, decoded.input[field]]),
							]),
						)
					: typeof operation === 'string' && operation.length > 0 && operation.length <= 200
						? operation
						: crypto.randomUUID();
			await run('write', name, decoded.input, callFor(context, request, operationId));
		} catch (error) {
			if (!(error instanceof DataError)) throw error;
			const values = decoded?.values ?? {};
			const outcome = {
				write: name,
				key,
				pending: false,
				values,
				issues: issueMap(error.issues),
				error: error.code,
			};
			return {
				response: null,
				status: error.code === 'forbidden' ? 403 : 400,
				form: { ...form, outcome },
			};
		}
		// Back to the page, now rendered with the write applied.
		const { pathname, search } = new URL(request.url);
		const response = new Response(null, { status: 303, headers: { location: pathname + search } });
		return { response, status: 303, form };
	}

	return Object.assign(serve, {
		transport:
			(request: Request): Transport =>
			(payload, signal, _, grant) => {
				const local = localReads.get(payload);
				if (local) localReads.delete(payload);
				return answer(
					payload,
					request,
					undefined,
					grant,
					grant && AbortSignal.any([request.signal, signal]),
					local,
				);
			},
		forms,
		// As over HTTP: a server call carries only plain data.
		serve: async (request: string, call: ServerCallContext) => {
			const payload = devalue.parse(request) as DataRequest;
			return replyText(await answer(payload, call.request, call), payload);
		},
		async *listen(request: string, call: ServerCallContext) {
			const payload = devalue.parse(request) as FeedRequest;
			for await (const frame of frames(payload, call.request, call, FEED_CONNECTION)) {
				yield replyText(frame, payload);
			}
		},
		accept(socket: FeedSocket, request: Request, caller?: DataCaller) {
			// A browser opens a socket to any origin, with the user's cookies: refuse other pages.
			if (!allowed(request)) return socket.close(1008, 'forbidden');
			const closed = new AbortController();
			socket.addEventListener('close', () => closed.abort());
			let started = false;
			socket.addEventListener('message', (message) => {
				if (started) return;
				started = true;
				void (async () => {
					try {
						const payload = devalue.parse(String(message.data)) as FeedRequest;
						const connection = { ...caller, signal: closed.signal };
						for await (const frame of frames(payload, request, connection, Infinity)) {
							socket.send(replyText(frame, payload));
						}
						socket.close(1000);
					} catch {
						if (!closed.signal.aborted) socket.close(1011);
					}
				})();
			});
		},
	});
}
