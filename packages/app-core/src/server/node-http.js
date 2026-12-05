// @ts-check
/**
 * Node HTTP glue — shared by the dev middleware (src/index.js), the generated
 * production server entry (its `nodeHandler` export for serverless wrappers),
 * and the built-in production server (`createNodeServer`, the no-adapter
 * default boot). Exported as '@octanejs/app-core/node'.
 *
 * This module may import node builtins (unlike server/production.js, which is
 * platform-agnostic) — it IS the Node platform layer.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { Duplex, pipeline, Readable } from 'node:stream';
import { constants as zlibConstants, createGzip } from 'node:zlib';

const MIN_COMPRESSION_BYTES = 1024;

/**
 * Read one request header in the comma-joined form HTTP negotiation expects.
 * @param {import('node:http').IncomingMessage} request
 * @param {string} name
 * @returns {string | null}
 */
function getRequestHeader(request, name) {
	const value = request.headers[name];
	if (value === undefined) return null;
	return Array.isArray(value) ? value.join(',') : value;
}

/**
 * Return the client's quality for one content coding. An explicit coding wins
 * over `*`, including an explicit `q=0` exclusion.
 * @param {string | null} header
 * @param {string} coding
 */
function encodingQuality(header, coding) {
	if (header === null || header.trim() === '') return 0;
	/** @type {number | null} */
	let exact = null;
	/** @type {number | null} */
	let wildcard = null;
	for (const entry of header.split(',')) {
		const [rawToken, ...parameters] = entry.split(';');
		const token = rawToken.trim().toLowerCase();
		if (token !== coding && token !== '*') continue;

		let quality = 1;
		for (const parameter of parameters) {
			const match = /^\s*q\s*=\s*([^\s]+)\s*$/i.exec(parameter);
			if (!match) continue;
			// RFC 9110 qvalues are 0..1 with at most three fractional digits.
			quality = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(match[1]) ? Number(match[1]) : 0;
		}

		if (token === coding && exact === null) exact = quality;
		if (token === '*' && wildcard === null) wildcard = quality;
	}
	return exact ?? wildcard ?? 0;
}

/** @param {string | null} contentType */
function isCompressibleContentType(contentType) {
	if (!contentType) return false;
	const type = contentType.split(';', 1)[0].trim().toLowerCase();
	if (type === 'text/event-stream') return false;
	if (type.startsWith('text/')) return true;
	if (type === 'image/svg+xml') return true;
	if (type === 'application/wasm') return true;
	if (type === 'font/ttf' || type === 'font/otf') return true;
	if (type.endsWith('+json') || type.endsWith('+xml')) return true;
	return (
		type === 'application/json' ||
		type === 'application/javascript' ||
		type === 'application/x-javascript' ||
		type === 'application/xml' ||
		type === 'application/xhtml+xml' ||
		type === 'application/rss+xml' ||
		type === 'application/atom+xml'
	);
}

/** @param {Headers} headers */
function appendAcceptEncodingVary(headers) {
	const vary = headers.get('Vary');
	if (!vary) {
		headers.set('Vary', 'Accept-Encoding');
		return;
	}
	if (vary.trim() === '*') return;
	if (vary.split(',').some((value) => value.trim().toLowerCase() === 'accept-encoding')) {
		return;
	}
	headers.set('Vary', `${vary}, Accept-Encoding`);
}

/**
 * Decide whether this representation is eligible for negotiated gzip. Eligible
 * identity responses still gain `Vary: Accept-Encoding`, so shared caches do
 * not reuse them for gzip-capable clients.
 *
 * @param {import('node:http').IncomingMessage} request
 * @param {number} status
 * @param {Headers} headers
 * @param {boolean} hasBody
 */
