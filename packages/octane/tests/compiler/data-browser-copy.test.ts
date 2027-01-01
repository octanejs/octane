// @vitest-environment node

/**
 * Which modules the browser loads for a `*.data.ts` module whose contracts
 * carry the functions that serve them, and what of their code it gets.
 */
import { transformWithOxc } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOctaneCompiler } from '../../src/compiler/bundler.js';

const DATA = "import { read, write } from 'octane/data';\n";
const DB = "import { db } from './db.ts';\n";
const rows = (run = 'async () => db.all()', options = "{ name: 'rows' }") =>
	`export const rows = read(${options}, ${run});\n`;

function transform(source: string, file = 'rows.data.ts', warn = (_message: string) => {}) {
	const compiler = createOctaneCompiler({ root: '/app', warn });
	return compiler.transform(source, `/app/${file}`, { environment: 'client' });
}

/** The text of the authored file in the copy's source map, or the file itself if there is no copy. */
const mapText = (source: string) => transform(source)?.map?.sourcesContent?.[0] ?? source;

/** `[form, source, the modules the browser may load]` */
const FORMS: Array<[string, string, string[]]> = [
	// Types beside values. `verbatimModuleSyntax` keeps `import { type Row }` as `import './db.ts'`.
	[
		'a type in the same import',
		`import { db, type Row } from './db.ts';\n${DATA}${rows('async () => db.all() as Row[]')}`,
		[],
	],
	[
		'a type that is exported',
		`import { db, type Row } from './db.ts';\n${DATA}export type R = Row;\n${rows()}`,
		[],
	],
	[
		'a type beside a default import',
		`import db, { type Row } from './db.ts';\n${DATA}export type R = Row;\n${rows()}`,
		[],
	],
	[
		'`import type` beside a value',
		`${DB}import type { Row } from './db.ts';\n${DATA}export type R = Row;\n${rows()}`,
		[],
	],
	[
		'an inline type of its own',
		`${DB}import { type Row } from './db.ts';\n${DATA}export type R = Row;\n${rows()}`,
		[],
	],
	[
		'nothing but an inline type',
		`import { type Row } from './db.ts';\n${DATA}${rows('async () => [] as Row[]')}`,
		[],
	],
	[
		'a type without the keyword',
		`import { db, Row } from './db.ts';\n${DATA}export type R = Row;\n${rows()}`,
		[],
	],
	[
		'`typeof` in a type',
		`import { db, table } from './db.ts';\n${DATA}export type R = typeof table;\n${rows()}`,
		[],
	],
	[
		'`typeof` in a type, and the function',
		`import { db, table } from './db.ts';\n${DATA}export type R = typeof table;\n${rows('async () => db.all(table)')}`,
		[],
	],
	[
		'`typeof` in the function',
		`import { db, table } from './db.ts';\n${DATA}${rows('async () => db.all() as (typeof table)[]')}`,
		[],
	],
	[
		'`typeof` of a namespace',
		`import * as db from './db.ts';\n${DATA}export type D = typeof db;\n${rows()}`,
		[],
	],
	[
		'`typeof` of a constant',
		`import { connect } from './db.ts';\nconst db = connect();\nexport type D = typeof db;\n${DATA}${rows()}`,
		[],
	],
	[
		'a type and import attributes',
		`import { db, type Row } from './db.ts' with { type: 'x' };\n${DATA}export type R = Row;\n${rows()}`,
		[],
	],
	// Other imports.
	['a namespace', `import * as db from './db.ts';\n${DATA}${rows()}`, []],
	[
		'a default import and a namespace',
		`import other, * as db from './db.ts';\n${DATA}${rows()}`,
		[],
	],
	['a name that nobody uses', `import { db, helper } from './db.ts';\n${DATA}${rows()}`, []],
	['an import for its effect', `import './setup.ts';\n${DB}${DATA}${rows()}`, ['./setup.ts']],
	[
		'an import without names',
		`import {} from './setup.ts';\n${DB}${DATA}${rows()}`,
		['./setup.ts'],
	],
	[
		'a name for both sides',
		`import { limit } from './options.ts';\n${DB}${DATA}${rows('async () => db.all(limit)', "{ name: 'rows', limit }")}`,
		['./options.ts'],
	],
	[
		'a name for both sides from the server module',
		`import { db, limit } from './db.ts';\n${DATA}${rows('async () => db.all(limit)', "{ name: 'rows', limit }")}`,
		['./db.ts'],
	],
	[
		'a name in an option',
		`import { db, type Row } from './db.ts';\n${DATA}${rows('async () => db.all() as Row[]', "{ name: 'rows', tags: () => [db.tag] }")}`,
		['./db.ts'],
	],
	[
		'a parameter with the same name',
		`${DB}${DATA}${rows('async () => db.all()', "{ name: 'rows', tags: (db) => [db] }")}`,
		[],
	],
	[
		'a schema',
		`import { schema } from './schema.ts';\n${DB}${DATA}${rows('async () => db.all()', "{ name: 'rows', output: schema }")}`,
		['./schema.ts'],
	],
	[
		'a default import that stays',
		`import other, * as all from './options.ts';\n${DATA}${rows('async () => all.sql()', "{ name: 'rows', other }")}`,
		['./options.ts'],
	],
	[
		'a default import that goes',
		`import SERVER, { a, SERVER_b, c } from './options.ts';\n${DATA}${rows('async () => SERVER(SERVER_b)', "{ name: 'rows', a, c }")}`,
		['./options.ts'],
	],
	[
		'a default import whose names go',
		`import other, { SERVER_a, SERVER_b, } from './options.ts';\n${DATA}${rows('async () => SERVER_a(SERVER_b)', "{ name: 'rows', other }")}`,
		['./options.ts'],
	],
	// Exports.
	[
		'a value from another module',
		`${DB}export { limit } from './options.ts';\n${DATA}${rows()}`,
		['./options.ts'],
	],
	[
		'all of another module',
		`${DB}export * from './options.ts';\n${DATA}${rows()}`,
		['./options.ts'],
	],
	[
		'an imported value',
		`import { limit } from './options.ts';\n${DB}export { limit };\n${DATA}${rows()}`,
		['./options.ts'],
	],
	[
		'an inline type from another module',
		`${DB}export { type Row } from './db.ts';\n${DATA}${rows()}`,
		[],
	],
	[
		'`export type` from another module',
		`${DB}export type { Row } from './db.ts';\n${DATA}${rows()}`,
		[],
	],
	[
		'an imported inline type',
		`import { db, type Row } from './db.ts';\nexport { type Row };\n${DATA}${rows()}`,
		[],
	],
	[
		'`export type` of an imported type',
		`import { db, type Row } from './db.ts';\nexport type { Row };\n${DATA}${rows()}`,
		[],
	],
	// Contracts.
	[
		'two functions',
		`${DB}import { mail } from './mail.ts';\n${DATA}${rows()}export const send = write({ name: 'send' }, async () => mail());\n`,
		[],
	],
	[
		'a contract without a function',
		`${DB}import { mail } from './mail.ts';\n${DATA}export const other = read({ name: 'other' });\n${rows()}export const send = write({ name: 'send' }, async () => mail());\n`,
		[],
	],
	[
		'a renamed factory',
		`${DB}import { read as r } from 'octane/data';\nexport const rows = r({ name: 'rows' }, async () => db.all());\n`,
		[],
	],
	[
		'a factory of a namespace',
		`${DB}import * as data from 'octane/data';\nexport const rows = data.read({ name: 'rows' }, async () => db.all());\n`,
		[],
	],
	[
		'`satisfies` around the contract',
		`${DB}${DATA}export const rows = read({ name: 'rows' }, async () => db.all()) satisfies unknown;\n`,
		[],
	],
	[
		'parentheses',
		`${DB}${DATA}export const /* SERVER */ rows = (read(({ name: 'rows' } /* SERVER, */) /* SERVER) , */, (async () => db.all()))) /* SERVER */;\n`,
		[],
	],
	['a named function', `import { all } from './db.ts';\n${DATA}${rows('all')}`, []],
	['a constant function', `${DB}const all = async () => db.all();\n${DATA}${rows('all')}`, []],
	[
		'an exported function',
		`${DB}export const all = async () => db.all();\n${DATA}${rows('all')}`,
		['./db.ts'],
	],
	[
		'a declared function',
		`${DB}async function all() { return db.all(); }\n${DATA}${rows('all')}`,
		[],
	],
	[
		'a function that calls itself',
		`${DB}const all = (n) => (n ? all(n - 1) : db.all());\n${DATA}${rows('all')}`,
		[],
	],
	[
		'a class',
		`${DB}class Repo { all() { return db.all(); } }\nconst repo = new Repo();\n${DATA}${rows('async () => repo.all()')}`,
		[],
	],
	// Declarations.
	[
		'a chain of constants',
		`import { connect } from './db.ts';\nconst db = connect();\n${DATA}${rows()}`,
		[],
	],
	[
		'a longer chain',
		`import { connect, type Row } from './db.ts';\nconst pool = connect();\nconst db = pool.db;\n${DATA}export type R = Row;\n${rows()}`,
		[],
	],
	['`let`', `import { connect } from './db.ts';\nlet db = connect();\n${DATA}${rows()}`, []],
	[
		'an object pattern',
		`import { connect } from './db.ts';\nconst { db = connect(), ...rest } = connect();\n${DATA}${rows('async () => db.all(rest)')}`,
		[],
	],
	[
		'an array pattern',
		`import { connect } from './db.ts';\nconst [, db] = connect();\n${DATA}${rows()}`,
		[],
	],
	[
		'a pattern for both sides',
		`import { connect } from './db.ts';\nconst { db, limit } = connect();\n${DATA}${rows('async () => db.all()', "{ name: 'rows', limit }")}`,
		['./db.ts'],
	],
	[
		'two constants, the first for the server',
		`import { connect } from './db.ts';\nimport { limit } from './options.ts';\nconst db = connect(), size = limit;\n${DATA}${rows('async () => db.all()', "{ name: 'rows', size }")}`,
		['./options.ts'],
	],
	[
		'three constants, the last two for the server',
		`import { connect } from './db.ts';\nimport { limit } from './options.ts';\nconst size = limit, db = connect(), cache = connect();\n${DATA}${rows('async () => db.all(cache)', "{ name: 'rows', size }")}`,
		['./options.ts'],
	],
	// Code that runs when the module loads, and that nothing marks as the server's.
	[
		'a statement',
		`import { connect } from './db.ts';\nconst db = connect();\ndb.on('error', console.error);\n${DATA}${rows()}`,
		['./db.ts'],
	],
	[
		'a constant that uses itself',
		`import { watch } from './options.ts';\n${DB}const stop = watch(() => stop());\n${DATA}${rows()}`,
		['./options.ts'],
	],
	[
		'two constants that use each other',
		`import { watch } from './options.ts';\n${DB}const timer = watch(() => end());\nconst end = () => clearTimeout(timer);\n${DATA}${rows()}`,
		['./options.ts'],
	],
	[
		'a constant that nobody reads',
		`import { connect } from './db.ts';\nconst db = connect();\nconst log = connect();\n${DATA}${rows()}`,
		['./db.ts'],
	],
	[
		'comments',
		`import { SERVER_a /* SERVER, */, // SERVER,\n SERVER_b, limit } from './options.ts';\n// SERVER\nconst one = 1, /* SERVER */ SERVER_c = SERVER_a() /* SERVER, */, two = 2;\n${DATA}${rows('async () => SERVER_b(SERVER_c)', "{ name: 'rows', limit, one, two } /* SERVER */")}`,
		['./options.ts'],
	],
	[
		'a comment before the first name',
		`import { /* SERVER { */ SERVER_a, limit } from './options.ts';\nconst /* SERVER, */ SERVER_b = SERVER_a(), size = limit;\n${DATA}${rows('async () => SERVER_b', "{ name: 'rows', size }")}`,
		['./options.ts'],
	],
	[
		'a comment after the last name',
		`import { limit, SERVER_a, // SERVER }\n} from './options.ts' /* SERVER */;\nconst size = limit, SERVER_b = SERVER_a() /* SERVER */;\n${DATA}${rows('async () => SERVER_b', "{ name: 'rows', size }")}`,
		['./options.ts'],
	],
	[
		'comments around a default import',
		`import other /* SERVER { */, /* SERVER */ { SERVER_a, /* SERVER */ } /* SERVER */ from './options.ts';\nimport SERVER_b /* SERVER */, /* SERVER */ { limit } from './options.ts';\n${DATA}${rows('async () => SERVER_a(SERVER_b)', "{ name: 'rows', other, limit }")}`,
		['./options.ts'],
	],
];

