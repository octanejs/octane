import { describe, expect, it, vi } from 'vitest';
import { renderToString } from 'octane/server';
import { act, hydrateRoot } from '../../src/index.js';
import { compile } from 'octane/compiler';
import { evaluateCompiledFixtureCode } from '../_server-fixture.js';

const file = '/src/Page.tsrx';
const source = `
module server {
	import { save } from './database';
	export async function like(id: string) { return save(id); }
	export async function share(id: string) { return save('share-' + id); }
}
module worker {
	export function rank(ids: string[]) { return ids.length * 1000; }
}

import { Hydrate } from 'octane';
import { load } from 'octane/hydration';
import { like, share as send } from 'server';
import { rank } from 'worker';

function Like({ id }: { id: string }) @{
	<button data-like onClick={() => like(id)}>Like</button>
}

export function App({ id }: { id: string }) @{
	<main>
		<button data-page onClick={() => like('page')}>Page</button>
		<Hydrate when={load()}>
			<Like id={id} />
			<button data-share onClick={() => send(id)}>Share</button>
			<Hydrate when={load()}>
				<button data-rank onClick={() => rank([id])}>Rank</button>
			</Hydrate>
		</Hydrate>
	</main>
}
`;

describe('a split <Hydrate> that calls the functions of its own file’s module blocks', () => {
	it.each([true, false])('sends the same calls as the page itself (dev: %s)', async (dev) => {
		const serverRpc = vi.fn(async () => null);
		const workerCall = vi.fn(async () => null);
		const files: Record<string, string> = {};
		const load = (query: string, modules = {}) => {
			files[query] = compile(source, file + query, { mode: 'client', dev, hmr: false }).code;
			return evaluateCompiledFixtureCode<any>(files[query], file, 'client', {
				'octane/internal/server-rpc': {
					__serverRpc: serverRpc,
					__serverRpcPreload() {},
					__serverRpcSeeds() {},
				},
				'octane/internal/worker-rpc': { __workerCall: workerCall },
				'./Page.tsrx?octane-worker-url': { default: '/Page.worker.js' },
				...modules,
			});
		};
		const { App } = load('', {
			'./Page.tsrx?octane-hydrate=0': load('?octane-hydrate=0', {
				'./Page.tsrx?octane-hydrate=0.0': load('?octane-hydrate=0.0'),
			}),
		});
		const server = evaluateCompiledFixtureCode<any>(
			compile(source, file, { mode: 'server', dev, hmr: false }).code,
			file,
			'server',
			{ './database': { save() {} } },
		);
		const container = document.createElement('div');
		container.innerHTML = renderToString(server.App, { id: 'a' }).html;
		document.body.append(container);
		const buttons = [...container.querySelectorAll('button')];
		let root!: ReturnType<typeof hydrateRoot>;
		await act(async () => {
			root = hydrateRoot(container, App, { id: 'a' });
		});
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(container.querySelector('[data-octane-hydrate-when]')).toBeNull();
		});
		expect([...container.querySelectorAll('button')]).toEqual(buttons);
		for (const button of buttons) await act(async () => button.click());

		const [[like], [sameLike], [share]] = serverRpc.mock.calls as unknown as [string][];
		expect(serverRpc.mock.calls).toEqual([
			[like, ['page']],
			[like, ['a']],
			[share, ['a']],
		]);
		expect(sameLike).toBe(like);
		expect(share).not.toBe(like);
		expect(workerCall.mock.calls).toEqual([['/Page.worker.js', 'rank', [['a']]]]);
		// The blocks' own code and imports stay out of every browser file.
		for (const code of Object.values(files)) expect(code).not.toMatch(/database|share-|1000|1e3/);
		// Only the nested part's file starts the worker.
		expect(Object.entries(files).filter(([, code]) => code.includes('octane-worker-url'))).toEqual([
			['?octane-hydrate=0.0', files['?octane-hydrate=0.0']],
		]);
		root.unmount();
		container.remove();
	});
});
