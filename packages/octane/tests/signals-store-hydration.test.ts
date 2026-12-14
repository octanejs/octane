import { beforeEach, expect, it, vi } from 'vitest';
import { act, createRoot, hydrateRoot, startTransition } from 'octane';
import { renderToString } from 'octane/server';
import { mount } from './_helpers';
import * as ServerSignals from 'octane/signals/server';
import { prerender } from 'octane/static';
import {
	activateStreamedMarkup,
	collectReadableStream,
	deferred,
	resetStreamRuntimeGlobals,
} from './_server-stream.js';
import { loadServerFixture } from './_server-fixture.js';
import * as client from './_fixtures/store-hydration.tsrx';

const server = loadServerFixture<typeof client>(
	'packages/octane/tests/_fixtures/store-hydration.tsrx',
	{ runtimeModules: { 'octane/signals/server': ServerSignals } },
);

beforeEach(() => {
	const error = vi.spyOn(console, 'error');
	const warn = vi.spyOn(console, 'warn');
	return () => {
		try {
			expect(error).not.toHaveBeenCalled();
			expect(warn).not.toHaveBeenCalled();
		} finally {
			error.mockRestore();
			warn.mockRestore();
		}
	};
});

// Adapted from react/react#38728 at 487b0a9, ReactDOMStore-test.js:262.
it('renders the initial store value on the server even after an update', async () => {
	const store = server.makeStore();
	await act(() => store.update('B'));
	const container = document.createElement('div');
	container.innerHTML = renderToString(server.Reader, { store }).html;
	expect(container.querySelector('output')?.textContent).toBe('A');
});

// ReactDOMStore-test.js:226,309. Keep the next use(promise) on its own hydration seed.
for (const suspended of [false, true]) {
	it(`adopts the initial value and catches up after a write ${suspended ? 'during suspended hydration' : 'before hydration'}`, async () => {
		const store = client.makeStore();
		const { html } = await prerender(server.Boundary, {
			store: server.makeStore(),
			label: Promise.resolve('Item '),
		});
		const container = document.createElement('div');
		container.innerHTML = html;
		const output = container.querySelector('output')!;
		expect(output.textContent).toBe('Item A');

		const errors: unknown[] = [];
		const commits: string[] = [];
		const wait = deferred<void>();
		const gate = { pending: suspended, promise: wait.promise };
		if (!suspended) await act(() => store.update('B'));
		const root = hydrateRoot(
			container,
			client.Boundary,
			{
				store,
				gate,
				label: new Promise<string>(() => {}),
				onCommit: (value: string) => commits.push(value),
			},
			{ onRecoverableError: (error: unknown) => errors.push(error) },
		);
		try {
			if (suspended) {
				await act(() => store.update('B'));
				expect(commits).toEqual([]);
				expect(output.textContent).toBe('Item A');
				gate.pending = false;
			}
			await act(() => wait.resolve());
			expect(commits[0]).toBe('A');
			expect(output.textContent).toBe('Item B');
			await act(() => store.update('C'));
			expect(container.querySelector('output')).toBe(output);
			expect(output.textContent).toBe('Item C');
			expect(errors).toEqual([]);
		} finally {
			root.unmount();
		}
	});
}

