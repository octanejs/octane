import { afterEach, describe, expect, it, vi } from 'vitest';
import { __setServerCallContextSource } from 'octane/internal/server';
import { prerender } from 'octane/static';
import { flushSync, hydrateRoot, type Root } from '../src/index.js';
import * as serverRpc from '../src/internal/server-rpc.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';
import {
	activateStreamedMarkup,
	collectReadableStream,
	resetStreamRuntimeGlobals,
} from './_server-stream.js';

// A browser call reads a server function's result as devalue, which JSON
// cannot carry: hydration must get the server's Map, Date, BigInt, Set and
// shared reference back. `call` is the expression that `use()` reads.
const source = (call: string) => `
module server {
	export async function tally(words: string[]) {
		// A later task, so a streamed render sends the boundary after its fallback.
		await new Promise((resolve) => setTimeout(resolve, 0));
		const counts = new Map<string, number>();
		for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
		const list = { words };
		return { counts, at: new Date(0), big: 2n ** 64n, unique: new Set(words), list, same: list };
	}
}

import { use } from 'octane';
import { tally } from 'server';

function Tally(props: { words: string[] }) @{
	const { counts, at, big, unique, list, same } = use(${call});
	<p>{[...counts].map(([word, n]) => word + '=' + n).join(',') + ' ' + at.getTime() + ' ' + big + ' ' + unique.size + ' ' + (list === same)}</p>
}

export function App(props: { words: string[] }) @{
	<section>
		@try {
			<Tally words={props.words} />
		} @pending {
			<p>{'loading'}</p>
		}
	</section>
}
`;

type Seeded = { App: (props: { words: string[] }) => unknown };

// An export that takes a ServerCallContext answers a browser call through the
// streamed protocol, which carries only plain data.
const contextSource = (result: string, render: string) => `
module server {
	import type { ServerCallContext } from 'octane/server';

	export async function load(call: ServerCallContext) {
		return ${result};
	}
}

import { use } from 'octane';
import { load } from 'server';

export function Load() @{
	const value = use(load());
	<p>{${render}}</p>
}
`;

const id = '/src/App.tsrx';

/** Run in-process calls to context-taking exports under one request. */
function serveRequest() {
	const request = new Request('https://octane.test/');
	__setServerCallContextSource({
		getStore: () => ({
			invoke: (_target, options, execute) =>
				execute({ request, signal: options.signal ?? request.signal, viewer: null }),
		}),
	});
}