function shouldGzip(request, status, headers, hasBody) {
	const method = (request.method || 'GET').toUpperCase();
	if (!hasBody || method === 'HEAD') return false;
	if (status < 200 || status === 204 || status === 205 || status === 206 || status === 304) {
		return false;
	}
	if (getRequestHeader(request, 'range') !== null || headers.has('Content-Range')) return false;
	if (headers.has('Content-Encoding')) return false;
	if (/(?:^|,)\s*no-transform\s*(?:,|$)/i.test(headers.get('Cache-Control') || '')) {
		return false;
	}
	if (!isCompressibleContentType(headers.get('Content-Type'))) return false;

	const rawLength = headers.get('Content-Length');
	if (rawLength !== null) {
		const length = Number(rawLength);
		if (Number.isFinite(length) && length < MIN_COMPRESSION_BYTES) return false;
	}

	appendAcceptEncodingVary(headers);
	return encodingQuality(getRequestHeader(request, 'accept-encoding'), 'gzip') > 0;
}

// A host name, IPv4, or bracketed IPv6 authority with an optional port. No URL
// delimiter can pass, so a forwarded host never reaches the path or userinfo.
const FORWARDED_HOST = /^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;

/**
 * @param {import('node:http').IncomingMessage} request
 * @param {string} name
 */
function firstForwardedValue(request, name) {
	const value = getRequestHeader(request, name);
	if (value === null) return '';
	const comma = value.indexOf(',');
	return (comma === -1 ? value : value.slice(0, comma)).trim();
}

/**
 * The scheme and authority a request target resolves against. Forwarded
 * headers are client-controlled unless a trusted proxy overwrites them, so they
 * apply only on opt-in, and a malformed one keeps the direct connection's value.
 * @param {import('node:http').IncomingMessage} request
 * @param {boolean} trustProxy
 */
function requestBase(request, trustProxy) {
	const host = request.headers.host || 'localhost';
	if (!trustProxy) return `http://${host}`;
	const proto = firstForwardedValue(request, 'x-forwarded-proto').toLowerCase();
	const scheme = proto === 'https' || proto === 'http' ? proto : 'http';
	const forwardedHost = firstForwardedValue(request, 'x-forwarded-host');
	const forwardedBase = `${scheme}://${forwardedHost}`;
	return FORWARDED_HOST.test(forwardedHost) && URL.canParse(forwardedBase)
		? forwardedBase
		: `${scheme}://${host}`;
}

/**
 * Convert a Node.js IncomingMessage to a Web Request. Passing its response
 * keeps request.signal active through streaming and cancels it on disconnect.
 * Without a response, cancellation only covers interrupted request uploads.
 * With `trustProxy`, the URL's scheme and host come from the first
 * `X-Forwarded-Proto` and `X-Forwarded-Host` entries when they are valid.
 * @param {import('node:http').IncomingMessage} nodeRequest
 * @param {import('node:http').ServerResponse} [nodeResponse]
 * @param {{ trustProxy?: boolean }} [options]
 * @returns {Request}
 */
export function nodeRequestToWebRequest(nodeRequest, nodeResponse, options) {
	const url = nodeRequestUrl(nodeRequest, options);

	const headers = new Headers();
	for (const [key, value] of Object.entries(nodeRequest.headers)) {
		if (value == null) continue;
		if (Array.isArray(value)) {
			for (const v of value) headers.append(key, v);
		} else {
			headers.set(key, value);
		}
	}

	const method = (nodeRequest.method || 'GET').toUpperCase();
	/** @type {RequestInit & { duplex?: 'half' }} */
	const init = { method, headers };
	const abortController = new AbortController();
	const disconnected =
		nodeRequest.aborted ||
		(nodeRequest.destroyed && !nodeRequest.complete) ||
		(nodeResponse?.destroyed && !nodeResponse.writableFinished);
	if (disconnected) {
		abortController.abort(new Error('The client disconnected before the request completed.'));
	}
	init.signal = abortController.signal;
	if (method !== 'GET' && method !== 'HEAD') {
		// A destroyed upload is already disturbed and cannot become a Request body.
		// Keep its read failure observable when dev middleware converts it late.
		if (disconnected) {
			init.body = new ReadableStream({
				start(controller) {
					controller.error(abortController.signal.reason);
				},
			});
		} else {
			// node:stream/web's ReadableStream and the DOM lib's are structurally the
			// same at runtime; the lib types disagree on BYOB details.
			init.body = /** @type {ReadableStream} */ (
				/** @type {unknown} */ (Readable.toWeb(nodeRequest))
			);
		}
		init.duplex = 'half';
	}
	const request = new Request(url, init);
	const cleanup = () => {
		nodeRequest.off('aborted', abortRequest);
		nodeRequest.off('close', onRequestClose);
		nodeResponse?.off('close', onResponseClose);
		nodeResponse?.off('finish', cleanup);
	};
	const abortRequest = () => {
		cleanup();
		abortController.abort(new Error('The client disconnected before the request completed.'));
	};
	const onRequestClose = () => {
		if (!nodeRequest.complete) abortRequest();
		else if (nodeResponse === undefined) cleanup();
	};
	const onResponseClose = () => {
		if (nodeResponse?.writableFinished) cleanup();
		else abortRequest();
	};
	// IncomingMessage closes when its body is consumed. The response owns the
	// remaining lifetime, including async handler work and streaming output.
	if (!disconnected && !nodeResponse?.writableFinished) {
		nodeRequest.once('aborted', abortRequest);
		nodeRequest.once('close', onRequestClose);
		nodeResponse?.once('close', onResponseClose);
		nodeResponse?.once('finish', cleanup);
	}
	return request;
}