// ReactDOMStore-test.js:732,824,834. A visible server copy can suspend on either side
// of use(store). Match the store by identity even when two initial values are equal.
function hydratePair(
	early: boolean,
	kind: 'shared' | 'other' | 'unrelated',
	{ abort, ...options }: { controls?: boolean; nested?: boolean; abort?: Promise<void> } = {},
) {
	const wait = deferred<void>();
	const gate = { pending: true, promise: wait.promise };
	const container = document.createElement('div');
	const props = { early, unrelated: kind === 'unrelated', ...options };
	container.innerHTML = renderToString(server.Pair, {
		...props,
		store: server.makeStore(),
		second: kind === 'other' ? server.makeStore() : undefined,
	}).html;
	const hosts = () => Array.from(container.querySelectorAll('output,button'));
	const original = hosts();
	const store = client.makeStore();
	const errors: unknown[] = [];
	const root = hydrateRoot(
		container,
		client.Pair,
		{ ...props, store, gate, abort, second: kind === 'other' ? client.makeStore() : undefined },
		{ onRecoverableError: (error: unknown) => errors.push(error) },
	);
	return {
		container,
		root,
		store,
		errors,
		values: () => hosts().map((node) => node.textContent),
		release() {
			gate.pending = false;
			wait.resolve();
		},
		check(first: string, second: string) {
			const current = hosts();
			expect(current.map((node) => node.textContent)).toEqual([first, second]);
			expect(current[0]).toBe(original[0]);
			expect(current[1]).toBe(original[1]);
		},
	};
}

it.each([
	['before read', true, 'shared', false],
	['after read', false, 'shared', false],
	['no read', true, 'unrelated', false],
	['different store', true, 'other', false],
	['nested shared store', true, 'shared', true],
	['nested different store', true, 'other', true],
] as const)(
	'keeps visible values consistent through suspended hydration (%s)',
	async (_, early, kind, nested) => {
		const pair = hydratePair(early, kind, { nested });
		const second = (value: string) =>
			kind === 'unrelated' ? 'other' : kind === 'other' ? 'A' : value;
		try {
			await act(() => {});
			pair.check('A', second('A'));
			await act(() => pair.store.update('B'));
			pair.check(kind === 'shared' ? 'A' : 'B', second('A'));
			await act(pair.release);
			pair.check('B', second('B'));
			await act(() => pair.store.update('C'));
			pair.check('C', second('C'));
			expect(pair.errors).toEqual([]);
		} finally {
			pair.root.unmount();
		}
	},
);

it.each([
	['before hydration', false],
	['before hydration', true],
	['during hydration', false],
	['during hydration', true],
	['after a store update', false],
	['after a store update', true],
] as const)(
	'holds stores read by nested segments revealed %s (unrelated=%s)',
	async (timing, unrelated) => {
		const slow = deferred<void>();
		const props = { early: true, nested: true, unrelated };
		const response = await collectReadableStream(
			server.Pair,
			{ ...props, store: server.makeStore(), slow: slow.promise },
			{ onShellReady: () => slow.resolve() },
		);
		expect(response.errors).toEqual([]);
		expect(response.chunks.length).toBeGreaterThan(1);
		const container = document.createElement('div');
		container.innerHTML = timing === 'before hydration' ? response.html : response.chunks[0];
		document.body.append(container);
		const wait = deferred<void>();
		const gate = { pending: true, promise: wait.promise };
		const store = client.makeStore();
		const errors: unknown[] = [];
		let root: ReturnType<typeof hydrateRoot> | undefined;
		const host = document.createElement('div');
		const other = createRoot(host);
		try {
			await act(() => other.render(client.Reader, { store }));
			activateStreamedMarkup(container);
			const values = () =>
				Array.from(container.querySelectorAll('output,button'), (node) => node.textContent);
			root = hydrateRoot(
				container,
				client.Pair,
				{ ...props, store, gate, slow: new Promise<void>(() => {}) },
				{ onRecoverableError: (error: unknown) => errors.push(error) },
			);
			await act(() => {});
			if (timing === 'after a store update') {
				await act(() => store.update('B'));
				expect(values()).toEqual(['B']);
			}
			if (timing !== 'before hydration') {
				expect(container.querySelector('i')?.textContent).toBe('Inner');
				container.insertAdjacentHTML('beforeend', response.chunks.slice(1).join(''));
				await act(() => activateStreamedMarkup(container));
			}
			if (timing !== 'after a store update') {
				expect(values()).toEqual(['A', unrelated ? 'other' : 'A']);
				await act(() => store.update('B'));
			}
			expect(values()).toEqual(unrelated ? ['B', 'other'] : ['A', 'A']);
			expect(host.querySelector('output')?.textContent).toBe('B');
			gate.pending = false;
			await act(() => wait.resolve());
			expect(values()).toEqual(['B', unrelated ? 'other' : 'B']);
			await act(() => store.update('C'));
			expect(values()).toEqual(['C', unrelated ? 'other' : 'C']);
			expect(errors).toEqual([]);
		} finally {
			other.unmount();
			root?.unmount();
			container.remove();
			resetStreamRuntimeGlobals();
		}
	},
);

