// @vitest-environment node

/**
 * A Vite build's `module worker` host: the page's worker fetches one file,
 * which holds every block the page calls, and still runs each block's code on
 * its first call, so a block that throws while loading fails only its calls.
 * Each file's calls reach its own block, and the file is minified as the
 * build's output is, so it keeps the names that output keeps. Its name has a
 * hash of what it holds, so it can be cached as immutable. `module
 * sharedWorker` blocks get a host file of their own, and a data worker built
 * beside them gets one too.
 */
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, type BuildOptions, type Rolldown } from 'vite';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { octane, type OctaneVitePluginOptions } from '../../src/compiler/vite.js';
import { DATA_WORKER_PATH } from '../../src/data/worker-path.js';
import { createTempProject, type TempProject } from '../_temp-project.js';

const rowsFile = (owner: string) => `module worker {
	export function owner() {
		return '${owner} rows';
	}
}

import { owner } from 'worker';

export const ${owner} = { owner };
`;

// Files with one name, each with a block of its own. The last two's paths
// start their SHA-256 hashes with the same 8 hex digits.
const ROWS = ['posts', 'users', 'folder12456', 'folder30820'];

const FILES: Record<string, string> = {
	'package.json': JSON.stringify({ type: 'module' }),
	// `label.ts` is shared with the page, `later.ts` with the data worker, and
	// `data.txt` is the worker's alone.
	'math.tsrx': `module worker {
	import { label } from './label.ts';

	(globalThis as { ran?: string[] }).ran?.push('math');
	export function sum(values: number[]) {
		return label(String(values.reduce((total, value) => total + value, 0)));
	}
	export async function later() {
		return (await import('./later.ts')).later;
	}
	export function data() {
		return new URL('./data.txt', import.meta.url).href;
	}
}

import { data, later, sum } from 'worker';

export const math = { data, later, sum };
`,
	'broken.tsrx': `module worker {
	const fail = (message: string) => {
		throw new Error(message);
	};
	(globalThis as { ran?: string[] }).ran?.push('broken');
	fail('broken block');
	export function never() {
		return 0;
	}
}

import { never } from 'worker';

export const broken = { never };
`,
	'counter.tsrx': `module sharedWorker {
	import { label } from './label.ts';

	let count = 0;
	export function next() {
		return label('shared tally ' + ++count);
	}
}

import { next } from 'sharedWorker';

export const counter = { next };
`,
	'data.txt': 'worker data\n',
	'data-worker.ts':
		"import { label } from './label.ts';\nimport { later } from './later.ts';\nself.postMessage(label(later));\n",
	'label.ts': 'export const label = (text: string) => `[${text}]`;\n',
	'later.ts': "export const later = 'loaded later';\n",
	'page.ts': `import { broken } from './broken.tsrx';
import { counter } from './counter.tsrx';
import { label } from './label.ts';
import { math } from './math.tsrx';
${ROWS.map((owner) => `import { ${owner} } from './${owner}/rows.tsrx';`).join('\n')}

Object.assign(globalThis, { page: { broken, counter, label, math, rows: { ${ROWS.join(', ')} } } });
`,
	...Object.fromEntries(ROWS.map((owner) => [`${owner}/rows.tsrx`, rowsFile(owner)])),
};

interface Page {
	broken: { never(): Promise<number> };
	counter: { next(): Promise<string> };
	label(text: string): string;
	math: {
		data(): Promise<string>;
		later(): Promise<string>;
		sum(values: number[]): Promise<string>;
	};
	rows: Record<string, { owner(): Promise<string> }>;
}

/** Each built app's host, copied alone, by the path its page starts a worker from. */
const aloneHosts = new Map<string, string>();

/**
 * A worker that runs the host its page starts it from on this thread, copied
 * alone. Every app this file builds shares it, so each page's worker runs its
 * own app's host whichever test calls it first.
 */