/**
 * The URL a Node request targets, as `nodeRequestToWebRequest` builds it: the
 * request target on the origin from `requestBase`.
 * @param {import('node:http').IncomingMessage} nodeRequest
 * @param {{ trustProxy?: boolean }} [options]
 * @returns {URL}
 */
export function nodeRequestUrl(nodeRequest, options) {
	const { origin } = new URL(requestBase(nodeRequest, options?.trustProxy === true));
	return resolveRequestTarget(nodeRequest.url || '/', origin);
}

const ABSOLUTE_FORM_TARGET = /^https?:\/\//i;

/**
 * Origin-form targets are joined to the origin, never resolved against it:
 * URL resolution reads a leading `//` or `/\` as another host. An http(s)
 * absolute-form target keeps its own origin (RFC 9112 section 3.2.2). Any
 * other target, such as `*` or another scheme, becomes a path under the root.
 * @param {string} target
 * @param {string} origin
 */
function resolveRequestTarget(target, origin) {
	if (ABSOLUTE_FORM_TARGET.test(target)) return new URL(target);
	return new URL(target.startsWith('/') ? origin + target : `${origin}/${target}`);
}

/**
 * Pipe a Web Response to a Node.js ServerResponse. Streams chunk-by-chunk so a
 * streaming SSR body flushes as it renders (no buffering). A HEAD response ends
 * with its headers and cancels the body.
 *
 * If the body fails, the returned promise rejects. Once headers were sent, the
 * response has already been destroyed so the client observes an interrupted
 * transfer; the caller must only report the error. Before that, the response's
 * headers have been removed and the caller may send its own error response.
 *
 * @param {import('node:http').ServerResponse} nodeResponse
 * @param {Response} webResponse
 */
export async function sendWebResponse(nodeResponse, webResponse) {
	return sendWebResponseForRequest(nodeResponse, webResponse);
}

/**
 * The built-in server supplies the request so this transport layer can
 * negotiate compression. Serverless adapters keep calling `sendWebResponse`
 * without transport compression because their host owns content encoding.
 *
 * @param {import('node:http').ServerResponse} nodeResponse
 * @param {Response} webResponse
 * @param {import('node:http').IncomingMessage} [nodeRequest]
 */