const SERVER_CODE = /SERVER|db\.all|connect\(\)|mail\(\)|\bsql\b/;

describe('the browser copy of a contract module with functions', () => {
	it.each(FORMS)('has only what the browser needs: %s', async (_form, source, loaded) => {
		const { code } = transform(source)!;
		for (const onlyRemoveTypeImports of [false, true]) {
			const js = await transformWithOxc(code, 'rows.data.ts', {
				typescript: { onlyRemoveTypeImports },
			});
			const requests = js.code.matchAll(/(?:from|import)\s*["'](\.[^"']+)["']/g);
			expect([...new Set([...requests].map(([, request]) => request))]).toEqual(loaded);
			if (!loaded.includes('./db.ts')) expect(js.code).not.toMatch(SERVER_CODE);
		}
		// The text in the map still parses, so a second pass over it finds nothing more to blank.
		const text = mapText(source);
		if (!loaded.includes('./db.ts')) expect(text).not.toMatch(SERVER_CODE);
		expect(text.length).toBe(source.length);
		expect(text).toContain("'rows'");
		expect(mapText(text)).toBe(text);
	});

	it.each([
		[
			'a default export',
			`${DB}${DATA}export default read({ name: 'rows' }, async () => db.all());\n`,
			'3:16',
		],
		[
			'an object',
			`${DB}${DATA}export const all = { rows: read({ name: 'rows' }, async () => db.all()) };\n`,
			'3:28',
		],
		[
			'a helper',
			`${DB}${DATA}const make = (options, run) => read(options, run);\nexport const rows = make({ name: 'rows' }, async () => db.all());\n`,
			'3:32',
		],
		[
			'a condition',
			`${DB}import * as data from 'octane/data';\nexport const rows = x ? data.read({ name: 'rows' }, async () => db.all()) : null;\n`,
			'3:25',
		],
		[
			'a spread argument',
			`${DB}${DATA}const args = [{ name: 'rows' }, async () => db.all()];\nexport const rows = read(...args);\n`,
			'4:21',
		],
	])('stops the build for a function that it cannot remove: %s', (_form, source, position) => {
		expect(() => transform(source)).toThrow(
			`/app/rows.data.ts:${position} [OCTANE_DATA_CONTRACT_DECLARATION]`,
		);
		const server = createOctaneCompiler({ root: '/app' });
		expect(() =>
			server.transform(source, '/app/rows.data.ts', { environment: 'server' }),
		).not.toThrow();
	});

	it.each([
		[
			'contracts without a function',
			`${DATA}export default read({ name: 'rows' });\nexport const all = { send: write({ name: 'send' }) };\n`,
		],
		[
			'a function with the name of a factory',
			`${DATA}export const f = (read) => read({ name: 'rows' }, f);\n`,
		],
		[
			'another module',
			"import { read } from './read.ts';\nexport default read({ name: 'rows' }, () => 1);\n",
		],
	])('leaves %s alone', (_form, source) => {
		expect(transform(source)?.kind).not.toBe('data-client');
	});
});

