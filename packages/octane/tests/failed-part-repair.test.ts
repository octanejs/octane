import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToString } from 'octane/server';
import { act } from './_helpers';
import { loadServerFixture } from './_server-fixture.js';
import { createRoot, flushSync, hydrateRoot, startTransition } from '../src/index.js';
import { Page, type PageProps, type Setters } from './_fixtures/failed-part-repair.tsrx';

const { Page: ServerPage } = loadServerFixture(
	'packages/octane/tests/_fixtures/failed-part-repair.tsrx',
);
const kinds = [
	'only @catch',
	'own @pending',
	'behind a memo',
	'two @catch',
	'ErrorBoundary',
] as const;

let close = () => {};
afterEach(() => close());

async function open(
	kind: PageProps['kind'],
	{ hydrate = false, alone = false, callbacks = true } = {},
) {
	const data = Promise.withResolvers<string>();
	const log: string[] = [];
	const caught: string[] = [];
	const uncaught: string[] = [];
	const set = {} as Setters;
	const props = { kind, alone, data: data.promise, log, set };
	const options = callbacks
		? {
				onCaughtError: (error: unknown) => caught.push((error as Error).message),
				onUncaughtError: (error: unknown) => uncaught.push((error as Error).message),
			}
		: {};
	const container = document.body.appendChild(document.createElement('div'));
	if (hydrate) container.innerHTML = renderToString(ServerPage, props).html;
	let root!: ReturnType<typeof createRoot>;
	await act(() => {
		if (hydrate) root = hydrateRoot(container, Page, props, options);
		else (root = createRoot(container, options)).render(Page, props);
	});
	close = () => {
		root.unmount();
		container.remove();
	};
	await act(() => set.click());
	log.length = 0;
	return {
		set,
		log,
		caught,
		uncaught,
		load: () => act(() => data.resolve('try later')),
		loseData: () => act(() => data.reject(new Error('no data'))),
		visible: () =>
			[...container.querySelectorAll('p')]
				.filter((p) => p.style.display !== 'none')
				.map((p) => p.textContent)
				.join('')
				.trim(),
	};
}

const ready = 'part ready, 1 clicks. other.';

