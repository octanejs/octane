/** @jsxImportSource octane */
/**
 * `octane/data/octane`, and one store shared across a ReactCompat boundary:
 * an Octane page and a React island show the same value, the same pending
 * edit and the same rollback, because the store owns them.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act as octaneAct, flushSync } from 'octane';
import { drainPassiveEffects } from 'octane/internal/client';
import {
	createDataOwner,
	createDataStore,
	createReplica,
	memoryStorage,
	type FeedFrame,
	type Transport,
} from '../../src/data/index.js';
import { mount } from '../_helpers.js';
import { createServer, setDone, todos } from '../_data-todos.js';
import { DataPage, SharedTitles } from './data.tsrx';
import { PagesPage } from './data-pages.tsrx';
import { FeedPage } from './data-feed.tsrx';

const environment = globalThis as typeof globalThis & {
	IS_REACT_ACT_ENVIRONMENT?: boolean | undefined;
};
const originalActEnvironment = environment.IS_REACT_ACT_ENVIRONMENT;
const dispose: (() => void)[] = [];

beforeAll(() => {
	environment.IS_REACT_ACT_ENVIRONMENT = true;
});
afterAll(() => {
	environment.IS_REACT_ACT_ENVIRONMENT = originalActEnvironment;
});
afterEach(async () => {
	await run(() => {
		for (const cleanup of dispose.splice(0)) cleanup();
	});
});

async function run(action: () => void | Promise<unknown>) {
	await octaneAct(async () => {
		await React.act(async () => {
			await action();
			flushSync(() => {});
			drainPassiveEffects();
		});
		flushSync(() => {});
		drainPassiveEffects();
	});
}

const settle = () => run(() => new Promise((resolve) => setTimeout(resolve, 0)));

/** A transport whose writes wait for `release`, so the pending state can be observed. */
function heldWrites(server: ReturnType<typeof createServer>) {
	const held: Array<() => void> = [];
	const transport: Transport = async (request, signal) => {
		if (request.kind === 'write') await new Promise<void>((resolve) => held.push(resolve));
		return server.transport(request, signal);
	};
	return { transport, release: () => held.splice(0).forEach((resolve) => resolve()) };
}

function setup(island: boolean, transport?: Transport) {
	const server = createServer();
	const store = createDataStore({ transport: transport ?? server.transport });
	let mounted!: ReturnType<typeof mount>;
	return {
		server,
		async mount() {
			await run(() => {
				mounted = mount(DataPage, { store, island });
				dispose.push(() => mounted.unmount());
			});
			await settle();
			return mounted.container;
		},
	};
}

const text = (container: Element, selector: string) =>
	container.querySelector(selector)?.textContent;

describe('octane/data/octane', () => {
	it('suspends until the first value, then renders it with one load', async () => {
		const page = setup(false);
		const container = await page.mount();

		expect(text(container, 'li span')).toBe('Tides');
		expect(text(container, '[data-octane-done]')).toBe('0');
		expect(page.server.log).toEqual(['list']);
	});

	it('shows @pending while the first load is in flight', async () => {
		const server = createServer();
		let release!: () => void;
		const page = setup(false, async (request, signal) => {
			await new Promise<void>((resolve) => (release = resolve));
			return server.transport(request, signal);
		});
		const container = await page.mount();
		expect(container.querySelector('p')?.textContent).toBe('Octane loading');
		expect(container.querySelector('ul')).toBeNull();

		await run(release);
		await settle();
		expect(text(container, 'li span')).toBe('Tides');
	});

	it('stays pending after a persistent cache miss until the load replies', async () => {
		const server = createServer();
		const reply = Promise.withResolvers<void>();
		const requested = vi.fn();
		const store = createDataStore({
			transport: async (request, signal) => {
				requested();
				await reply.promise;
				return server.transport(request, signal);
			},
			persist: {
				storage: memoryStorage(),
				partition: 'ada',
				key: 'a session secret of at least sixteen bytes',
			},
		});
		let mounted!: ReturnType<typeof mount>;
		await run(() => {
			mounted = mount(DataPage, { store, island: false });
			dispose.push(() => mounted.unmount());
		});
		// The load starts only after the cache answers.
		await vi.waitFor(async () => {
			await settle();
			expect(requested).toHaveBeenCalled();
		});
		await settle();
		expect(text(mounted.container, 'p')).toBe('Octane loading');

		await run(() => reply.resolve());
		await vi.waitFor(async () => {
			await settle();
			expect(text(mounted.container, 'li span')).toBe('Tides');
		});
	});

	it('shows a failed first load in @catch', async () => {
		const page = setup(false, () => Promise.reject(new Error('offline')));
		const container = await page.mount();

		expect(text(container, '[data-octane-error]')).toBe('offline');
	});

	it.each(['dispose', 'retire'] as const)(
		'stays pending when its store ends during the first load (%s)',
		async (end) => {
			const store = createDataStore({
				transport: (_, signal) =>
					new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
			});
			let mounted!: ReturnType<typeof mount>;
			await run(() => {
				mounted = mount(DataPage, { store, island: false });
				dispose.push(() => mounted.unmount());
			});
			await settle();

			await run(() => store[end]());
			await settle();
			expect(text(mounted.container, 'p')).toBe('Octane loading');
		},
	);
});

