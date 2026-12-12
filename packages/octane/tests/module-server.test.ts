import { describe, expect, it, vi } from 'vitest';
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
// shared reference back.
const seededSource = (call: string) => `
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

const id = '/src/App.tsrx';

describe('module server', () => {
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

	it.each([
		['a prerendered page', prerender, 'tally(props.words)', 2n ** 64n],
		['a streamed boundary', collectReadableStream, 'tally(props.words)', 2n ** 64n],
		[
			'a chained call',
			prerender,
			'tally(props.words).then(row => ({ ...row, big: row.big + 1n })).then(row => row)',
			2n ** 64n + 1n,
		],
	] as const)(
		'hydrates %s with the server function’s results, without calling the server',
		async (_name, render, call, big) => {
			const source = seededSource(call);
			const server = loadCompiledFixtureSource<Seeded>(source, {
				id,
				mode: 'server',
				compileOptions: { hmr: false, dev: false },
			});
			const client = loadCompiledFixtureSource<Seeded>(source, {
				id,
				mode: 'client',
				compileOptions: { hmr: false, dev: process.env.OCTANE_TEST_COMPILE_MODE !== 'prod' },
				runtimeModules: { 'octane/internal/server-rpc': serverRpc },
			});
			const props = { words: ['a', 'b', 'a'] };
			const text = `a=2,b=1 0 ${big} 2 true`;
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