it('keeps a portal on the same snapshot while its server siblings hydrate', async () => {
	const container = document.createElement('div');
	const target = document.createElement('div');
	container.innerHTML = renderToString(server.PortalPair, {
		store: server.makeStore(),
		target,
	}).html;
	const store = client.makeStore();
	await act(() => store.update('B'));
	const wait = deferred<void>();
	const gate = { pending: true, promise: wait.promise };
	const commits: string[] = [];
	const errors: unknown[] = [];
	const root = hydrateRoot(
		container,
		client.PortalPair,
		{ store, target, gate, onCommit: (value: string) => commits.push(value) },
		{ onRecoverableError: (error: unknown) => errors.push(error) },
	);
	const values = () => Array.from(container.querySelectorAll('output'), (node) => node.textContent);
	try {
		await act(() => {});
		expect(values()).toEqual(['A', 'A']);
		expect(commits[0]).toBe('A');
		expect(target.querySelector('output')?.textContent).toBe('A');
		gate.pending = false;
		await act(() => wait.resolve());
		expect(values()).toEqual(['B', 'B']);
		expect(target.querySelector('output')?.textContent).toBe('B');
		expect(errors).toEqual([]);
	} finally {
		root.unmount();
	}
});

it('keeps shared readers consistent after the initial hydration attempt rolls back', async () => {
	const abort = deferred<void>();
	const pair = hydratePair(true, 'shared', { abort: abort.promise });
	try {
		await act(() => {});
		await act(() => abort.resolve());
		await act(() => pair.store.update('B'));
		pair.check('A', 'A');
		await act(pair.release);
		pair.check('B', 'B');
		await act(() => pair.store.update('C'));
		pair.check('C', 'C');
		expect(pair.errors).toEqual([]);
	} finally {
		pair.root.unmount();
	}
});

it.each(['render', 'suspended transition'] as const)(
	'replaces a pending reader without committing mixed store values (%s)',
	async (mode) => {
		const pair = hydratePair(true, 'shared');
		const commits: string[] = [];
		const abort = mode === 'suspended transition' ? deferred<void>() : undefined;
		const replace = () =>
			pair.root.render(client.Pair, {
				store: pair.store,
				early: true,
				unrelated: false,
				abort: abort?.promise,
				onCommit: () => commits.push(pair.values().join('')),
			});
		try {
			await act(() => pair.store.update('B'));
			pair.check('A', 'A');
			if (abort) {
				await act(() => startTransition(replace));
				pair.check('A', 'A');
				await act(pair.release);
				await act(() => abort.resolve());
			} else {
				await act(replace);
				expect(pair.values()).toEqual(['B', 'B']);
				await act(pair.release);
			}
			expect(pair.values()).toEqual(['B', 'B']);
			expect(commits).toContain('BB');
			await act(() => pair.store.update('C'));
			expect(pair.values()).toEqual(['C', 'C']);
			for (const commit of commits) expect(['AA', 'BB', 'CC']).toContain(commit);
			expect(pair.errors).toEqual([]);
		} finally {
			pair.root.unmount();
		}
	},
);

