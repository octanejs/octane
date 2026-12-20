import { fileURLToPath } from 'node:url';
import { build, type Rolldown } from 'vite';
import { expect, it } from 'vitest';
import { launchBrowser } from '../../../../test-utils/playwright-browser.js';
import type * as Data from '../../src/data/index.js';

// Terser inlines helpers into their callers, so a channel's handler can end up
// sharing a scope with the owner it must not keep alive.
it.each([false, 'terser'] as const)('keeps only live owners (minify: %s)', async (minify) => {
	const [{ output }] = (await build({
		configFile: false,
		logLevel: 'silent',
		define: { 'process.env.NODE_ENV': '"production"' },
		build: {
			write: false,
			minify,
			lib: {
				entry: fileURLToPath(new URL('../../src/data/index.ts', import.meta.url)),
				formats: ['iife'],
				name: 'OctaneData',
			},
		},
	})) as Rolldown.RolldownOutput[];
	const browser = await launchBrowser({ headless: true });
	try {
		const page = await browser.newPage();
		await page.route('http://127.0.0.1/', (route) =>
			route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
		);
		await page.goto('http://127.0.0.1/');
		await page.addScriptTag({ content: output[0].code });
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
