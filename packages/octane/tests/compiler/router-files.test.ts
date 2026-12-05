// @vitest-environment node

/**
 * The route tree generated from octane/router file routes: names, nesting,
 * the errors a routes directory can make, and writing only on change.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { routeTreeSource, writeRouteTree } from '../../src/compiler/router-files.js';
import { createTempProject, type TempProject } from '../_temp-project.js';

const TYPED = join(import.meta.dirname, '../../typetests/router-paths');

/** The `fileRoute(…)` calls of a tree, one line each: indent, target, path, fullPath, files. */
function outline(code: string): string[] {
	const lines: string[] = [];
	const calls = code.matchAll(
		/^(\t*)fileRoute\((\w+|route\('[^']*'\)), \{\n\t*lazy,\n\t*path: '([^']*)',\n\t*fullPath: '([^']*)',\n((?:\t*\w+: \(\) => import\('[^']*'\),\n)*)/gm,
	);
	for (const [, indent, target, path, fullPath, files] of calls) {
		const imports = [...files.matchAll(/(\w+): \(\) => import\('\.\/routes\/([^']*)'\)/g)];
		lines.push(
			`${'  '.repeat((indent.length - 1) / 2)}${target} ${path} ${fullPath}` +
				imports.map(([, kind, file]) => ` ${kind}=${file}`).join(''),
		);
	}
	return lines;
}

describe('routeTreeSource', () => {
	it('nests routes by dots and directories under the nearest route file', () => {
		const code = routeTreeSource(
			[
				'__root.tsrx',
				'index.tsrx',
				'posts.tsrx',
				'posts/index.tsrx',
				'posts.$id.tsrx',
				'posts.$id.pending.tsrx',
				'posts.$id.catch.tsrx',
				'posts.$id.notFound.tsrx',
				'docs/guides/$slug.tsx',
				'files/$.tsrx',
				'{-$lang}.about.tsrx',
			],
			'./routes',
		);
		expect(outline(code)).toEqual([
			"route('/') / / component=__root.tsrx",
			"  route('/docs/guides/$slug') docs/guides/$slug /docs/guides/$slug component=docs/guides/$slug",
			"  route('/files/$') files/$ /files/$ component=files/$.tsrx",
			"  route('/') / / component=index.tsrx",
			"  route('/posts') posts /posts component=posts.tsrx",
			"    route('/posts/$id') $id /posts/$id component=posts.$id.tsrx pending=posts.$id.pending.tsrx catch=posts.$id.catch.tsrx notFound=posts.$id.notFound.tsrx",
			"    route('/posts/') / /posts/ component=posts/index.tsrx",
			"  route('/{-$lang}/about') {-$lang}/about /{-$lang}/about component={-$lang}.about.tsrx",
		]);
		expect(code).toContain(
			"paths: '/' | '/docs/guides/$slug' | '/files/$' | '/posts' | '/posts/$id' | '/{-$lang}/about';",
		);
	});

	it('gives a pathless layout its own route and no URL segment', () => {
		const code = routeTreeSource(
			['_auth.tsrx', '_auth.login.tsrx', '_app/settings.tsrx', '_admin._shell.tsrx', '_shell.tsrx'],
			'./routes',
		);
		// A `_name` with a file wraps its children; one without only groups files,
		// and stays in a pathless layout's path so that two layouts keep two ids.
		expect(outline(code)).toEqual([
			"route('/_admin/_shell') _admin/_shell /_admin/_shell component=_admin._shell.tsrx",
			"route('/_app/settings') settings /_app/settings component=_app/settings.tsrx",
			"route('/_auth') _auth /_auth component=_auth.tsrx",
			"  route('/_auth/login') login /_auth/login component=_auth.login.tsrx",
			"route('/_shell') _shell /_shell component=_shell.tsrx",
		]);
		expect(code).toContain("paths: '/login' | '/settings';");
	});

	it("adopts a route's sidecar, imported once by name", () => {
		const code = routeTreeSource(['posts.$id.route.ts', 'posts.$id.tsrx'], '../app/routes');
		expect(code).toContain("import { Route as Route0 } from '../app/routes/posts.$id.route';");
		expect(code).toContain('\tfileRoute(Route0, {');
		expect(code).toContain("component: () => import('../app/routes/posts.$id.tsrx'),");
	});

	it('leaves out dash-prefixed files and directories, tests, declarations and other files', () => {
		const code = routeTreeSource(
			[
				'-components/Button.tsrx',
				'posts/-helpers.ts',
				'posts.test.ts',
				'posts.spec.tsx',
				'types.d.ts',
				'styles.css',
				'README.md',
				'posts.tsrx',
			],
			'./routes',
		);
		expect(outline(code)).toEqual(["route('/posts') posts /posts component=posts.tsrx"]);
	});

	it('refuses two files for one route, a nested __root, and a pathless layout with no parent file', () => {
		expect(() => routeTreeSource(['posts.$id.tsrx', 'posts/$id.tsrx'], './routes')).toThrow(
			"octane/router: posts.$id.tsrx and posts/$id.tsrx are the same route's component",
		);
		expect(() => routeTreeSource(['a.route.ts', 'a.route.tsx'], './routes')).toThrow(
			"a.route.ts and a.route.tsx are the same route's route",
		);
		expect(() => routeTreeSource(['admin/__root.tsrx'], './routes')).toThrow(
			"admin/__root.tsrx: __root is the routes directory's own file",
		);
		expect(() => routeTreeSource(['posts._edit.tsrx'], './routes')).toThrow(
			'the pathless layout posts._edit needs a route file for posts',
		);
	});

	it('refuses two unrelated routes for one URL, and keeps a layout and the routes inside it', () => {
		expect(() => routeTreeSource(['_auth/login.tsrx', 'login.tsrx'], './routes')).toThrow(
			'octane/router: _auth/login.tsrx and login.tsrx both match /login',
		);
		expect(() => routeTreeSource(['_g/posts/index.tsrx', 'posts.tsrx'], './routes')).toThrow(
			'_g/posts/index.tsrx and posts.tsrx both match /posts',
		);
		expect(() =>
			routeTreeSource(['_auth.tsrx', '_auth/index.tsrx', 'index.tsrx'], './routes'),
		).toThrow('_auth/index.tsrx and index.tsrx both match /');
		// Only a last `index` is an index route; one before it is a URL segment.
		expect(routeTreeSource(['docs.index.intro.tsrx', 'docs.intro.tsrx'], './routes')).toContain(
			"paths: '/docs/index/intro' | '/docs/intro';",
		);
		const nested = routeTreeSource(
			['posts.tsrx', 'posts._tabs.tsrx', 'posts._tabs.index.tsrx'],
			'./routes',
		);
		expect(outline(nested)).toEqual([
			"route('/posts') posts /posts component=posts.tsrx",
			"  route('/posts/_tabs') _tabs /posts/_tabs component=posts._tabs.tsrx",
			"    route('/posts/_tabs/') / /posts/_tabs/ component=posts._tabs.index.tsrx",
		]);
	});

	it('registers no paths for an empty directory', () => {
		const code = routeTreeSource([], './routes');
		expect(code).toContain('export const routeTree = [\n\n];');
		expect(code).toContain('paths: never;');
	});

	it('matches the typed-links program, whose tree it generated', () => {
		const list = (dir: string): string[] =>
			readdirSync(dir, { withFileTypes: true, recursive: true })
				.filter((entry) => entry.isFile())
				.map((entry) => relative(dir, join(entry.parentPath, entry.name)).replaceAll('\\', '/'));
		expect(routeTreeSource(list(join(TYPED, 'routes')), './routes')).toBe(
			readFileSync(join(TYPED, 'routeTree.gen.ts'), 'utf8'),
		);
	});
});

describe('writeRouteTree', () => {
	const projects: TempProject[] = [];
	afterEach(() => {
		for (const project of projects.splice(0)) project.dispose();
	});

	it('writes the tree only when it changed', () => {
		const project = createTempProject('octane-route-tree');
		projects.push(project);
		const { root } = project;
		const first = writeRouteTree(root);
		expect(first).toEqual({
			dir: join(root, 'src/routes'),
			file: join(root, 'src/routeTree.gen.ts'),
			changed: true,
		});
		expect(readFileSync(first.file, 'utf8')).toContain('paths: never;');
		expect(writeRouteTree(root).changed).toBe(false);

		writeFileSync(join(root, 'src/index.tsrx'), '');
		// Files outside the routes directory are not routes.
		expect(writeRouteTree(root).changed).toBe(false);
		const routes = { dir: 'app/pages', out: 'app/routes.gen.ts' };
		const moved = writeRouteTree(root, routes);
		expect(moved.changed).toBe(true);
		expect(readFileSync(moved.file, 'utf8')).toContain('paths: never;');
		mkdirSync(join(root, 'app/pages'), { recursive: true });
		writeFileSync(join(root, 'app/pages/index.tsrx'), '');
		expect(writeRouteTree(root, routes).changed).toBe(true);
		expect(readFileSync(moved.file, 'utf8')).toContain("import('./pages/index.tsrx')");
	});
});