class AloneWorker {
	port: MessagePort;
	failed: EventListener[] = [];
	constructor(url: string | URL) {
		const file = aloneHosts.get(fileURLToPath(url));
		if (file === undefined) throw new Error(`No app built here serves a worker from ${url}.`);
		const { port1, port2 } = new MessageChannel();
		this.port = port1;
		Object.assign(globalThis, {
			self: {
				addEventListener(type: string, listener: EventListener) {
					port2.addEventListener(type, listener);
					port2.start();
				},
				postMessage: (message: unknown, transfer: Transferable[]) =>
					port2.postMessage(message, transfer),
			},
		});
		// A file the host imports is missing: the worker stops, as a browser's would.
		import(pathToFileURL(file).href).catch((error: unknown) => {
			for (const listener of this.failed) listener(Object.assign(new Event('error'), { error }));
		});
	}
	addEventListener(type: string, listener: EventListener) {
		if (type === 'error') this.failed.push(listener);
		if (type !== 'message') return;
		this.port.addEventListener('message', listener);
		this.port.start();
	}
	postMessage(message: unknown, transfer: Transferable[]) {
		this.port.postMessage(message, transfer);
	}
	terminate() {
		this.port.close();
	}
}

const projects: TempProject[] = [];

/** Build an app from `files`, then load its page, whose worker runs the host alone. */
async function buildApp<T>(
	files: Record<string, string>,
	options: BuildOptions,
	plugin: OctaneVitePluginOptions = {},
) {
	// Inside the workspace, so the page's call stubs resolve `octane`.
	const project = createTempProject('octane-module-worker-vite', { insideWorkspace: true });
	projects.push(project);
	for (const [file, source] of Object.entries(files)) {
		mkdirSync(dirname(join(project.root, file)), { recursive: true });
		writeFileSync(join(project.root, file), source);
	}
	const dist = join(project.root, 'dist');
	const output = (await build({
		root: project.root,
		configFile: false,
		logLevel: 'silent',
		// A relative base, so the build writes each asset's URL relative to the chunk that uses it.
		base: './',
		plugins: [octane({ hmr: false, ...plugin })],
		build: {
			outDir: dist,
			assetsInlineLimit: 0,
			...options,
			rolldownOptions: { ...options.rolldownOptions, input: join(project.root, 'page.ts') },
		},
	})) as Rolldown.RolldownOutput;
	const file = (test: (chunk: Rolldown.OutputChunk) => boolean) =>
		output.output.find((chunk) => chunk.type === 'chunk' && test(chunk))!.fileName;
	const entry = file((chunk) => chunk.name === 'page');
	const host = file((chunk) => chunk.fileName.startsWith('_octane/worker'));
	const shared = output.output.find((chunk) =>
		chunk.fileName.startsWith('_octane/shared-worker'),
	)?.fileName;
	const data = DATA_WORKER_PATH.slice(1);
	// The worker gets its host alone, at its path in the build, so any file the
	// host would import from beside it is missing.
	const alone = join(project.root, 'alone');
	for (const file of [
		host,
		shared,
		output.output.some((chunk) => chunk.fileName === data) && data,
	]) {
		if (!file) continue;
		mkdirSync(dirname(join(alone, file)), { recursive: true });
		copyFileSync(join(dist, file), join(alone, file));
		aloneHosts.set(join(dist, file), join(alone, file));
	}
	await import(pathToFileURL(join(dist, entry)).href);
	return {
		dist,
		alone,
		entry,
		host,
		shared,
		page: (globalThis as unknown as { page: T }).page,
		code: readFileSync(join(dist, host), 'utf8'),
	};
}

let dist: string;
let alone: string;
let host: string;
let shared: string | undefined;
let page: Page;
const ran: string[] = [];

beforeAll(async () => {
	Object.assign(globalThis, { ran, Worker: AloneWorker });
	({ dist, alone, host, shared, page } = await buildApp<Page>(
		FILES,
		{ minify: false },
		{ dataWorker: 'data-worker.ts' },
	));
});