describe('octane/data/octane writes in a transition', () => {
	it('shows the edit at once and keeps the transition pending until the write settles', async () => {
		const server = createServer();
		const writes = heldWrites(server);
		const page = setup(false, writes.transport);
		const container = await page.mount();
		expect(text(container, '[data-transition-toggle]')).toBe('Idle');

		// Outside act: urgent work flushes in a microtask, transition work waits for a task.
		container.querySelector<HTMLButtonElement>('[data-transition-toggle]')!.click();
		for (let turn = 0; turn < 5; turn++) await Promise.resolve();
		// The optimistic edit is urgent, as useOptimistic's is: the transition does not hold it.
		expect(text(container, '[data-octane-done]')).toBe('1');
		expect(text(container, '[data-octane-toggle]')).toBe('Mark active');
		await run(() => {});
		expect(text(container, '[data-transition-toggle]')).toBe('Saving');

		await run(writes.release);
		await settle();
		expect(text(container, '[data-transition-toggle]')).toBe('Idle');
		expect(text(container, '[data-octane-done]')).toBe('1');
	});
});

describe('one store across a ReactCompat boundary', () => {
	const titles = (container: Element) =>
		Array.from(container.querySelectorAll('output'), (output) => output.textContent);

	it('shows pending, a failed refresh and recovery in both paused readers without a provider', async () => {
		const transport = vi.fn(createServer().transport).mockRejectedValueOnce(new Error('offline'));
		const store = createDataStore({ transport });
		const handle = store.read(todos);
		let mounted!: ReturnType<typeof mount>;
		await run(() => {
			mounted = mount(SharedTitles, { store, active: null });
			dispose.push(() => mounted.unmount());
		});
		expect(titles(mounted.container)).toEqual(['pending', 'pending']);
		expect(transport).not.toHaveBeenCalled();

		await run(() => handle.refresh());
		expect(titles(mounted.container)).toEqual(['offline', 'offline']);
		await run(() => handle.refresh());
		expect(titles(mounted.container)).toEqual(['Tides', 'Tides']);
		await run(() => store.retire());
		expect(titles(mounted.container)).toEqual(['pending', 'pending']);
	});

	it.each(['Octane', 'React'] as const)(
		'shows a cached title in both renderers while paused and refreshes both when %s resumes',
		async (active) => {
			const server = createServer();
			const store = createDataStore({ transport: server.transport });
			await store.publish(todos, undefined, [{ id: 'a', title: 'Saved', done: false }]);
			store.invalidate(['todo']);
			let mounted!: ReturnType<typeof mount>;
			await run(() => {
				mounted = mount(SharedTitles, { store, active: null });
				dispose.push(() => mounted.unmount());
			});
			expect(titles(mounted.container)).toEqual(['Saved', 'Saved']);
			expect(server.log).toEqual([]);

			await run(() => mounted.update(SharedTitles, { store, active }));
			await settle();
			expect(titles(mounted.container)).toEqual(['Tides', 'Tides']);
			expect(server.log).toEqual(['list']);
		},
	);

	it('shares one load between the Octane page and the React island', async () => {
		const page = setup(true);
		const container = await page.mount();

		expect(text(container, '[data-octane-done]')).toBe('0');
		expect(text(container, '[data-react-done]')).toBe('0');
		expect(text(container, '[data-react-toggle]')).toBe('Complete');
		expect(page.server.log).toEqual(['list']);
	});

	it.each([
		['Octane', '[data-octane-toggle]'],
		['React', '[data-react-toggle]'],
	])('shows an edit from %s in both renderers before the reply', async (_, toggle) => {
		const server = createServer();
		const writes = heldWrites(server);
		const page = setup(true, writes.transport);
		const container = await page.mount();

		await run(() => container.querySelector<HTMLButtonElement>(toggle)!.click());
		expect(text(container, '[data-octane-done]')).toBe('1');
		expect(text(container, '[data-react-done]')).toBe('1');
		expect(text(container, '[data-octane-toggle]')).toBe('Mark active');
		expect(text(container, '[data-react-toggle]')).toBe('Mark active');

		await run(writes.release);
		await settle();
		expect(text(container, '[data-octane-done]')).toBe('1');
		expect(text(container, '[data-react-done]')).toBe('1');
	});

	it('rolls a refused edit back in both renderers', async () => {
		const server = createServer();
		const writes = heldWrites(server);
		const page = setup(true, writes.transport);
		const container = await page.mount();

		await run(() => container.querySelector<HTMLButtonElement>('[data-react-toggle]')!.click());
		expect(text(container, '[data-octane-done]')).toBe('1');

		// The row is deleted on the server before the write arrives, so it is refused.
		server.rows.length = 0;
		await run(writes.release);
		await settle();
		expect(text(container, '[data-octane-done]')).toBe('0');
		expect(text(container, '[data-react-done]')).toBe('0');
		expect(text(container, 'li span')).toBe('Tides');
	});
});

