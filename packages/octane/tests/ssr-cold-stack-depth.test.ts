// @vitest-environment node

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOctaneCompiler } from '../src/compiler/bundler.js';

// Server rendering recurses once per component, so nesting depth is bounded by
// the JavaScript stack. A process's first render runs in the interpreter, whose
// frames are the largest, so these renders run in a fresh Node process with
// Node's default stack size. In this worker, earlier renders would warm the JIT
// and let an oversized frame pass. Each depth sits under its shape's cold limit
// by enough to absorb V8 frame-layout drift, and fails if a change keeps one
// more frame on the stack for each nesting level.
const SHAPES = [
	['returned', 'a component returning its child', 2_000],
	['branch', 'an @if arm', 1_000],
	['list', 'an @for row', 850],
	['element', 'a createElement component', 1_000],
] as const;
const STACK_SIZE_KB = 984;

const packageRoot = resolve(import.meta.dirname, '..');
const fixture = resolve(import.meta.dirname, '_fixtures/ssr-deep-trees.tsrx');
const production = process.env['OCTANE_TEST_COMPILE_MODE'] === 'prod';
const scratch = mkdtempSync(join(tmpdir(), 'octane-ssr-depth-'));
const outfile = join(scratch, 'render.mjs');

const ENTRY = `
import { Writable } from 'node:stream';
import { createElement, renderToPipeableStream, renderToString } from 'octane/server';
import { BranchTree, ListTree, ReturnedTree } from 'fixture:deep-trees';

function ElementTree({ depth }) {
	return depth === 0
		? createElement('span', { id: 'deep-leaf' }, 'done')
		: createElement(ElementTree, { depth: depth - 1 });
}

const shapes = { returned: ReturnedTree, branch: BranchTree, list: ListTree, element: ElementTree };
const [shape, depth, transport] = process.argv.slice(2);
const Page = () => createElement('main', null, createElement(shapes[shape], { depth: Number(depth) }));

function render() {
	return new Promise((resolveHtml, reject) => {
		if (transport === 'string') return resolveHtml(renderToString(Page).html);
		let html = '';
		const stream = renderToPipeableStream(Page, undefined, { onShellError: reject, onError() {} });
		stream.pipe(
			new Writable({
				write(chunk, _encoding, next) {
					html += chunk;
					next();
				},
				final(done) {
					done();
					resolveHtml(html);
				},
			}),
		);
	});
}

render().then(
	(html) => process.stdout.write(JSON.stringify({ leaf: html.includes('<span id="deep-leaf">done</span>') })),
	(error) =>
		process.stdout.write(
			JSON.stringify({
				error: { name: error.name, message: error.message, cause: error.cause?.message ?? null },
			}),
		),
);
`;

beforeAll(async () => {
	const compiled = createOctaneCompiler({
		root: packageRoot,
		hmr: false,
		dev: !production,
	}).transform(readFileSync(fixture, 'utf8'), fixture, { environment: 'server' })!.code;
	await build({
		stdin: { contents: ENTRY, loader: 'js', resolveDir: packageRoot, sourcefile: 'render.mjs' },
		outfile,
		bundle: true,
		format: 'esm',
		platform: 'node',
		logLevel: 'silent',
		define: {
			'process.env.NODE_ENV': JSON.stringify(production ? 'production' : 'development'),
			__OCTANE_PROFILE_ENABLED__: 'false',
		},
		plugins: [
			{
				name: 'deep-trees-fixture',
				setup(bundler) {
					bundler.onResolve({ filter: /^fixture:deep-trees$/ }, () => ({
						path: fixture,
						namespace: 'fixture',
					}));
					bundler.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
						contents: compiled,
						loader: 'js',
						resolveDir: packageRoot,
					}));
				},
			},
		],
	});
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function renderInFreshProcess(shape: string, depth: number, transport: 'string' | 'stream') {
	const result = spawnSync(
		process.execPath,
		[`--stack-size=${STACK_SIZE_KB}`, outfile, shape, String(depth), transport],
		{ encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' },
	);
	expect(result.error, result.stderr).toBeUndefined();
	expect(result.status, result.stderr).toBe(0);
	return JSON.parse(result.stdout) as {
		leaf?: boolean;
		error?: { name: string; message: string; cause: string | null };
	};
}

describe('server render depth in a fresh process', () => {
	// Per ReactDOMFizzServer-test.js "can recover from very deep trees to avoid
	// stack overflow". OCTANE DIVERGENCE: React resumes an overflowing subtree
	// from a fresh stack; Octane renders this depth directly and reports deeper
	// trees (see docs/differences-from-react.md).
	describe.each(['string', 'stream'] as const)('%s transport', (transport) => {
		it.each(SHAPES)('nests %s (%s) %i levels deep', (shape, _label, depth) => {
			expect(renderInFreshProcess(shape, depth, transport)).toEqual({ leaf: true });
		});

		it.each(SHAPES)(
			'reports the depth where %s (%s) exhausts the stack',
			(shape, _label, depth) => {
				const { error } = renderInFreshProcess(shape, 100_000, transport);
				expect(error?.name).toBe('RangeError');
				expect(error?.cause).toBe('Maximum call stack size exceeded');
				// Production messages carry the depth as the decoder URL's argument.
				const reported = Number(
					error?.message.match(
						production
							? /^Minified Octane error #378;.*args\[\]=(\d+)/
							: /a component (\d+) levels deep/,
					)?.[1],
				);
				// The overflow lands past the depth this shape renders, well short of
				// the tree's full depth.
				expect(reported).toBeGreaterThan(depth);
				expect(reported).toBeLessThan(100_000);
			},
		);
	});
});