// The results are those of React 19.2.7, except where a comment says so.
describe.each(kinds)('a part that fails while its fallback waits (%s)', (kind) => {
	it.each([
		['state', (set: Setters) => set.part('ready')],
		['state in flushSync', (set: Setters) => flushSync(() => set.part('ready'))],
		['state in a transition', (set: Setters) => startTransition(() => set.part('ready'))],
	])('shows again when an update repairs it: %s', async (_, repair) => {
		const { set, log, caught, load, visible } = await open(kind);
		await act(() => set.part('bad'));
		expect(visible()).toBe('loading.');
		expect(log).toEqual(expect.arrayContaining(['part hidden', 'part detached']));
		expect(log).toHaveLength(2);
		await act(() => repair(set));
		expect(visible()).toBe(ready);
		expect(log.slice(2)).toEqual(['part attached', 'part laid out']);
		await load();
		expect(visible()).toBe(ready);
		expect(caught).toEqual([]);
	});

	it('shows again when new props repair it', async () => {
		const { set, caught, load, visible } = await open(kind);
		await act(() => set.name('bad'));
		expect(visible()).toBe('loading.');
		await act(() => set.name('new'));
		expect(visible()).toBe('new ready, 1 clicks. other.');
		await load();
		expect(visible()).toBe('new ready, 1 clicks. other.');
		expect(caught).toEqual([]);
	});

	it('gives way to the fallback when the data is there', async () => {
		const { set, log, caught, load, visible } = await open(kind);
		await act(() => set.part('bad'));
		log.length = 0;
		await load();
		expect(visible()).toBe('sorry, try later. other.');
		expect(log).toEqual(['fallback laid out', 'part gone', 'fallback connected']);
		expect(caught).toEqual([kind === 'two @catch' ? 'fallback failed' : 'part failed']);
		await act(() => set.part('ready'));
		expect(visible()).toBe('sorry, try later. other.');
	});

	it('reports one error when other parts update in between', async () => {
		const { set, caught, load, visible } = await open(kind);
		await act(() => set.part('bad'));
		await act(() => set.other('new'));
		await act(() => set.other('newer'));
		expect(visible()).toBe('loading.');
		await load();
		expect(visible()).toBe('sorry, try later. newer.');
		expect(caught).toHaveLength(1);
	});

	it('removes the root when the data of the last fallback fails', async () => {
		const { set, uncaught, loseData, visible } = await open(kind);
		const request = Promise.withResolvers<string>();
		await act(() => set.part('bad'));
		await act(() => set.other(request.promise));
		await loseData();
		await act(() => request.resolve('loaded'));
		expect(visible()).toBe('');
		expect(uncaught).toEqual(['no data']);
	});

	it('fails again after an update, if an action of the part failed', async () => {
		const { set, caught, load, visible } = await open(kind);
		await act(() => set.save(() => Promise.reject(new Error('not saved'))));
		await act(() => set.other('new'));
		expect(visible()).toBe('loading.');
		await load();
		expect(visible()).toBe('sorry, try later. new.');
		expect(caught).toEqual([kind === 'two @catch' ? 'fallback failed' : 'not saved']);
	});

	it('reports both errors if that of a cleanup replaces the first, even if a reset comes next', async () => {
		const { set, caught, uncaught, load } = await open(kind);
		// React reports only one: 'fallback failed' for two @catch, or else 'cleanup failed'.
		const both = [kind === 'two @catch' ? 'fallback failed' : 'part failed', 'cleanup failed'];
		set.broken = 'cleanup';
		await act(() => set.part('bad'));
		expect(caught).toEqual(both);
		set.broken = undefined;
		await act(() => set.reset());
		await load();
		expect(caught).toEqual(both);
		expect(uncaught).toEqual([]);
	});

	it('reports both errors once if an update repairs the part after that', async () => {
		const { set, caught, load, visible } = await open(kind);
		set.broken = 'cleanup';
		await act(() => set.part('bad'));
		set.broken = undefined;
		await act(() => set.part('ready'));
		await load();
		expect(visible()).toBe('sorry, try later. other.');
		expect(caught).toEqual([
			kind === 'two @catch' ? 'fallback failed' : 'part failed',
			'cleanup failed',
		]);
	});

	// React removes the next page as well.
	it('keeps the next page if a cleanup fails when the user leaves', async () => {
		const { set, caught, uncaught, visible } = await open(kind);
		await act(() => set.part('bad'));
		set.broken = 'late cleanup';
		await act(() => set.leave());
		expect(visible()).toBe('next page.');
		expect(caught).toEqual(['cleanup failed']);
		expect(uncaught).toEqual([]);
	});

	it('reports the error of an effect when nothing around it can wait', async () => {
		const { set, caught } = await open(kind, { alone: true });
		set.broken = 'effect';
		await act(() => set.part('new'));
		set.broken = undefined;
		expect(caught).toContain('effect failed');
	});

	it('can fail again after a repair', async () => {
		const { set, caught, load, visible } = await open(kind);
		await act(() => set.part('bad'));
		await act(() => set.part('ready'));
		await act(() => set.part('bad'));
		expect(visible()).toBe('loading.');
		await load();
		expect(visible()).toBe('sorry, try later. other.');
		expect(caught).toHaveLength(1);
	});

	it('waits for data of its own before it shows again', async () => {
		const { set, caught, visible } = await open(kind);
		const request = Promise.withResolvers<string>();
		await act(() => set.part('bad'));
		await act(() => set.part(request.promise));
		expect(visible()).toMatch(kind === 'own @pending' ? /^loading part\. other\.$/ : /^loading\.$/);
		await act(() => request.resolve('loaded'));
		expect(visible()).toBe('part loaded, 1 clicks. other.');
		expect(caught).toEqual([]);
	});

	it('shows again after a reset, if it renders by then', async () => {
		const { set, caught, load, visible } = await open(kind);
		set.outage = true;
		await act(() => set.click());
		expect(visible()).toBe('loading.');
		await act(() => set.reset());
		expect(visible()).toBe('loading.');
		set.outage = false;
		await act(() => set.reset());
		expect(visible()).toBe('part ready, 2 clicks. other.');
		await load();
		expect(visible()).toBe('part ready, 2 clicks. other.');
		expect(caught).toEqual([]);
	});

	it('shows again on a page from the server', async () => {
		const { set, caught, load, visible } = await open(kind, { hydrate: true });
		expect(visible()).toBe(ready);
		await act(() => set.part('bad'));
		expect(visible()).toBe('loading.');
		await act(() => set.part('ready'));
		await load();
		expect(visible()).toBe(ready);
		expect(caught).toEqual([]);
	});
});

describe('a part that fails while another one beside it waits', () => {
	it('keeps its state', async () => {
		const { set, caught, load, visible } = await open('beside another part');
		const request = Promise.withResolvers<string>();
		await act(() => set.near(request.promise));
		await act(() => set.part('bad'));
		expect(visible()).toBe('loading.');
		await act(() => set.part('ready'));
		await load();
		expect(visible()).toBe('loading part. other.');
		await act(() => request.resolve('loaded'));
		expect(visible()).toBe('part ready, 1 clicks. loaded. other.');
		expect(caught).toEqual([]);
	});

	it('fails again after an update, if an action of the part failed', async () => {
		const { set, caught, load, visible } = await open('beside another part');
		await act(() => set.near(new Promise(() => {})));
		await act(() => set.save(() => Promise.reject(new Error('not saved'))));
		await act(() => set.other('new'));
		await load();
		expect(visible()).toBe('sorry, try later. new.');
		expect(caught).toEqual(['not saved']);
	});
});

it('reports the error of the last fallback when it fails again', async () => {
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	try {
		const { set, uncaught, visible } = await open('@catch that fails');
		await act(() => set.part('bad'));
		await act(() => set.name('new'));
		expect(visible()).toBe('');
		expect(uncaught).toEqual(['fallback failed']);
	} finally {
		log.mockRestore();
	}
});

it('logs the error of a cleanup when the user leaves and nothing gets it', async () => {
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	try {
		const { set, visible } = await open('only @catch', { callbacks: false });
		await act(() => set.part('bad'));
		log.mockClear();
		set.broken = 'late cleanup';
		await act(() => set.leave());
		expect(visible()).toBe('next page.');
		expect(log.mock.calls).toEqual([[new Error('cleanup failed')]]);
	} finally {
		log.mockRestore();
	}
});
