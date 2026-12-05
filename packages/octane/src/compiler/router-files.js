// File routes for octane/router: the route tree generated from a routes
// directory. Bundler-agnostic; the Vite and Rspack plugins write it before a
// build and again when a route file is added or removed.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import nodePath from 'node:path';

/** Where a project's route files live, and the module generated from them. */
export const ROUTE_FILES_DEFAULTS = Object.freeze({
	dir: 'src/routes',
	out: 'src/routeTree.gen.ts',
});

const EXTENSION = /\.(?:tsrx|tsx|ts|mts|jsx|js|mjs)$/;
/** A dash-prefixed file or directory, a declaration file, or a test is not a route. */
const IGNORED = /(?:^|\/)-|\.d\.[mc]?ts$|\.(?:test|spec)\.[^/]+$/;
/** The file kinds a route has besides its component: `name.<kind>.<ext>`. */
const KINDS = ['route', 'pending', 'catch', 'notFound'];
const LAZY_KINDS = ['component', 'pending', 'catch', 'notFound'];
const quote = (text) => `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;

/**
 * The route tree module for the route files `files`, given relative to the
 * routes directory with `/` separators. `from` is that directory relative to
 * the generated module, such as `./routes`.
 *
 * Names follow TanStack Router's flat files: a `.` or a directory nests a
 * segment, `index` is its parent's index, `$id` a param, `{-$id}` an optional
 * one, `$` the splat, `_name` a pathless layout, and `__root` the root.
 * `name.route.ts` holds the route's options, as `export const Route =
 * route('/path', { … })`; `name.pending`, `name.catch` and `name.notFound`
 * hold its other components. Every component is imported on demand.
 */
export function routeTreeSource(files, from) {
	/** @type {Map<string, { segments: string[], files: Record<string, string>, children: any[] }>} */
	const nodes = new Map();
	for (const file of [...files].sort()) {
		if (IGNORED.test(file) || !EXTENSION.test(file)) continue;
		const slash = file.lastIndexOf('/');
		const parts = file
			.slice(slash + 1)
			.replace(EXTENSION, '')
			.split('.');
		const kind = parts.length > 1 && KINDS.includes(parts.at(-1)) ? parts.pop() : 'component';
		const segments = [...(slash < 0 ? [] : file.slice(0, slash).split('/')), ...parts];
		const id = segments.join('/');
		if (segments.includes('__root') && id !== '__root')
			throw new Error(`octane/router: ${file}: __root is the routes directory's own file`);
		let node = nodes.get(id);
		if (node === undefined) nodes.set(id, (node = { segments, files: {}, children: [] }));
		if (node.files[kind] !== undefined)
			throw new Error(
				`octane/router: ${node.files[kind]} and ${file} are the same route's ${kind}`,
			);
		node.files[kind] = file;
	}

	const root = nodes.get('__root');
	nodes.delete('__root');
	const isIndex = (node) => node.segments.at(-1) === 'index';
	const top = [];
	for (const node of nodes.values()) {
		// A route nests under the nearest route file above it; segments with no
		// file of their own join its path.
		let parent;
		for (let length = node.segments.length - 1; length > 0 && parent === undefined; length--) {
			const candidate = nodes.get(node.segments.slice(0, length).join('/'));
			if (candidate !== undefined && !isIndex(candidate)) parent = candidate;
		}
		(parent?.children ?? top).push(node);
		node.parent = parent;
		const own = node.segments.slice(parent?.segments.length ?? 0, isIndex(node) ? -1 : undefined);
		if (!isIndex(node) && own.at(-1).startsWith('_')) {
			if (own.slice(0, -1).some((segment) => !segment.startsWith('_')))
				throw new Error(
					`octane/router: the pathless layout ${node.segments.join('.')} needs a route file for ${own.slice(0, -1).join('.')}`,
				);
			// The grouping segments stay in its path, which is its id: `_a._shell`
			// and `_shell` are two layouts.
			node.path = own.join('/');
		} else node.path = own.filter((segment) => !segment.startsWith('_')).join('/') || '/';
		// Only a last `index` is an index route; one before it is a URL segment.
		const named = node.segments.slice(0, isIndex(node) ? -1 : undefined);
		const declared = named.join('/');
		node.fullPath = isIndex(node) ? (declared === '' ? '/' : `/${declared}/`) : `/${declared}`;
		const url = named.filter((segment) => !segment.startsWith('_'));
		node.url = node.path.startsWith('_') ? null : '/' + url.join('/');
	}

	// Two routes match one URL only as a layout and a route inside it, such as
	// its index: the deeper one renders there. Unrelated routes would collide.
	const claims = new Map();
	const within = (node, layout) =>
		node !== undefined && (node === layout || within(node.parent, layout));
	for (const node of nodes.values()) {
		if (node.url === null) continue;
		const other = claims.get(node.url)?.find((n) => !within(node, n) && !within(n, node));
		if (other !== undefined)
			throw new Error(
				`octane/router: ${Object.values(other.files)[0]} and ${Object.values(node.files)[0]} both match ${node.url}`,
			);
		claims.set(node.url, [...(claims.get(node.url) ?? []), node]);
	}

	const specifier = (file) =>
		quote(`${from}/${file.endsWith('.tsrx') ? file : file.replace(EXTENSION, '')}`);
	const imports = [];
	const emit = (node, path, fullPath, indent) => {
		let target = `route(${quote(fullPath)})`;
		if (node.files.route !== undefined) {
			target = `Route${imports.length}`;
			imports.push(`import { Route as ${target} } from ${specifier(node.files.route)};`);
		}
		const fields = ['lazy', `path: ${quote(path)}`, `fullPath: ${quote(fullPath)}`];
		for (const kind of LAZY_KINDS)
			if (node.files[kind] !== undefined)
				fields.push(`${kind}: () => import(${specifier(node.files[kind])})`);
		if (node.children.length > 0)
			fields.push(`children: [\n${list(node.children, `${indent}\t\t`)}\n${indent}\t]`);
		return `${indent}fileRoute(${target}, {\n${fields.map((field) => `${indent}\t${field},`).join('\n')}\n${indent}})`;
	};
	const list = (children, indent) =>
		children.map((node) => emit(node, node.path, node.fullPath, indent) + ',').join('\n');
	const tree =
		root === undefined ? list(top, '\t') : emit({ ...root, children: top }, '/', '/', '\t') + ',';

	const urls = new Set(root === undefined ? [] : ['/']);
	for (const node of nodes.values()) if (node.url !== null) urls.add(node.url);
	const paths = [...urls].sort().map(quote);
	return `// Generated by octane from the route files. Do not edit: it is rewritten when one is added or removed.
import { lazy } from 'octane';
import { fileRoute, route } from 'octane/router';
${imports.join('\n')}${imports.length > 0 ? '\n' : ''}
export const routeTree = [
${tree}
];

declare module 'octane/router' {
	interface Register {
		paths: ${paths.length > 0 ? paths.join(' | ') : 'never'};
	}
}
`;
}

function listFiles(directory, prefix, out) {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const relative = prefix + entry.name;
		if (entry.isDirectory()) listFiles(nodePath.join(directory, entry.name), relative + '/', out);
		else if (entry.isFile()) out.push(relative);
	}
	return out;
}

/**
 * Generates `out` from the route files under `dir`, both resolved from `root`,
 * and writes it only when it changed, so an unchanged tree starts no rebuild.
 */
export function writeRouteTree(root, options = {}) {
	const dir = nodePath.resolve(root, options.dir ?? ROUTE_FILES_DEFAULTS.dir);
	const file = nodePath.resolve(root, options.out ?? ROUTE_FILES_DEFAULTS.out);
	let from = nodePath.relative(nodePath.dirname(file), dir).replaceAll('\\', '/');
	if (!from.startsWith('.')) from = './' + from;
	const code = routeTreeSource(existsSync(dir) ? listFiles(dir, '', []) : [], from);
	const previous = existsSync(file) ? readFileSync(file, 'utf8') : null;
	const changed = previous !== code;
	if (changed) {
		mkdirSync(nodePath.dirname(file), { recursive: true });
		writeFileSync(file, code);
	}
	return { dir, file, changed };
}