describe('module server', () => {
	afterEach(() => __setServerCallContextSource({ getStore: () => undefined }));

	it('names the server function whose result server rendering cannot seed', async () => {
		const server = loadCompiledFixtureSource<{ Fail: () => unknown }>(
			`
module server {
	class Row {
		id = 1;
	}
	export async function load() {
		return new Row();
	}
}

import { use } from 'octane';
import { load } from 'server';

export function Fail() @{
	const row = use(load());
	<p>{String(row.id)}</p>
}
`,
			{ id, mode: 'server' },
		);
		// A browser call could not read this result either.
		await expect(prerender(server.Fail)).rejects.toThrow(
			'Server function `load` returned a value server rendering cannot seed for hydration',
		);
	});

	it('still renders a value derived from a call that devalue cannot encode', async () => {
		const server = loadCompiledFixtureSource<{ Derived: () => unknown }>(
			`
module server {
	export async function load() {
		return { id: 1 };
	}
}

import { use } from 'octane';
import { load } from 'server';

class Row {
	id: number;
	constructor(data: { id: number }) {
		this.id = data.id;
	}
}

export function Derived() @{
	const row = use(load().then((data) => new Row(data)));
	<p>{String(row.id)}</p>
}
`,
			{ id, mode: 'server' },
		);
		// The page computes a derived value itself, so no browser call fails on it.
		expect((await prerender(server.Derived)).html).toContain('<p>1</p>');
	});

	// A browser call cannot receive a BigInt or a Map, and a stream it reads
	// cannot be seeded.
	it.each([
		['a BigInt', '2n ** 64n', 'String(value)'],
		['a Map', "new Map([['a', 1]])", 'String(value.size)'],
		['a stream', '(async function* () { yield 1; })()', 'typeof value'],
	])(
		'names the context-taking server function whose result, %s, hydration cannot get back',
		async (_name, result, render) => {
			serveRequest();
			const server = loadCompiledFixtureSource<{ Load: () => unknown }>(
				contextSource(result, render),
				{ id, mode: 'server' },
			);
			await expect(prerender(server.Load)).rejects.toThrow(
				'Server function `load` returned a value server rendering cannot seed for hydration',
			);
		},
	);

	it('hydrates a context-taking server function’s plain data, without calling the server', async () => {
		serveRequest();
		const page = contextSource(
			"{ name: 'a', missing: undefined, list: [1, 2] }",
			"value.name + ' ' + ('missing' in value) + ' ' + value.list.join('.')",
		);
		const server = loadCompiledFixtureSource<{ Load: () => unknown }>(page, {
			id,
			mode: 'server',
			compileOptions: { hmr: false, dev: false },
		});
		const client = loadCompiledFixtureSource<{ Load: () => unknown }>(page, {
			id,
			mode: 'client',
			compileOptions: { hmr: false, dev: process.env.OCTANE_TEST_COMPILE_MODE !== 'prod' },
			runtimeModules: { 'octane/internal/server-rpc': serverRpc },
		});
		const container = document.createElement('div');
		container.innerHTML = (await prerender(server.Load)).html;
		document.body.appendChild(container);
		const paragraph = container.querySelector('p')!;
		expect(paragraph.textContent).toBe('a true 1.2');
		const fetches: unknown[] = [];
		vi.stubGlobal('fetch', (...args: unknown[]) => {
			fetches.push(args);
			return new Promise(() => {});
		});
		let root: Root | undefined;
		try {
			root = hydrateRoot(container, client.Load);
			flushSync(() => {});
			expect(container.querySelector('p')).toBe(paragraph);
			expect(paragraph.textContent).toBe('a true 1.2');
			expect(fetches).toEqual([]);
		} finally {
			root?.unmount();
			container.remove();
			vi.unstubAllGlobals();
		}
	});

	const prerendered = (App: Seeded['App'], props: object) => prerender(App, props);
	it.each([
		['a prerendered page', prerendered, 'tally(props.words)'],
		['a resolved call', prerendered, 'Promise.resolve(tally(props.words))'],
		[
			'a resolved derived call',
			prerendered,
			'Promise.resolve(tally(props.words).then((result) => ({ ...result })))',
		],
		[
			'a streamed boundary',
			(App: Seeded['App'], props: object) => collectReadableStream(App, props),
			'tally(props.words)',
		],
		// A promise derived from the call must seed its value intact too.
		[
			'a call wrapped before use()',
			prerendered,
			'tally(props.words).then((result) => ({ ...result }))',
		],
	])(
		'hydrates %s with the server function’s results, without calling the server',
		async (_name, render, call) => {
			const server = loadCompiledFixtureSource<Seeded>(source(call), {
				id,
				mode: 'server',
				compileOptions: { hmr: false, dev: false },
			});
			const client = loadCompiledFixtureSource<Seeded>(source(call), {
				id,
				mode: 'client',
				compileOptions: { hmr: false, dev: process.env.OCTANE_TEST_COMPILE_MODE !== 'prod' },
				runtimeModules: { 'octane/internal/server-rpc': serverRpc },
			});
			const props = { words: ['a', 'b', 'a'] };
			const text = 'a=2,b=1 0 18446744073709551616 2 true';
			const container = document.createElement('div');
			container.innerHTML = (await render(server.App, props)).html;
			document.body.appendChild(container);
			activateStreamedMarkup(container);
			const paragraph = container.querySelector('p')!;
			expect(paragraph.textContent).toBe(text);
			const fetches: unknown[] = [];
			vi.stubGlobal('fetch', (...args: unknown[]) => {
				fetches.push(args);
				return new Promise(() => {});
			});
			let root: Root | undefined;
			try {
				root = hydrateRoot(container, client.App, props);
				flushSync(() => {});
				expect(container.querySelector('p')).toBe(paragraph);
				expect(paragraph.textContent).toBe(text);
				expect(fetches).toEqual([]);
			} finally {
				root?.unmount();
				container.remove();
				vi.unstubAllGlobals();
				resetStreamRuntimeGlobals();
			}
		},
	);
});
