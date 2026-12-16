// @vitest-environment node
// Behavioral ports from https://github.com/react/react/pull/38730
import { AsyncLocalStorage } from 'node:async_hooks';
import { cache as clientCache } from 'octane';
import { createStore } from 'octane/signals/server';
import { expect, it } from 'vitest';
import {
	cache,
	cacheSignal,
	createContext,
	createElement as h,
	renderToReadableStream,
	renderToStaticMarkup,
	renderToString,
	Suspense,
	use,
	useContext,
	useId,
	useLinkedState,
	useMemo,
	useState,
} from 'octane/server';
import { prerender } from 'octane/static';
import { collectPipeableStream, deferred } from './_server-stream.js';

it('shares a cached promise across siblings and Suspense retries, but not concurrent requests', async () => {
	const gate = deferred<void>();
	let calls = 0;
	const load = cache(async () => {
		const id = ++calls;
		await gate.promise;
		return id;
	});
	const Child = () => h('b', null, use(load()));
	const Page = () => h(Suspense, { fallback: 'Loading' }, h(Child), h(Child));
	let shells = 0;
	const render = () =>
		collectPipeableStream(Page, undefined, {
			onShellReady() {
				if (++shells === 2) gate.resolve();
			},
		});
	const [a, b] = await Promise.all([render(), render()]);
	expect(a.errors).toEqual([]);
	expect(b.errors).toEqual([]);
	expect(a.html.match(/<b>\d+<\/b>/g)).toEqual(['<b>1</b>', '<b>1</b>']);
	expect(b.html.match(/<b>\d+<\/b>/g)).toEqual(['<b>2</b>', '<b>2</b>']);
	expect(calls).toBe(2);
});

it('scopes cached values to one static render', () => {
	let counter = 0;
	const read = cache(() => counter++);
	const Page = () => h('div', null, `${read()}${read()}`);
	expect(renderToStaticMarkup(Page).html).toBe('<div>00</div>');
	expect(renderToStaticMarkup(Page).html).toBe('<div>11</div>');
});

// Server counterparts of the cached hook checks in react/react#38698.
for (const [name, wrap] of [
	['octane', clientCache],
	['octane/server', cache],
] as const) {
	it(`rejects hooks in a cached function during SSR (${name})`, () => {
		const theme = createContext('light');
		const store = createStore('ready');
		const hooks = [
			() => use(theme),
			() => useContext(theme),
			() => use(store),
			() => useState(1)[0],
			() => useLinkedState(1, (value) => value)[0],
			() => useMemo(() => 1),
			() => useId(),
		];
		for (const hook of hooks) {
			const read = wrap(hook);
			expect(() => renderToStaticMarkup(() => h('b', null, String(read())))).toThrow(
				/cannot be called inside a function wrapped by `cache\(\)`/,
			);
		}
	});

	it(`keeps provider values distinct when read before a cached call (${name})`, () => {
		const theme = createContext('light');
		const format = wrap((value: string) => value.toUpperCase());
		const Label = () => h('b', null, format(use(theme)));
		const App = () =>
			h('main', null, h(theme, { value: 'a' }, h(Label)), h(theme, { value: 'b' }, h(Label)));
		expect(renderToStaticMarkup(App).html).toBe('<main><b>A</b><b>B</b></main>');
	});
}

it('restores hooks across a nested render, a cached return and a caught failure', () => {
	const nested = cache(() => renderToStaticMarkup(() => h('i', null, useState('inner')[0])).html);
	const fail = clientCache(() => {
		nested();
		return useState('invalid')[0];
	});
	const Page = () => {
		expect(fail).toThrow(/cannot be called inside a function wrapped by `cache\(\)`/);
		const value = nested();
		return h('b', null, useState('outer')[0] + ':' + value);
	};
	expect(renderToStaticMarkup(Page).html).toBe('<b>outer:&lt;i&gt;inner&lt;/i&gt;</b>');
});