describe('a contract with its function in another file', () => {
	afterEach(() => vi.unstubAllEnvs());

	const PAGE = `${DATA}${DB}${rows()}export function Page() @{ <p>{rows.name}</p> }\n`;

	it('warns once that the browser gets the function', () => {
		vi.stubEnv('VITEST', '');
		const warn = vi.fn();
		const compiler = createOctaneCompiler({ root: '/app', warn });
		const compile = (source: string, file: string, environment: 'client' | 'server') =>
			compiler.transform(source, `/app/${file}`, { environment });

		compile(PAGE, 'Page.tsrx', 'server');
		compile(DATA + DB + rows(), 'rows.data.ts', 'client');
		compile(`${DATA}export const plain = read({ name: 'plain' });\n`, 'plain.ts', 'client');
		// The browser never gets the block.
		const block = `module server {\n${DATA}const rows = read({ name: 'rows' }, async () => []);\nexport async function ask() { return rows.name; }\n}\nexport const a = 1;\n`;
		compile(block, 'Block.tsrx', 'client');
		expect(warn).not.toHaveBeenCalled();

		compile(PAGE, 'Page.tsrx', 'client');
		compile(PAGE, 'Page.tsrx', 'client');
		compile(DATA + DB + rows(), 'contracts.ts', 'client');
		const message =
			'[OCTANE_DATA_CONTRACT_MODULE] The function that serves this contract, and what it imports, are sent to the browser. Move the contract to a `*.data.ts` file, where Octane removes them.';
		expect(warn.mock.calls).toEqual([
			[`/app/Page.tsrx:3:21 ${message}`],
			[`/app/contracts.ts:3:21 ${message}`],
		]);
	});

	it('is silent in a test run, which may serve its contracts itself', () => {
		const warn = vi.fn();
		transform(PAGE, 'Page.tsrx', warn);
		expect(warn).not.toHaveBeenCalled();
	});
});