// ReactDOMStore-test.js:812,967. Octane also supports independent roots.
it('releases a removed reader without blocking urgent state or another root', async () => {
	const pair = hydratePair(true, 'shared', { controls: true });
	const host = document.createElement('div');
	const other = createRoot(host);
	document.body.append(pair.container);
	try {
		await act(() => other.render(client.Reader, { store: pair.store }));
		const first = pair.container.querySelector('output')!;
		const [increment, remove] = pair.container.querySelectorAll('input');
		await act(() => pair.store.update('B'));
		pair.check('A', 'A');
		expect(host.querySelector('output')?.textContent).toBe('B');
		await act(() => increment.click());
		expect(increment.value).toBe('1');
		pair.check('A', 'A');
		await act(() => remove.click());
		expect(pair.container.querySelectorAll('output')).toHaveLength(1);
		expect(pair.container.querySelector('output')).toBe(first);
		expect(first.textContent).toBe('B');
		await act(() => pair.store.update('C'));
		expect(pair.container.querySelector('output')).toBe(first);
		expect(first.textContent).toBe('C');
		expect(host.querySelector('output')?.textContent).toBe('C');
		expect(pair.errors).toEqual([]);
	} finally {
		other.unmount();
		pair.root.unmount();
		pair.container.remove();
	}
});

it.each([false, true])(
	'preserves store identities across a render-phase update (repeat read=%s)',
	async (repeat) => {
		const container = document.createElement('div');
		container.innerHTML = renderToString(server.ReplayPair, {
			store: server.makeStore(),
			other: server.makeStore(),
			repeat,
		}).html;
		const store = client.makeStore();
		const other = client.makeStore();
		const wait = deferred<void>();
		const gate = { pending: true, promise: wait.promise };
		const root = hydrateRoot(container, client.ReplayPair, { store, other, gate, repeat });
		const values = () =>
			Array.from(container.querySelectorAll('output'), (node) => node.textContent);
		try {
			await act(() => store.update('B'));
			await act(() => other.update('C'));
			expect(values()).toEqual([repeat ? 'AA' : 'A', 'C', 'A']);
			gate.pending = false;
			await act(() => wait.resolve());
			expect(values()).toEqual([repeat ? 'BB' : 'B', 'C', 'B']);
		} finally {
			root.unmount();
		}
	},
);

it('holds a new reader until its initially unidentified server sibling hydrates', async () => {
	const container = document.createElement('div');
	container.innerHTML = renderToString(server.UnboundPair, {
		first: { store: server.makeStore() },
		second: { store: server.makeStore() },
	}).html;
	const wait = deferred<void>();
	const first = {
		store: client.makeStore(),
		gate: { pending: true, promise: new Promise<void>(() => {}) },
	};
	const second = { store: client.makeStore(), gate: { pending: true, promise: wait.promise } };
	const root = hydrateRoot(container, client.UnboundPair, { first, second });
	const values = () => Array.from(container.querySelectorAll('output'), (node) => node.textContent);
	document.body.append(container);
	try {
		await act(() => second.store.update('B'));
		await act(() => container.querySelector('button')!.click());
		expect(values()).toEqual(['A', 'A', 'A']);
		// The first gate stays pending. Once identified, the second store need
		// not wait for any remaining unmatched server ids.
		second.gate.pending = false;
		await act(() => wait.resolve());
		expect(values()).toEqual(['A', 'B', 'B']);
		await act(() => second.store.update('C'));
		expect(values()).toEqual(['A', 'C', 'C']);
	} finally {
		root.unmount();
		container.remove();
	}
});

it('rejects writes during both server and client rendering', () => {
	function probe(store: ReturnType<typeof client.makeStore>) {
		return {
			store,
			probe: vi.fn(() => {
				expect(() => store.update('B')).toThrow(ServerSignals.SignalWriteError);
			}),
		};
	}
	const ssr = probe(server.makeStore());
	renderToString(server.RenderProbe, ssr);
	expect(ssr.probe).toHaveBeenCalled();
	const dom = probe(client.makeStore());
	const view = mount(client.RenderProbe, dom);
	try {
		expect(dom.probe).toHaveBeenCalled();
		expect(view.container.textContent).toBe('A');
	} finally {
		view.unmount();
	}
});