it('reuses the same argument tuple across wrappers during prerender', async () => {
	let calls = 0;
	const identify = (_key: object) => ++calls;
	const read = cache(identify);
	const again = cache(identify);
	const key = {};
	const Page = () => h('b', null, [read(key), again(key), read({})].join(':'));
	expect((await prerender(Page)).html).toContain('<b>1:1:2</b>');
});

it('rethrows a cached error for the rest of the render and releases it on failure', () => {
	const failure = new Error('unavailable');
	let failed = false;
	const read = cache(() => {
		if (!failed) {
			failed = true;
			throw failure;
		}
		return 'ready';
	});
	function Page() {
		try {
			read();
		} catch {
			// The next reader in this same render must see the same failure.
		}
		return h('b', null, read());
	}
	expect(() => renderToString(Page)).toThrow(failure);
	expect(renderToString(Page).html).toContain('<b>ready</b>');
});

it.each(['finished', 'outside', 'live'])(
	'isolates a callback bound to another request (%s)',
	(capture) => {
		for (const wrap of [cache, clientCache]) {
			const viewer = new AsyncLocalStorage<string>();
			const read = wrap((key: string) => viewer.getStore() + ':' + key);
			let callback!: () => string[];
			function bind() {
				callback = AsyncLocalStorage.bind(() => [read('cold'), read('warm')]);
			}
			function renderB() {
				let seen: string[] = [];
				const result = viewer.run('B', () =>
					renderToStaticMarkup(() => {
						read('warm');
						seen = callback();
						return h('b', null, read('cold'));
					}),
				);
				expect([seen, result.html]).toEqual([['A:cold', 'A:warm'], '<b>B:cold</b>']);
			}
			viewer.run('A', () => {
				if (capture === 'outside') return bind();
				renderToStaticMarkup(() => {
					read('warm');
					bind();
					if (capture === 'live') renderB();
					return h('i', null, read('warm'));
				});
			});
			if (capture !== 'live') renderB();
		}
	},
);

it('restores the outer request after a nested render', async () => {
	let calls = 0;
	const read = cache(() => ++calls);
	const inner = cache(async () => {
		const before = read();
		await Promise.resolve();
		return before + ':' + read();
	});
	const outer = cache(async () => {
		const before = read();
		const result = await prerender(() => h('b', null, use(inner())));
		return before + '/' + result.html.match(/<b>(.*?)<\/b>/)?.[1] + '/' + read();
	});
	const result = await prerender(() => h('b', null, use(outer())));
	expect(result.html).toContain('<b>1/2:2/1</b>');
});

it('retries a cached function that threw a wakeable once it settles', async () => {
	let attempts = 0;
	const read = cache(() => {
		if (++attempts === 1) throw Promise.resolve();
		return 'ready';
	});
	const result = await prerender(() => h('b', null, read() + read()));
	expect(result.html).toContain('<b>readyready</b>');
	expect(attempts).toBe(2);
});

it.each(['completion', 'cancellation'])(
	'stops caching later continuations after %s',
	async (end) => {
		let calls = 0;
		const read = cache(() => ++calls);
		const gate = deferred<void>();
		let later!: Promise<number[]>;
		function Page() {
			expect(cacheSignal()).toBeNull();
			const first = read();
			later = gate.promise.then(() => [read(), read()]);
			if (end === 'completion') return h('b', null, first);
			const pending = new Promise<never>(() => {});
			return h(
				Suspense,
				{ fallback: 'Waiting' },
				h(() => use(pending)),
			);
		}
		if (end === 'completion') {
			renderToStaticMarkup(Page);
		} else {
			const stream = await renderToReadableStream(Page);
			const reason = new Error('Disconnected');
			const done = expect(stream.allReady).rejects.toBe(reason);
			await stream.cancel(reason);
			await done;
		}
		gate.resolve();
		expect(await later).toEqual([2, 3]);
	},
);