describe('usePages', () => {
	it('pages one list in an Octane page and its React island, which grow together', async () => {
		const server = createServer();
		server.rows.push(
			{ id: 'b', title: 'Kelp', done: false },
			{ id: 'c', title: 'Moss', done: false },
			{ id: 'd', title: 'Reef', done: false },
		);
		const store = createDataStore({ transport: server.transport });
		let mounted!: ReturnType<typeof mount>;
		await run(() => {
			mounted = mount(PagesPage, { store });
			dispose.push(() => mounted.unmount());
		});
		await settle();
		const shown = (renderer: string) =>
			[...mounted.container.querySelectorAll(`[data-${renderer}-pages] li`)].map(
				(item) => item.textContent,
			);
		const more = (renderer: string) =>
			mounted.container.querySelector<HTMLButtonElement>(`[data-${renderer}-pages] button`);
		expect(shown('octane')).toEqual(['Kelp', 'Moss']);
		expect(shown('react')).toEqual(['Kelp', 'Moss']);

		// Both renderers page the same list, so loading more in one grows both.
		await run(() => more('octane')!.click());
		await settle();
		expect(shown('octane')).toEqual(['Kelp', 'Moss', 'Reef', 'Tides']);
		expect(shown('react')).toEqual(['Kelp', 'Moss', 'Reef', 'Tides']);
		expect(more('octane')).toBeNull();
		expect(more('react')).toBeNull();
	});
});

