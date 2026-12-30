// @vitest-environment node

/**
 * TypeScript cannot resolve `x.tsrx?server`, `x.tsrx?octane-worker` or
 * `x.tsrx?octane-shared-worker`, so the build plugins write
 * `src/serverImports.gen.d.ts`, `src/workerImports.gen.d.ts` and
 * `src/sharedWorkerImports.gen.d.ts`, which type each such import through an
 * ambient module. The `typetests/*-imports` fixtures prove under octane-tsc
 * that the declarations type the imports; these tests prove the plugins keep
 * them current.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, createServer } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerImportTypes } from '../../src/compiler/bundler.js';
import { octane } from '../../src/compiler/vite.js';
import { createTempProject, type TempProject } from '../_temp-project.js';

const projects: TempProject[] = [];
afterEach(() => {
	for (const project of projects.splice(0)) project.dispose();
});

function project(files: Record<string, string>): string {
	const temp = createTempProject('octane-server-import-types', { insideWorkspace: true });
	projects.push(temp);
	for (const [file, source] of Object.entries(files)) write(temp.root, file, source);
	return temp.root;
}

function write(root: string, file: string, source: string): string {
	const path = join(root, file);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, source);
	return path;
}

type Kind = 'server' | 'worker' | 'sharedWorker';
const QUERY = {
	server: '?server',
	worker: '?octane-worker',
	sharedWorker: '?octane-shared-worker',
};
const block = (name: string, kind: Kind = 'server') =>
	`module ${kind} {\n\texport async function ${name}(id: string) {\n\t\treturn id;\n\t}\n}\n`;
const owner = (name: string, kind: Kind = 'server') =>
	`${block(name, kind)}\nexport function View() @{\n\t<p>{'view'}</p>\n}\n`;
const declared = (root: string, kind: Kind = 'server') => {
	const file = join(root, `src/${kind}Imports.gen.d.ts`);
	return existsSync(file) ? readFileSync(file, 'utf8') : null;
};

describe('`?server` import types', () => {
	// The octane-tsc fixture types its imports through the committed declaration,
	// and a dev server that rewrites a stale one reloads the page under test.
	it.each([
		['../../typetests/server-imports', 'server', 'thread'],
		['../../../vite-plugin-octane/tests/_fixtures/app', 'server', 'thread'],
		['../../typetests/worker-imports', 'worker', 'stats'],
		['../../typetests/shared-worker-imports', 'sharedWorker', 'counter'],
	] as const)('keeps the committed declaration in %s current', (fixture, kind, name) => {
		const root = fileURLToPath(new URL(fixture, import.meta.url));
		const committed = declared(root, kind);
		expect(committed).toContain(`declare module '*/${name}.tsrx${QUERY[kind]}'`);
		expect(createServerImportTypes(root).write()).toEqual([]);
		expect(declared(root, kind)).toBe(committed);
	});

	it.each(['server', 'worker', 'sharedWorker'] as const)(
		'is written by a Vite build for a `module %s` import, whether or not the graph reaches it',
		async (kind) => {
			const root = project({
				'src/main.ts': 'export const ready = true;\n',
				'src/routes/thread.tsrx': owner('loadThread', kind),
				'src/routes/thread.route.ts': `export { loadThread } from './thread.tsrx${QUERY[kind]}';\n`,
			});
			await build({
				root,
				configFile: false,
				logLevel: 'silent',
				plugins: [octane({ hmr: false })],
				build: { write: false, rolldownOptions: { input: join(root, 'src/main.ts') } },
			});
			expect(declared(root, kind)).toContain(
				`declare module '*/thread.tsrx${QUERY[kind]}' {\n\tconst ${kind}: import('./routes/thread.tsrx')._$_${kind}_$_;`,
			);
		},
	);

	it('follows the dev server as imports come and go', async () => {
		const root = project({
			'src/main.ts': 'export const ready = true;\n',
			'src/routes/thread.tsrx': owner('loadThread'),
		});
		const server = await createServer({
			root,
			configFile: false,
			logLevel: 'silent',
			plugins: [octane()],
			server: { middlewareMode: true, ws: false },
		});
		try {
			// Nothing imports with `?server` yet, so nothing is written.
			expect(declared(root)).toBeNull();
			const route = write(
				root,
				'src/routes/thread.route.ts',
				"export { loadThread } from './thread.tsrx?server';\n",
			);
			server.watcher.emit('add', route);
			expect(declared(root)).toContain("declare module '*/thread.tsrx?server'");

			writeFileSync(route, 'export const loadThread = null;\n');
			server.watcher.emit('change', route);
			expect(declared(root)).not.toContain('declare module');
		} finally {
			await server.close();
		}
	});

	it('leaves a file name two imported files share untyped, and reports it', () => {
		const root = project({
			'src/routes/thread.tsrx': owner('loadThread'),
			'src/routes/thread.route.ts': "export { loadThread } from './thread.tsrx?server';\n",
			'src/archive/thread.tsrx': owner('loadArchived'),
			'src/archive/thread.route.ts': "export { loadArchived } from './thread.tsrx?server';\n",
			'src/routes/post.tsrx': owner('loadPost'),
			'src/routes/post.route.ts':
				"export { loadPost } from './post.tsrx?server';\nexport { loadThread } from '@/routes/thread.tsrx?server';\n",
		});
		const types = createServerImportTypes(root);
		expect(types.write()).toEqual([
			expect.stringContaining('src/archive/thread.tsrx and src/routes/thread.tsrx'),
		]);
		const declaration = declared(root);
		expect(declaration).not.toContain("'*/thread.tsrx?server'");
		expect(declaration).toContain("declare module '*/post.tsrx?server'");
		// An alias is declared by its exact name, which TypeScript resolves through `paths`.
		expect(declaration).toContain(
			"declare module '@/routes/thread.tsrx?server' {\n\tconst server: import('@/routes/thread.tsrx')._$_server_$_;",
		);
	});

	it('types each query on its own, so a shared file name collides only within one', () => {
		const root = project({
			'src/routes/thread.tsrx': `${block('loadThread')}\n${owner('countThread', 'worker')}`,
			'src/routes/thread.route.ts':
				"export { loadThread } from './thread.tsrx?server';\nexport { countThread } from './thread.tsrx?octane-worker';\n",
			'src/archive/thread.tsrx': owner('countArchived', 'worker'),
			'src/archive/thread.route.ts':
				"export { countArchived } from './thread.tsrx?octane-worker';\n",
		});
		expect(createServerImportTypes(root).write()).toEqual([
			'src/archive/thread.tsrx and src/routes/thread.tsrx are each imported with `?octane-worker`, but TypeScript can type only one `?octane-worker` import per file name, so neither is typed. Rename one of them.',
		]);
		expect(declared(root, 'server')).toContain("declare module '*/thread.tsrx?server'");
		// Nothing is left to declare, so no worker declaration is created.
		expect(declared(root, 'worker')).toBeNull();
	});
});
