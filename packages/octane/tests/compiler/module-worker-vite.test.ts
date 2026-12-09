// @vitest-environment node

/**
 * A Vite build's `module worker` host: the page's worker fetches one file,
 * which holds every block the page calls, and still runs each block's code on
 * its first call, so a block that throws while loading fails only its calls.
 */
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, type Rolldown } from 'vite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { octane } from '../../src/compiler/vite.js';
import { WORKER_HOST_PATH } from '../../src/worker-path.js';
import { createTempProject, type TempProject } from '../_temp-project.js';

const FILES: Record<string, string> = {
	'package.json': JSON.stringify({ type: 'module' }),
	// `label.ts` is shared with the page, and `later.ts` and `data.txt` are the worker's alone.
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
	'data.txt': 'worker data\n',
	'label.ts': 'export const label = (text: string) => `[${text}]`;\n',
	'later.ts': "export const later = 'loaded later';\n",
	'page.ts': `import { broken } from './broken.tsrx';
import { label } from './label.ts';
import { math } from './math.tsrx';

Object.assign(globalThis, { page: { broken, label, math } });
`,
};

interface Page {
	broken: { never(): Promise<number> };
	label(text: string): string;
	math: {
		data(): Promise<string>;
		later(): Promise<string>;
		sum(values: number[]): Promise<string>;
	};
}

/** A worker that runs `file`, and nothing beside it, on this thread. */
function workerRunning(file: string) {
	return class {
		port: MessagePort;
		failed: EventListener[] = [];
		constructor() {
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
	};
}

let project: TempProject;
let dist: string;
let alone: string;
let page: Page;
const ran: string[] = [];

beforeAll(async () => {
	// Inside the workspace, so the page's call stubs resolve `octane`.
	project = createTempProject('octane-module-worker-vite', { insideWorkspace: true });
	for (const [file, source] of Object.entries(FILES)) {
		writeFileSync(join(project.root, file), source);
	}
	dist = join(project.root, 'dist');
	const output = (await build({
		root: project.root,
		configFile: false,
		logLevel: 'silent',
		// A relative base, so the build writes each asset's URL relative to the chunk that uses it.
		base: './',
		plugins: [octane({ hmr: false })],
		build: {
			outDir: dist,
			minify: false,
			assetsInlineLimit: 0,
			rolldownOptions: { input: join(project.root, 'page.ts') },
		},
	})) as Rolldown.RolldownOutput;
	const entry = output.output.find((chunk) => chunk.type === 'chunk' && chunk.name === 'page');
	// The worker gets the host alone, at its path in the build, so any file the
	// host would import from beside it is missing.
	alone = join(project.root, 'alone');
	const host = join(alone, WORKER_HOST_PATH);
	mkdirSync(dirname(host), { recursive: true });
	copyFileSync(join(dist, WORKER_HOST_PATH), host);
	Object.assign(globalThis, { ran, Worker: workerRunning(host) });
	await import(pathToFileURL(join(dist, entry!.fileName)).href);
	page = (globalThis as unknown as { page: Page }).page;
});

afterAll(() => {
	for (const name of ['page', 'ran', 'self', 'Worker']) Reflect.deleteProperty(globalThis, name);
	project?.dispose();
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

it('emits the worker’s code only in its one file', () => {
	const files = readdirSync(dist, { recursive: true, encoding: 'utf8' }).filter(
		(file) => file.endsWith('.js') && `/${file.replaceAll('\\', '/')}` !== WORKER_HOST_PATH,
	);
	for (const file of files) {
		const code = readFileSync(join(dist, file), 'utf8');
		expect(code).not.toContain('broken block');
		expect(code).not.toContain('loaded later');
	}
});