async function sendWebResponseForRequest(nodeResponse, webResponse, nodeRequest) {
	const headers = new Headers(webResponse.headers);
	/** @type {ReadableStream<Uint8Array> | null} */
	let body = webResponse.body;
	if (nodeRequest && body && shouldGzip(nodeRequest, webResponse.status, headers, true)) {
		headers.set('Content-Encoding', 'gzip');
		headers.delete('Content-Length');
		const etag = headers.get('ETag');
		// A strong validator for the identity bytes cannot identify their gzip form.
		if (etag !== null && !etag.startsWith('W/')) headers.delete('ETag');
		// Sync-flush each input chunk so an SSR shell stays progressively
		// observable instead of waiting for the final segment to close gzip.
		const gzip = Duplex.toWeb(createGzip({ flush: zlibConstants.Z_SYNC_FLUSH }));
		body = body.pipeThrough(
			/** @type {ReadableWritablePair<Uint8Array, Uint8Array>} */ (/** @type {unknown} */ (gzip)),
		);
	}

	nodeResponse.statusCode = webResponse.status;
	if (webResponse.statusText) nodeResponse.statusMessage = webResponse.statusText;
	// `Headers` yields each Set-Cookie as its own entry, and `setHeader`
	// replaces rather than appends, so cookies go over as one array: Node writes
	// one header line per element. Commas cannot join them because `Expires`
	// contains one.
	headers.forEach((value, key) => {
		if (key !== 'set-cookie') nodeResponse.setHeader(key, value);
	});
	const cookies = headers.getSetCookie();
	if (cookies.length) nodeResponse.setHeader('set-cookie', cookies);
	if (body) {
		// HEAD transfers metadata without content, and Node discards body writes.
		// End now and release the producer instead of draining a body that may
		// stay open indefinitely.
		if (nodeResponse.req?.method === 'HEAD') {
			if (!nodeResponse.destroyed) nodeResponse.end();
			await body.cancel().catch(() => {});
			return;
		}
		const reader = body.getReader();
		let disconnected = nodeResponse.destroyed;
		let disconnectReason = new Error('The client disconnected while streaming the response.');
		/** @type {Promise<void> | null} */
		let cancelPromise = null;
		const cancelReader = (/** @type {unknown} */ reason) => {
			disconnectReason = reason instanceof Error ? reason : disconnectReason;
			return (cancelPromise ??= reader.cancel(reason).catch(() => {}));
		};
		const onClose = () => {
			if (nodeResponse.writableEnded) return;
			disconnected = true;
			void cancelReader(disconnectReason);
		};
		const onError = (/** @type {Error} */ error) => {
			disconnected = true;
			void cancelReader(error);
		};
		nodeResponse.once('close', onClose);
		nodeResponse.once('error', onError);
		try {
			if (disconnected) await cancelReader(disconnectReason);
			while (!disconnected) {
				const { done, value } = await reader.read();
				if (done) break;
				const accepted = nodeResponse.write(value);
				if (!accepted && !disconnected) await waitForDrain(nodeResponse);
			}
		} catch (error) {
			if (!disconnected) {
				if (nodeResponse.headersSent) {
					// The status is committed, so an interrupted transfer is the only
					// failure signal left; completing it would pass the partial body off
					// as whole. Destroy without the error, which Node would otherwise
					// report as a clientError: the caller reports it.
					nodeResponse.destroy();
				} else {
					// Nothing is on the wire yet. Drop this representation's metadata so
					// the caller's error response does not inherit its framing or encoding.
					for (const name of headers.keys()) nodeResponse.removeHeader(name);
				}
				void cancelReader(error);
				throw error;
			}
		} finally {
			nodeResponse.off('close', onClose);
			nodeResponse.off('error', onError);
			if (disconnected) await cancelReader(disconnectReason);
			reader.releaseLock();
		}
	}
	if (!nodeResponse.destroyed) nodeResponse.end();
}

/**
 * Pause source reads until Node's writable buffer drains. A disconnect/error
 * rejects the wait; sendWebResponse's socket listeners cancel the web reader.
 * @param {import('node:http').ServerResponse} response
 */
function waitForDrain(response) {
	if (response.destroyed) {
		return Promise.reject(new Error('The client disconnected while waiting for drain.'));
	}
	return new Promise((resolve, reject) => {
		const cleanup = () => {
			response.off('drain', onDrain);
			response.off('close', onClose);
			response.off('error', onError);
		};
		const onDrain = () => {
			cleanup();
			resolve(undefined);
		};
		const onClose = () => {
			cleanup();
			reject(new Error('The client disconnected while waiting for drain.'));
		};
		const onError = (/** @type {Error} */ error) => {
			cleanup();
			reject(error);
		};
		response.once('drain', onDrain);
		response.once('close', onClose);
		response.once('error', onError);
	});
}