describe('useFeed', () => {
	it('keeps an Octane page and its React island current over one connection, closed on unmount', async () => {
		const server = createServer();
		const connections: Array<{ signal: AbortSignal; send(frame: FeedFrame): void }> = [];
		const store = createDataStore({
			transport: server.transport,
			listen: (_request, signal) => ({
				async *[Symbol.asyncIterator]() {
					const queue: FeedFrame[] = [];
					let wake = () => {};
					connections.push({ signal, send: (frame) => (queue.push(frame), wake()) });
					while (!signal.aborted) {
						if (queue.length > 0) yield queue.shift()!;
						else await new Promise<void>((resolve) => (wake = resolve));
					}
				},
			}),
		});
		let mounted!: ReturnType<typeof mount>;
		await run(() => {
			mounted = mount(FeedPage, { store, island: true });
		});
		await settle();
		const shown = (renderer: string) =>
			[...mounted.container.querySelectorAll(`[data-${renderer}-feed] p`)].map(
				(item) => item.textContent,
			);
		const status = (renderer: string) =>
			mounted.container
				.querySelector(`[data-${renderer}-feed]`)
				?.getAttribute(`data-${renderer}-feed`);
		expect(connections).toHaveLength(1);
		expect(status('octane')).toBe('connecting');

		await run(() => connections[0]!.send({ event: { id: 'a', title: 'Atoll', done: false } }));
		await settle();
		expect(shown('octane')).toEqual(['Atoll']);
		expect(shown('react')).toEqual(['Atoll']);
		expect(status('octane')).toBe('live');
		expect(status('react')).toBe('live');
		expect(server.log).toEqual(['list']);

		await run(() => mounted.unmount());
		expect(connections[0]!.signal.aborted).toBe(true);
	});
});

describe('replicas of one owner', () => {
	it('shows an edit made in one tab in another tab, in Octane and in its React island', async () => {
		const server = createServer();
		let release!: () => void;
		const owner = createDataOwner({
			transport: async (request, signal) => {
				if (request.kind === 'write') await new Promise<void>((resolve) => (release = resolve));
				return server.transport(request, signal);
			},
		});
		const pages = [false, true].map((island) => {
			const channel = new MessageChannel();
			owner.connect(channel.port1);
			const store = createReplica(channel.port2, {
				contracts: [todos, setDone],
			});
			dispose.push(() => {
				void store.retire();
				channel.port1.close();
				channel.port2.close();
			});
			return { store, island };
		});
		const mounted: Array<ReturnType<typeof mount>> = [];
		await run(() => {
			for (const page of pages) {
				const view = mount(DataPage, page);
				mounted.push(view);
				dispose.push(() => view.unmount());
			}
		});
		await settle();
		const [first, second] = mounted.map((view) => view.container);
		expect(text(second!, '[data-octane-done]')).toBe('0');

		await run(() => first!.querySelector<HTMLButtonElement>('[data-octane-toggle]')!.click());
		await vi.waitFor(async () => {
			await settle();
			expect(text(second!, '[data-octane-done]')).toBe('1');
			expect(text(second!, '[data-react-done]')).toBe('1');
		});
		release();
		await vi.waitFor(async () => {
			await settle();
			expect(server.rows[0]!.done).toBe(true);
			expect(text(second!, '[data-react-done]')).toBe('1');
		});
	});

	it('holds a frozen tab’s Octane page and React island until the owner confirms the account', async () => {
		const server = createServer();
		const owner = createDataOwner({ transport: server.transport });
		const channel = new MessageChannel();
		owner.connect(channel.port1);
		const store = createReplica(channel.port2, {
			contracts: [todos, setDone],
		});
		dispose.push(() => {
			void store.retire();
			channel.port1.close();
			channel.port2.close();
		});
		let view!: ReturnType<typeof mount>;
		await run(() => {
			view = mount(DataPage, { store, island: true });
			dispose.push(() => view.unmount());
		});
		await vi.waitFor(async () => {
			await settle();
			expect(text(view.container, '[data-react-done]')).toBe('0');
		});
		expect(view.container.querySelectorAll('[data-octane-toggle]')).toHaveLength(1);

		await run(() => {
			document.dispatchEvent(new Event('freeze'));
		});
		await settle();
		// Reads show nothing new: a snapshot reader shows it is waiting, and a suspending reader
		// waits for the account instead of rendering without a value.
		expect(text(view.container, '[data-octane-done]')).toBe('…');
		expect(view.container.querySelector('[data-octane-error]')).toBeNull();

		await run(() => {
			document.dispatchEvent(new Event('resume'));
		});
		await vi.waitFor(async () => {
			await settle();
			expect(view.container.querySelectorAll('[data-octane-toggle]')).toHaveLength(1);
			expect(text(view.container, '[data-react-done]')).toBe('0');
		});
		expect(server.log).toEqual(['list']);
	});
});