afterAll(() => {
	for (const name of ['page', 'ran', 'self', 'Worker']) Reflect.deleteProperty(globalThis, name);
	for (const project of projects) project.dispose();
});

it('runs every block the page calls from the one file its worker fetches', async () => {
	expect(await page.math.sum([1, 2])).toBe('[3]');
	expect(await page.math.later()).toBe('loaded later');
	// The page still loads what it shares with the worker.
	expect(page.label('page')).toBe('[page]');
});

it('runs a block’s code on its first call, so a block that throws fails only its calls', async () => {
	expect(await page.math.sum([4])).toBe('[4]');
	// The worker is running, and the broken block's code has not run.
	expect(ran).toEqual(['math']);
	await expect(page.broken.never()).rejects.toThrow('broken block');
	expect(ran).toEqual(['math', 'broken']);
	expect(await page.math.sum([5])).toBe('[5]');
});

it('resolves a block’s relative URLs against the chunk its code was built into', async () => {
	const url = fileURLToPath(await page.math.data());
	expect(readFileSync(join(dist, relative(alone, url)), 'utf8')).toBe('worker data\n');
});

it('runs `module sharedWorker` blocks from a host file of their own', async () => {
	expect(shared).toMatch(/^_octane\/shared-worker-[\w-]{8}\.js$/);
	// Node has no SharedWorker, so the page runs the shared host as its own worker.
	expect([await page.counter.next(), await page.counter.next()]).toEqual([
		'[shared tally 1]',
		'[shared tally 2]',
	]);
	expect(readFileSync(join(dist, host), 'utf8')).not.toContain('shared tally');
	expect(readFileSync(join(dist, shared!), 'utf8')).not.toContain('broken block');
});

it('emits each worker’s code only in its one file', () => {
	const files = readdirSync(dist, { recursive: true, encoding: 'utf8' }).filter(
		(file) =>
			file.endsWith('.js') &&
			![host, shared, DATA_WORKER_PATH.slice(1)].includes(file.replaceAll('\\', '/')),
	);
	for (const file of files) {
		const code = readFileSync(join(dist, file), 'utf8');
		expect(code).not.toContain('broken block');
		expect(code).not.toContain('loaded later');
		expect(code).not.toContain('shared tally');
		for (const owner of ROWS) expect(code).not.toContain(`${owner} rows`);
	}
});

it('runs the data worker built beside it from its own one file', async () => {
	const worker = join(alone, DATA_WORKER_PATH);
	const messages: string[] = [];
	const { self } = globalThis as { self?: unknown };
	Object.assign(globalThis, { self: { postMessage: (message: string) => messages.push(message) } });
	try {
		await import(pathToFileURL(worker).href);
	} finally {
		Object.assign(globalThis, { self });
	}
	expect(messages).toEqual(['[loaded later]']);
});

/**
 * A browser's SharedWorker, which runs the file its page starts it from on this
 * thread, copied alone. Every build here stands for a deploy of one app, so a
 * page joins whichever build's worker runs at its path, with its name.
 */
class AloneSharedWorker {
	static started: string[] = [];
	static running = new Map<string, Promise<EventListener[]>>();
	port: MessagePort;
	constructor(url: string | URL, { name }: WorkerOptions) {
		const path = fileURLToPath(url);
		const at = `${basename(path)} ${name}`;
		let running = AloneSharedWorker.running.get(at);
		if (running === undefined) {
			AloneSharedWorker.started.push(at);
			const connect: EventListener[] = [];
			const addEventListener = (type: string, listener: EventListener) =>
				type === 'connect' && connect.push(listener);
			Object.assign(globalThis, { self: { onconnect: null, addEventListener } });
			running = import(pathToFileURL(aloneHosts.get(path)!).href).then(() => connect);
			AloneSharedWorker.running.set(at, running);
		}
		const { port1, port2 } = new MessageChannel();
		this.port = port1;
		void running.then((connect) => {
			for (const listener of connect)
				listener(Object.assign(new Event('connect'), { ports: [port2] }));
		});
	}
	addEventListener() {}
}

