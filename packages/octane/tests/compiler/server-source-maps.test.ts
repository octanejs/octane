// @vitest-environment node

/**
 * What only the server runs stays out of the authored text in the browser's
 * source maps, as it stays out of the browser's code, and every position
 * outside it stays where it was.
 */
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build, type Plugin } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import { createOctaneCompiler } from '../../src/compiler/bundler.js';
import { compile } from '../../src/compiler/index.js';
import { octane } from '../../src/compiler/vite.js';
import { decodeMappings } from '../_source-map.js';
import { createTempProject, type TempProject } from '../_temp-project.js';

const PAGE = `module server {
	import { rows } from './SECRET-rows.ts';
	// SECRET note, with 𝒳 before a tab	and a brace }
	const KEY = 'SECRET key';
	export async function load(id: string) { return rows(id, \`SECRET \${KEY}\`); }
}
module worker {
	export function count(n: number) { return n + 'WORKER'.length; }
}
import { Hydrate, useState } from 'octane';
import { load as onVisible } from 'octane/hydration';
import { load } from 'server';
import { count } from 'worker';

const when = onVisible();

export function Page() @{
	const [text, setText] = useState('PAGE');
	<main>
		<button onClick={async () => setText((await load('page')) + (await count(1)))}>{text as string}</button>
		<Hydrate when={when}>
			<p onClick={() => console.log('part')}>PART</p>
		</Hydrate>
	</main>
}
`;

const DATA = `// SECRET plan for the table
import { read } from 'octane/data';
import { table, limit as SECRET_limit, type Row } from './rows.ts';
import { schema } from './schema.ts';

const KEY = 'SECRET key'; export const page = 20;
// SECRET: the old key was SECRET-1.
export const posts = read({ name: 'posts', input: schema }, async (input) => {
	return table(input, KEY, SECRET_limit) as Row[];
}); export const label = 'LABEL';
`;

/** The browser's or the server's copy of a request, as a bundler gets it. */
function transform(source: string, id: string, environment: 'client' | 'server' = 'client') {
	const result = createOctaneCompiler({ root: '/app' }).transform(source, '/app/' + id, {
		environment,
	})!;
	return { code: result.code, map: result.map as { mappings: string; sourcesContent: string[] } };
}

/** `text` has the shape of `source`, and differs from it only where it is blank. */
function expectOnlyBlanked(text: string, source: string) {
	expect(text).not.toContain('SECRET');
	expect(text.length).toBe(source.length);
	for (let index = 0; index < source.length; index++) {
		if (text[index] !== source[index]) expect([index, text[index]]).toEqual([index, ' ']);
	}
}

describe('source maps for the browser', () => {
	it.each([
		['a page', 'Page.tsrx', 'PAGE'],
		['a split Hydrate', 'Page.tsrx?octane-hydrate=0', 'PART'],
		['the stubs of a block', 'Page.tsrx?server', 'WORKER'],
		['a worker', 'Page.tsrx?octane-worker-chunk', 'WORKER'],
	])('carry no `module server` text for %s', (_name, id, kept) => {
		for (const source of [
			PAGE,
			PAGE.replaceAll('\n', '\r\n'),
			PAGE.replace('module server {', 'module "server" /* SECRET { */ {'),
		]) {
			const { sourcesContent } = transform(source, id).map;
			expect(sourcesContent).toHaveLength(1);
			expectOnlyBlanked(sourcesContent[0], source);
			expect(sourcesContent[0]).toContain(kept);
			expect(sourcesContent[0]).toContain('module worker {');
		}
		expect(transform(PAGE, 'Page.tsrx', 'server').map.sourcesContent).toEqual([PAGE]);
	});

	it('keep positions around a block on the same line', () => {
		const source = PAGE.replace(/^/, 'const before = 1; ').replace(
			'}\nmodule worker',
			'} const after = before; module worker',
		);
		const { code, map } = transform(source, 'Page.tsrx');
		expectOnlyBlanked(map.sourcesContent[0], source);
		const lines = map.sourcesContent[0].split('\n');
		const generated = code.split('\n');
		for (const name of ['before = 1', 'after', "'PAGE'"]) {
			const line = generated.findIndex((text) => text.includes(name));
			const segment = decodeMappings(map.mappings)[line].find(
				([column]) => column === generated[line].indexOf(name),
			)!;
			expect(lines[segment[2]].slice(segment[3])).toMatch(name);
		}
	});

	it('keep text that is not server code', () => {
		for (const source of [
			"// module server { }\nexport const text = 'module server { }';\n",
			"declare module 'server' { const kept: string; }\nexport const server = 1;\n",
		])
			expect(transform(source, 'note.tsrx').map.sourcesContent).toEqual([source]);
	});

	it('carry no code that serves a data contract', () => {
		const { code, map } = transform(DATA, 'posts.data.ts');
		expect(code).not.toContain('SECRET');
		expectOnlyBlanked(map.sourcesContent[0], DATA);
		for (const kept of ["read({ name: 'posts', input: schema }", 'page = 20', 'type Row', 'LABEL'])
			expect(map.sourcesContent[0]).toContain(kept);
	});

	it('follow the same rule after a direct call of `compile`', () => {
		expectOnlyBlanked(compile(PAGE, '/app/Page.tsrx').map.sourcesContent![0]!, PAGE);
		expect(compile(PAGE, '/app/Page.tsrx', { mode: 'server' }).map.sourcesContent).toEqual([PAGE]);
	});
});