// Static-file MIME map (the common web set; anything else falls back to
// octet-stream, which is correct for downloads).
/** @type {Record<string, string>} */
const MIME_TYPES = {
	'.html': 'text/html; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.gif': 'image/gif',
	'.svg': 'image/svg+xml',
	'.ico': 'image/x-icon',
	'.woff': 'font/woff',
	'.woff2': 'font/woff2',
	'.ttf': 'font/ttf',
	'.otf': 'font/otf',
	'.webp': 'image/webp',
	'.avif': 'image/avif',
	'.mp4': 'video/mp4',
	'.webm': 'video/webm',
	'.txt': 'text/plain; charset=utf-8',
	'.xml': 'application/xml',
	'.wasm': 'application/wasm',
	'.map': 'application/json',
};

const BYTE_RANGE = /^bytes=(\d*)-(\d*)$/i;

/**
 * The one `bytes=` range of a non-empty file a request selects (RFC 9110
 * section 14.1.2). `null` means the header is ignored and the whole file is
 * served: several ranges, another unit, or a malformed or invalid range.
 * `false` means the range is unsatisfiable.
 *
 * @param {string | undefined} header
 * @param {number} size
 * @returns {{ start: number, end: number } | false | null}
 */
function byteRange(header, size) {
	const match = BYTE_RANGE.exec(header?.trim() ?? '');
	if (!match) return null;
	const [, first, last] = match;
	if (first === '') {
		if (last === '') return null;
		const suffix = Number(last);
		return suffix === 0 ? false : { start: Math.max(0, size - suffix), end: size - 1 };
	}
	const start = Number(first);
	if (last !== '' && Number(last) < start) return null;
	if (start >= size) return false;
	return { start, end: last === '' ? size - 1 : Math.min(Number(last), size - 1) };
}

/**
 * Serve a static file from `staticDir` if the request path maps to one.
 * Hash-named build assets (Vite's /assets/ and Rsbuild's /static/) get
 * immutable caching; other files (favicon, robots.txt, …) revalidate.
 * A GET for one byte range gets 206, or 416 past the end of the file.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} staticDir
 * @returns {boolean} true when the request was handled as a static file
 */
export function serveStaticFile(req, res, staticDir) {
	return serveStaticFileFromRoot(req, res, staticDir);
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} staticDir
 * @param {string} [configuredRoot] Canonical root pinned by createNodeServer
 */