/** `FILES`, whose shared block says `text`, built to serve it from the data worker too. */
const servedApp = (text: string) =>
	buildApp<Page>(
		{
			...FILES,
			'counter.tsrx': `module sharedWorker {
	(globalThis as { ran?: string[] }).ran?.push('${text}');
	let count = 0;
	export function next() {
		return '${text} ' + ++count;
	}
}

import { next } from 'sharedWorker';

export const counter = { next };
`,
			// As a data owner does, it answers every message on each port it hears.
			'data-worker.ts': `(globalThis as { ran?: string[] }).ran?.push('data worker');
self.addEventListener('connect', (event) => {
	const [port] = (event as MessageEvent).ports;
	port!.addEventListener('message', () => port!.postMessage({ t: 'retired' }));
	port!.start();
});
`,
		},
		{ minify: false },
		{ dataWorker: 'data-worker.ts', sharedWorkerHost: 'dataWorker' },
	);

it('serves `module sharedWorker` calls from the data worker, for its own build’s tabs alone', async () => {
	const first = await servedApp('first');
	// A deploy whose block code changed.
	const second = await servedApp('second');
	vi.stubGlobal('SharedWorker', AloneSharedWorker);
	ran.length = 0;
	try {
		expect([await first.page.counter.next(), await first.page.counter.next()]).toEqual([
			'first 1',
			'first 2',
		]);
		// The data worker loads the block on its first call.
		expect(ran).toEqual(['data worker', 'first']);
		// A tab of the new deploy finds the old one's data worker running, which
		// refuses its calls, so its own build's host runs them.
		expect(await second.page.counter.next()).toBe('second 1');
		expect(await first.page.counter.next()).toBe('first 3');
		expect(AloneSharedWorker.started).toEqual([
			'data-worker.js octane-data:5:',
			`${basename(second.shared!)} octane-shared-worker`,
		]);
		expect(ran).toEqual(['data worker', 'first', 'second']);
	} finally {
		vi.unstubAllGlobals();
	}
});

it('needs a data worker to serve `module sharedWorker` calls from', () => {
	expect(() => octane({ sharedWorkerHost: 'dataWorker' })).toThrow(
		"`sharedWorkerHost: 'dataWorker'` needs `dataWorker` or `dataClient`",
	);
	expect(() =>
		octane({ dataWorker: 'data-worker.ts', sharedWorkerHost: 'page' as 'dataWorker' }),
	).toThrow(TypeError);
});

it('runs each file’s own block when files share a name', async () => {
	for (const owner of ROWS) expect(await page.rows[owner]!.owner()).toBe(`${owner} rows`);
});

it('names the file by what it holds, so it can be cached as immutable', async () => {
	// `later.ts` is the worker's alone, so only the file holds its code, which
	// goes into the file after the build has named it.
	const build = (later: string) =>
		buildApp<Page>(
			{
				...FILES,
				'later.ts': `export const later = '${later}';\n`,
				'page.ts': `import { broken } from './broken.tsrx';
import { math } from './math.tsrx';

Object.assign(globalThis, { page: { broken, math } });
`,
			},
			{},
		);
	const first = await build('first');
	expect(first.host).toMatch(/^_octane\/worker-[\w-]{8}\.js$/);
	expect(await first.page.math.later()).toBe('first');

	// The page names the file, so its own name changes too, and a cached page
	// never starts a worker that a deploy removed.
	const second = await build('second');
	expect(second.host).not.toBe(first.host);
	expect(second.entry).not.toBe(first.entry);
	expect(await second.page.math.later()).toBe('second');

	// The same code keeps the names, so a deploy keeps what browsers cached.
	const again = await build('first');
	expect([again.entry, again.host]).toEqual([first.entry, first.host]);
});