describe('the files of a Vite build', () => {
	let project: TempProject | undefined;
	afterEach(() => project?.dispose());

	// An earlier plugin's map brings the text back that this plugin never sees.
	const banner: Plugin = {
		name: 'banner',
		enforce: 'pre',
		transform(code, id) {
			if (!/\.(tsrx|data\.ts)$/.test(id)) return null;
			const mappings = code.split('\n').map((_, line) => (line === 0 ? ';AAAA' : 'AACA'));
			const map = {
				version: 3,
				sources: [id],
				sourcesContent: [code],
				names: [],
				mappings: mappings.join(';'),
			};
			return { code: '// banner\n' + code, map };
		},
	};

	it.each([
		['true', true, [], {}],
		["'hidden'", 'hidden' as const, [], {}],
		["'inline'", 'inline' as const, [], {}],
		['true, after another plugin', true, [banner], {}],
		["'inline', after another plugin", 'inline' as const, [banner], {}],
		[
			'true, with its own file names',
			true,
			[banner],
			{ sourcemapFileNames: 'maps/[name]-[hash].json' },
		],
	])(
		'hold no server code with `sourcemap: %s`',
		async (_name, sourcemap, earlier, output) => {
			project = createTempProject('octane-server-source-maps');
			const root = project.root;
			const files: Record<string, string> = {
				'package.json': '{ "type": "module" }',
				'main.ts': `import { Page } from './Page.tsrx';\nimport { label, page, posts } from './posts.data.ts';\nconsole.log(Page, label, page, posts);\n`,
				'Page.tsrx': PAGE,
				'posts.data.ts': DATA,
				'schema.ts': 'export const schema: any = null;\n',
				'SECRET-rows.ts': "export { table as rows } from './rows.ts';\n",
				'rows.ts':
					"export type Row = string;\nexport const limit = 1;\nexport const table = (..._: any[]) => 'SECRET rows';\n",
			};
			for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
			mkdirSync(join(root, 'node_modules'));
			symlinkSync(resolve(import.meta.dirname, '../..'), join(root, 'node_modules/octane'), 'dir');
			await build({
				root,
				configFile: false,
				logLevel: 'silent',
				plugins: [...earlier, octane()],
				build: {
					sourcemap,
					rolldownOptions: { input: join(root, 'main.ts'), output },
				},
			});
			const texts = readdirSync(join(root, 'dist'), { recursive: true, encoding: 'utf8' })
				.filter((file) => /\.(js|map|json)$/.test(file))
				.map((file) => {
					const text = readFileSync(join(root, 'dist', file), 'utf8');
					const inline = /sourceMappingURL=data:[^,]*;base64,([\w+/=]+)/.exec(text);
					return text + (inline ? Buffer.from(inline[1], 'base64').toString() : '');
				});
			expect(texts.filter((text) => text.includes('SECRET'))).toEqual([]);
			// The rest of the authored text is there.
			for (const kept of ["useState('PAGE')", 'const when = onVisible()', "label = 'LABEL'"])
				expect(texts.some((text) => text.includes(kept))).toBe(true);
		},
		60_000,
	);
});
