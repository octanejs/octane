/**
 * octane/router/server: the server half of octane/router (RFC #3001 sections
 * 4 and 6).
 *
 * A request gets its own router over a memory history:
 *
 * ```ts
 * const router = createRouter({ routes, history: createMemoryHistory(url), isServer: true });
 * const posted = await handleRouterRequest(router, request);
 * if (posted) return posted; // 303 after an action, or a single-flight JSON body
 * const { status, redirect, head } = await router.load();
 * if (redirect) return Response.redirect(new URL(redirect.to, request.url), redirect.status);
 * const { html } = renderToString(App, { router });
 * // put head into <head>, then html, then routerScript(router)
 * ```
 */
import {
	ROUTE_KEYS_HEADER,
	ROUTE_MEDIA_TYPE,
	SINGLE_FLIGHT_LIMIT,
	isRedirect,
	type HeadDescriptor,
	type Router,
	type SingleFlightResponse,
} from './index.js';

// `<`, `>` and `&` could close the script or open a comment; U+2028/U+2029
// end a line in older JavaScript parsers.
const UNSAFE = new RegExp(`[<>&${String.fromCharCode(0x2028, 0x2029)}]`, 'g');
const escapeJson = (json: string) =>
	json.replace(UNSAFE, (c) => '\\u' + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0'));
const escapeAttr = (value: string) =>
	value.replace(/[&"<>]/g, (c) => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[c]!);

/**
 * The `<script data-octane-router>` a browser router created with
 * `hydrate: true` seeds its match scopes from, so hydration starts no loader.
 * Render it after the app's HTML.
 */
export function routerScript(router: Router, options: { nonce?: string } = {}): string {
	const nonce = options.nonce ? ` nonce="${escapeAttr(options.nonce)}"` : '';
	return `<script type="application/json" data-octane-router${nonce}>${escapeJson(
		JSON.stringify(router.dehydrate()),
	)}</script>`;
}

/** The head `load()` resolved, as HTML for the document's `<head>`. */
export function renderHead(head: HeadDescriptor): string {
	const attrs = (tag: Readonly<Record<string, string>>) =>
		Object.keys(tag)
			.map((k) => ` ${k}="${escapeAttr(tag[k])}"`)
			.join('');
	return (
		(head.title !== undefined ? `<title>${escapeAttr(head.title)}</title>` : '') +
		(head.meta ?? []).map((m) => `<meta${attrs(m)}>`).join('') +
		(head.links ?? []).map((l) => `<link${attrs(l)}>`).join('')
	);
}

/**
 * Handles a POST to a route URL. Returns `null` for anything else, and for an
 * action that returned `fail()` without JS: render the page then, and
 * `load()` reports the failure's status while `useActionData()` reads its data.
 *
 * - A native form post (no JS) runs the action and answers `303 See Other`
 *   to the same URL, or to the action's `redirect()` (PRG).
 * - A submission with `Accept: application/x-octane-route` (a router created
 *   with `singleFlight`) gets one JSON response: the action's data plus fresh
 *   values for the on-screen loaders it listed, up to eight. The keys are
 *   matched against this request's own matches; the client's list only
 *   narrows them and never grants access (RFC R0).
 */
export async function handleRouterRequest(
	router: Router,
	request: Request,
	options: { buildId?: string } = {},
): Promise<Response | null> {
	if (request.method !== 'POST') return null;
	const json = (request.headers.get('Accept') ?? '').includes(ROUTE_MEDIA_TYPE);
	const formData = await request.formData();
	const respond = (body: SingleFlightResponse) =>
		new Response(JSON.stringify(body), {
			status: 200,
			headers: { 'Content-Type': ROUTE_MEDIA_TYPE, 'Cache-Control': 'no-store' },
		});
	const seeOther = (to: string) =>
		new Response(null, { status: 303, headers: { Location: new URL(to, request.url).href } });
	let actionData: unknown;
	try {
		actionData = await router.submit(formData, { revalidate: false, request });
	} catch (error) {
		if (!isRedirect(error)) throw error;
		return json
			? respond({ buildId: options.buildId, redirect: error.to, status: 303, loaderData: null })
			: seeOther(error.to);
	}
	const loaded = await router.load();
	if (loaded.redirect)
		return json
			? respond({
					buildId: options.buildId,
					redirect: loaded.redirect.to,
					status: 303,
					loaderData: null,
				})
			: seeOther(loaded.redirect.to);
	if (!json) return loaded.status >= 400 ? null : seeOther(request.url);
	let requested: unknown;
	try {
		requested = JSON.parse(request.headers.get(ROUTE_KEYS_HEADER) ?? '[]');
	} catch {
		requested = [];
	}
	const wanted = new Set(Array.isArray(requested) ? requested.slice(0, SINGLE_FLIGHT_LIMIT) : []);
	const loaderData: Record<string, unknown> = {};
	for (const match of router.matchesOf(router.matchKeys$.get())) {
		if (!wanted.has(match.key)) continue;
		const snapshot = router.loader$(match)?.snapshot();
		if (snapshot?.status === 'ready') loaderData[match.key] = snapshot.value;
	}
	return respond({ buildId: options.buildId, actionData, status: loaded.status, loaderData });
}

export * from './index.js';