// A worker error reaches the page as its name and message, so an error class
// that takes its class's name is how the page tells a block's errors apart.
// Two blocks define the same names, which bundling them together renames.
const namedFile = (owner: string) => `module worker {
	class ValidationError extends Error {
		constructor(message: string) {
			super(message);
			this.name = new.target.name;
		}
	}
	function parseRows(text: string) {
		if (!text.includes(',')) throw new ValidationError('no columns');
		return text.split(',');
	}
	export function parse(text: string) {
		return parseRows(text);
	}
	export function parserName() {
		return parseRows.name;
	}
}

import { parse, parserName } from 'worker';

export const ${owner} = { parse, parserName };
`;

const NAMED_FILES: Record<string, string> = {
	'package.json': JSON.stringify({ type: 'module' }),
	'cells.tsrx': namedFile('cells'),
	'rows.tsrx': namedFile('rows'),
	'page.ts': `import { cells } from './cells.tsrx';
import { rows } from './rows.tsrx';

Object.assign(globalThis, { page: { cells, rows } });
`,
};

interface Named {
	parse(text: string): Promise<string[]>;
	parserName(): Promise<string>;
}

interface NamedPage {
	cells: Named;
	rows: Named;
}

it.each<[string, Rolldown.OutputOptions]>([
	['`keepNames`', { keepNames: true }],
	['`mangle: false`', { minify: { mangle: false } }],
	['`mangle.toplevel: false`', { minify: { mangle: { toplevel: false } } }],
	['`mangle.reserved`', { minify: { mangle: { reserved: ['ValidationError', 'parseRows'] } } }],
])('keeps the names a minified build keeps with %s, in each block', async (_, output) => {
	const { page } = await buildApp<NamedPage>(NAMED_FILES, { rolldownOptions: { output } });
	for (const named of [page.cells, page.rows]) {
		await expect(named.parse('cell')).rejects.toMatchObject({ name: 'ValidationError' });
		expect(await named.parserName()).toBe('parseRows');
	}
});

it('minifies the file with the build’s own options', async () => {
	const { code } = await buildApp<NamedPage>(NAMED_FILES, {
		rolldownOptions: { output: { minify: { mangle: false } } },
	});
	expect(code).toContain('parseRows(text)');
});

it('leaves the file whole when the build’s output isn’t minified', async () => {
	const { code } = await buildApp<NamedPage>(NAMED_FILES, {
		rolldownOptions: { output: { minify: false } },
	});
	expect(code).toContain('function parseRows(text) {');
});

// `keepNames` names back what bundling renames through a helper that defines
// each function's `name`. A minifier can rename the helper, so look for that.
it.each([
	['Rolldown', {}],
	['terser', { minify: 'terser' }],
	['esbuild', { minify: 'esbuild' }],
] as const)('names nothing back in the file when %s kept no names', async (_, options) => {
	const { code } = await buildApp<NamedPage>(NAMED_FILES, options);
	expect(code).not.toMatch(/["'`]name["'`],\s*\{\s*value\b/);
});

it('keeps the names terser keeps, in blocks bundled beside each other', async () => {
	const { page } = await buildApp<NamedPage>(NAMED_FILES, {
		minify: 'terser',
		terserOptions: { keep_fnames: true },
	});
	expect(await page.cells.parserName()).toBe('parseRows');
	expect(await page.rows.parserName()).toBe('parseRows');
});

// Module workers came in Chrome 80, and logical assignment (`??=`) in 85.
it.each([
	['Rolldown', {}],
	['terser', { minify: 'terser' }],
] as const)('minifies the file for the build’s target, with %s', async (_, options) => {
	const { code } = await buildApp<NamedPage>(NAMED_FILES, { ...options, target: 'chrome80' });
	expect(code).not.toMatch(/\?\?=|\|\|=|&&=/);
});