function serveStaticFileFromRoot(req, res, staticDir, configuredRoot) {
	const method = (req.method || 'GET').toUpperCase();
	if (method !== 'GET' && method !== 'HEAD') return false;

	let pathname;
	try {
		pathname = decodeURIComponent(
			resolveRequestTarget(req.url || '/', 'http://localhost').pathname,
		);
	} catch {
		// No file has a name with a malformed escape: the handler answers it.
		return false;
	}
	// Resolve inside staticDir only — a `..` escape must not leave the client dir.
	const filePath = path.normalize(path.join(staticDir, pathname));
	if (!filePath.startsWith(path.normalize(staticDir + path.sep))) return false;

	/** @type {string} */
	let resolvedFile;
	/** @type {fs.Stats} */
	let stat;
	let fd = -1;
	try {
		const realRoot = configuredRoot ?? fs.realpathSync.native(staticDir);
		resolvedFile = fs.realpathSync.native(filePath);
		const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
		if (!resolvedFile.startsWith(rootPrefix)) return false;

		// Open the verified target before responding. Passing this descriptor to
		// the stream prevents a later path swap from changing what is served.
		// The built static tree must not be writable by an untrusted actor during
		// serving: Node has no portable directory-relative open for ancestor swaps.
		fd = fs.openSync(
			resolvedFile,
			fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0),
		);
		stat = fs.fstatSync(fd);
		if (!stat.isFile()) {
			fs.closeSync(fd);
			return false;
		}
	} catch {
		if (fd !== -1) fs.closeSync(fd);
		return false;
	}

	try {
		const ext = path.extname(filePath).toLowerCase();
		// Range applies to GET only (RFC 9110 section 14.2). Static files send no
		// validator, so no If-Range can match and that request gets the whole file.
		// An empty file has no byte a 206 could carry.
		const range =
			method === 'GET' && stat.size > 0 && req.headers['if-range'] === undefined
				? byteRange(req.headers.range, stat.size)
				: null;
		if (range === false) {
			res.statusCode = 416;
			res.setHeader('Content-Range', `bytes */${stat.size}`);
			res.end();
			return true;
		}
		const headers = new Headers({
			'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
			'Content-Length': String(range ? range.end - range.start + 1 : stat.size),
			'Cache-Control':
				pathname.startsWith('/assets/') || pathname.startsWith('/static/')
					? 'public, max-age=31536000, immutable'
					: 'public, max-age=0, must-revalidate',
		});
		const status = range ? 206 : 200;
		// Ranges address the identity bytes: shouldGzip declines any request with a
		// Range header, and a gzip body does not advertise ranges.
		const gzip = shouldGzip(req, status, headers, method !== 'HEAD');
		if (gzip) {
			headers.set('Content-Encoding', 'gzip');
			headers.delete('Content-Length');
		}

		res.statusCode = status;
		if (range) res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${stat.size}`);
		if (!gzip) res.setHeader('Accept-Ranges', 'bytes');
		res.setHeader('Content-Type', /** @type {string} */ (headers.get('Content-Type')));
		const contentLength = headers.get('Content-Length');
		if (contentLength !== null) res.setHeader('Content-Length', contentLength);
		res.setHeader('Cache-Control', /** @type {string} */ (headers.get('Cache-Control')));
		const contentEncoding = headers.get('Content-Encoding');
		if (contentEncoding !== null) res.setHeader('Content-Encoding', contentEncoding);
		const vary = headers.get('Vary');
		if (vary !== null) res.setHeader('Vary', vary);
		if (method === 'HEAD') {
			res.end();
		} else {
			const source = fs.createReadStream(resolvedFile, {
				fd,
				autoClose: true,
				start: range?.start,
				end: range?.end,
			});
			fd = -1; // The stream now owns and closes the descriptor.
			if (gzip) {
				pipeline(source, createGzip(), res, (error) => {
					if (error && !res.destroyed) res.destroy(error);
				});
			} else {
				pipeline(source, res, (error) => {
					if (error && !res.destroyed) res.destroy(error);
				});
			}
		}
		return true;
	} finally {
		if (fd !== -1) fs.closeSync(fd);
	}
}

/**
 * Minimal production HTTP server: static files from `staticDir` first (built
 * client assets), then the fetch-style SSR handler. This is the DEFAULT boot
 * when octane.config.ts has no adapter — an adapter's `serve()` replaces it.
 *
 * @param {(request: Request) => Response | Promise<Response>} handler
 * @param {{ staticDir?: string, trustProxy?: boolean }} [options]
 * @returns {{ listen: (port?: number) => import('node:http').Server, close: () => void }}
 */
export function createNodeServer(handler, options = {}) {
	const staticDir = options.staticDir;
	const requestOptions = { trustProxy: options.trustProxy === true };
	/** @type {string | null} */
	let configuredRoot = null;
	try {
		if (staticDir) configuredRoot = fs.realpathSync.native(staticDir);
	} catch {
		// A missing root must remain unavailable for this server's lifetime.
		// Otherwise it could appear later as a symlink to a private directory.
	}

	const server = http.createServer((req, res) => {
		(async () => {
			if (
				staticDir &&
				configuredRoot &&
				serveStaticFileFromRoot(req, res, staticDir, configuredRoot)
			) {
				return;
			}
			const response = await handler(nodeRequestToWebRequest(req, res, requestOptions));
			await sendWebResponseForRequest(res, response, req);
		})().catch((error) => {
			console.error('[octane] Request error:', error);
			// Once headers are sent the sender has aborted the transfer. Appending
			// here would complete it with bytes the application never produced.
			if (res.headersSent) return;
			res.statusCode = 500;
			res.setHeader('Content-Type', 'text/plain; charset=utf-8');
			res.end('Internal Server Error');
		});
	});

	return {
		listen(port = 3000) {
			return server.listen(port);
		},
		close() {
			server.close();
		},
	};
}
