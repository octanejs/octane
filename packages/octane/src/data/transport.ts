import * as devalue from 'devalue';
import { enqueueFrame } from './inspection.js';
import { decodeReply } from './codec.js';
import type {
	DataReply,
	DataRequest,
	FeedFrame,
	FeedRequest,
	Listener,
	Transport,
} from './contracts.js';

declare const process: { env: { NODE_ENV?: string } };

/**
 * A request as the transports send it: devalue, which every server reads, and
 * asking for a reply in JSON where JSON keeps it exactly, which a server that
 * knows how sends (see codec.ts). An older server ignores the ask.
 */
const sent = (request: DataRequest | FeedRequest) => devalue.stringify({ ...request, json: true });

/**
 * Send requests to a `createDataHandler` endpoint. The request is devalue, and
 * the reply devalue or JSON, as for `module server` calls, so dates, maps and
 * sets survive the wire.
 * A response that is not a reply, such as a proxy error page, rejects: the
 * store then treats a write's outcome as unknown instead of as refused.
 */
export function httpTransport(
	url: string,
	options: { fetch?: typeof fetch; headers?: Record<string, string> } = {},
): Transport {
	const send = options.fetch ?? fetch;
	return async (request: DataRequest, signal: AbortSignal): Promise<DataReply> => {
		const response = await send(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json', ...options.headers },
			body: sent(request),
			signal,
		});
		return decodeReply(await response.text()) as DataReply;
	};
}

/**
 * Send requests through a `module server` function that answers them with
 * `DataServer.serve`. In the browser the compiler's stub sends each one as a
 * server call, under the app's origin checks and middleware; during a server
 * render the same call runs in process. A failed call rejects, so the store
 * treats a write's outcome as unknown.
 */
export function serverTransport(
	send: (request: string, options?: { signal?: AbortSignal }) => Promise<string>,
): Transport {
	return async (request: DataRequest, signal: AbortSignal): Promise<DataReply> =>
		decodeReply(await send(sent(request), { signal })) as DataReply;
}

/**
 * Listen to feeds through a `module server` function that answers them with
 * `DataServer.listen`. Each connection is one streamed server call, under the
 * app's origin checks and middleware.
 */
export function serverListener(
	send: (
		request: string,
		options?: { signal?: AbortSignal },
	) => Promise<AsyncIterable<string>> | AsyncIterable<string>,
): Listener {
	return async function* (request, signal) {
		const arrived = pushedFrames.get(signal);
		for await (const text of await send(sent(request), { signal })) {
			const frame = decodeReply(text) as FeedFrame;
			pulledFrames.add(frame);
			yield arrived ? arrived(frame) : frame;
		}
	};
}

/** @internal A pull tells us when the listener read the frame, not when it was queued. */
export const pulledFrames = new WeakSet<FeedFrame>();

const pushedFrames = new WeakMap<AbortSignal, (frame: FeedFrame) => FeedFrame>();

/** @internal An account grant adds its lifetime to the listener's signal. */
export function forwardFrameArrival(from: AbortSignal, to: AbortSignal): AbortSignal {
	const arrive = pushedFrames.get(from);
	if (arrive) pushedFrames.set(to, arrive);
	return to;
}

/** @internal Order callback frames when they arrive, before earlier frames finish validating.
 * Other listeners deliver directly to the iterator. */
export function frameArrival<T>(signal: AbortSignal, capture: () => T) {
	const queued = new WeakMap<FeedFrame, T>();
	pushedFrames.set(signal, (raw) => {
		const frame = queued.has(raw) ? { ...raw } : raw;
		if (process.env.NODE_ENV !== 'production') enqueueFrame(signal, raw, frame);
		queued.set(frame, capture());
		return frame;
	});
	return (frame: FeedFrame) => {
		const arrival = queued.get(frame);
		queued.delete(frame);
		return arrival ?? capture();
	};
}

/**
 * An async iterable over frames a callback source pushes. `start` begins the
 * connection and returns how to end it; it ends when the store aborts.
 */
