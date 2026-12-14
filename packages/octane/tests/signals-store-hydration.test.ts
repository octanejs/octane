import { beforeEach, expect, it, vi } from 'vitest';
import { act, createRoot, hydrateRoot, startTransition } from 'octane';
import { renderToString } from 'octane/server';
import { prerender } from 'octane/static';
import { deferred } from './_server-stream.js';
import { loadServerFixture } from './_server-fixture.js';
import * as client from './_fixtures/store-hydration.tsrx';

const server = loadServerFixture<typeof client>(
	'packages/octane/tests/_fixtures/store-hydration.tsrx',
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
