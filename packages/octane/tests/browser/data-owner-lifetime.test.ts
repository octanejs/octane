import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { expect, it } from 'vitest';
import { launchBrowser } from '../../../../test-utils/playwright-browser.js';
import type * as Data from '../../src/data/index.js';

it('collects discarded browser owners without losing broadcasts to a live replica', async () => {
	const { outputFiles } = await build({
		entryPoints: [fileURLToPath(new URL('../../src/data/index.ts', import.meta.url))],
		bundle: true,
		write: false,
		format: 'iife',
		globalName: 'OctaneData',
		define: { 'process.env.NODE_ENV': '"production"' },
	});
	const browser = await launchBrowser({ headless: true });
	try {
		const page = await browser.newPage();
		await page.route('http://127.0.0.1/', (route) =>
			route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
		);
		await page.goto('http://127.0.0.1/');
		await page.addScriptTag({ content: outputFiles[0].text });
		const state = await page.evaluateHandle(async () => {
			const { createDataOwner, createReplica, createOwnerPort, read } = (
				window as unknown as { OctaneData: typeof Data }
			).OctaneData;
			const channels = new Set<WeakRef<BroadcastChannel>>();
			window.BroadcastChannel = class extends BroadcastChannel {
				readonly ref = new WeakRef(this);
				constructor(name: string) {
					super(name);
					channels.add(this.ref);
				}
				override close() {
					super.close();
					channels.delete(this.ref);
				}
			};
			const backends: WeakRef<object>[] = [];
			for (let id = 0; id < 4; id++) {
				const backend = { id };
				const owner = createDataOwner({
					fence: 'explicit',
					transport: async () => ({ ok: true, value: backend.id }),
				});
				await owner.activate('first');
				backends.push(new WeakRef(backend));
			}
			const count = read({
				name: 'count',
				output: { '~standard': { version: 1, vendor: 'test', validate: () => ({ value: 1 }) } },
			});
			const options = {
				fence: 'explicit' as const,
				contracts: [count],
				transport: async () => ({ ok: true as const, value: 1 }),
			};
			const live = createDataOwner(options);
			await live.activate('first');
			const ports = new MessageChannel();
			live.connect(ports.port1);
			const replica = createReplica(createOwnerPort('first', ports.port2), { contracts: [count] });
			await replica.prefetch(count, undefined);
			return {
				alive: () => backends.filter((ref) => ref.deref()).length,
				openChannels: () => [...channels].filter((ref) => ref.deref()).length,
				current: () => replica.read(count).getSnapshot().value,
				retired: () => replica.retired,
				replace: () => createDataOwner(options).activate('second'),
			};
		});
		const cdp = await page.context().newCDPSession(page);
		await expect
			.poll(
				async () => {
					await cdp.send('HeapProfiler.collectGarbage');
					return state.evaluate((s) => [s.alive(), s.openChannels()]);
				},
				{ timeout: 5000 },
			)
			.toEqual([0, 1]);
		expect(await state.evaluate((s) => s.current())).toBe(1);
		await state.evaluate((s) => s.replace());
		await expect.poll(() => state.evaluate((s) => s.retired())).toBe(true);
	} finally {
		await browser.close();
	}
});