function pushed(
	signal: AbortSignal,
	start: (push: (frame: FeedFrame) => void, end: (error?: unknown) => void) => () => void,
): AsyncIterable<FeedFrame> {
	return {
		async *[Symbol.asyncIterator]() {
			if (signal.aborted) return;
			const queue: FeedFrame[] = [];
			let wake = () => {};
			let done = false;
			let failure: unknown;
			const end = (error?: unknown) => {
				if (done) return;
				done = true;
				failure = error;
				wake();
			};
			const abort = () => end();
			signal.addEventListener('abort', abort, { once: true });
			let stop: (() => void) | undefined;
			try {
				const arrived = pushedFrames.get(signal);
				stop = start((frame) => (queue.push(arrived ? arrived(frame) : frame), wake()), end);
				while (true) {
					if (queue.length > 0) yield queue.shift()!;
					else if (done) {
						if (failure !== undefined) throw failure;
						return;
					} else await new Promise<void>((resolve) => (wake = resolve));
				}
			} finally {
				signal.removeEventListener('abort', abort);
				stop?.();
			}
		},
	};
}

/**
 * Listen to feeds over a WebSocket: one socket per feed connection, which
 * first sends the request, then reads one frame per message. By default it
 * speaks the protocol of `DataServer.accept`. For an existing socket service,
 * `encode` writes the message that subscribes, and `decode` reads a message
 * as a frame, or as null to skip it. With no requested cursor, decode the
 * service's subscription acknowledgment as `{ cursor }` or `{}`.
 */
export function webSocketListener(
	url: string | URL,
	options: {
		protocols?: string | string[];
		encode?: (request: FeedRequest) => string;
		decode?: (data: unknown) => FeedFrame | null;
		/** For a host with no global `WebSocket`. */
		WebSocket?: typeof WebSocket;
	} = {},
): Listener {
	// `accept`'s own protocol asks for JSON frames; a custom `encode` speaks for itself.
	const encode = options.encode ?? sent;
	const decode = options.decode ?? ((data) => decodeReply(String(data)) as FeedFrame);
	return (request, signal) =>
		pushed(signal, (push, end) => {
			const socket = new (options.WebSocket ?? WebSocket)(url, options.protocols);
			socket.addEventListener('open', () => {
				socket.send(encode(request));
				// A custom service may resume silently. Socket open alone cannot confirm a new subscription.
				if (options.decode && request.cursor !== null) push({});
			});
			socket.addEventListener('message', (message) => {
				try {
					const frame = decode(message.data);
					if (frame) push(frame);
				} catch (error) {
					end(error);
				}
			});
			socket.addEventListener('error', () => end(new Error('octane/data: the feed socket failed')));
			// A browser calls any completed close handshake clean, a refusal (1008) or a failure (1011)
			// included, so only a normal close ends the connection without an error.
			socket.addEventListener('close', (event) =>
				end(
					event.code === 1000
						? undefined
						: new Error(`octane/data: the feed socket closed (${event.code})`),
				),
			);
			return () => socket.close(1000);
		});
}

/**
 * Listen to feeds through a message broker the page already uses, such as
 * one over its own socket. `subscribe` delivers each message on `topic` and
 * must be listening when it returns how to stop. For asynchronous setup,
 * use a `Listener` that waits for the broker's acknowledgment before opening.
 * A message is the event unless `decode` reads it as a frame, or as null to
 * skip it. A broker without retained history has no cursor, so when a dropped
 * subscription comes back, the store reloads what the feed covers.
 */
export function pubSubListener(
	subscribe: (topic: string, deliver: (message: unknown) => void) => () => void,
	options: {
		/** The topic for a feed connection; the feed's name by default. */
		topic?: (request: FeedRequest) => string;
		decode?: (message: unknown, request: FeedRequest) => FeedFrame | null;
	} = {},
): Listener {
	const topic = options.topic ?? ((request) => request.name);
	const decode = options.decode ?? ((message) => ({ event: message }));
	return (request, signal) =>
		pushed(signal, (push, end) => {
			const stop = subscribe(topic(request), (message) => {
				try {
					const frame = decode(message, request);
					if (frame) push(frame);
				} catch (error) {
					end(error);
				}
			});
			push({});
			return stop;
		});
}
