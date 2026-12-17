import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { act, createRoot, flushSync, hydrateRoot, startTransition } from 'octane';
import { renderToReadableStream, renderToStaticMarkup, renderToString } from 'octane/server';
import { mount } from './_helpers';
import { createStore } from 'octane/signals/client';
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
	await act(() => store.set('B'));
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
		if (!suspended) await act(() => store.set('B'));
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
				await act(() => store.set('B'));
				expect(commits).toEqual([]);
				expect(output.textContent).toBe('Item A');
				gate.pending = false;
			}
			await act(() => wait.resolve());
			expect(commits[0]).toBe('A');
			expect(output.textContent).toBe('Item B');
			await act(() => store.set('C'));
			expect(container.querySelector('output')).toBe(output);
			expect(output.textContent).toBe('Item C');
			expect(errors).toEqual([]);
		} finally {
			root.unmount();
		}
	});
}

// Behavioral ports of ReactDOMStore-test.js's dehydrated boundaries:
// https://github.com/react/react/blob/7e52f52e80bbfaad4a277140805ed4943cf28918/packages/react-dom/src/__tests__/ReactDOMStore-test.js
// OCTANE DIVERGENCE: store identities distinguish unrelated server snapshots,
// even when two stores have identical initial values.
function hydratePair(
	early: boolean,
	kind: 'shared' | 'other store' | 'unrelated' | 'state',
	options: {
		controls?: boolean;
		nested?: boolean;
		activity?: boolean;
		reveal?: 'first' | 'bound' | 'early';
		abort?: Promise<void>;
		store?: ReturnType<typeof client.makeStore>;
	} = {},
) {
	const { abort, store = client.makeStore(), ...layout } = options;
	const wait = deferred<void>();
	const gate = { pending: true, promise: wait.promise };
	const container = document.createElement('div');
	let select!: () => void;
	let mark!: () => void;
	let start!: typeof startTransition;
	const ready = (choose: () => void, begin: typeof startTransition, markSibling: () => void) => {
		select = choose;
		mark = markSibling;
		start = begin;
	};
	const props = {
		early,
		unrelated: kind === 'unrelated',
		ready: kind === 'state' ? ready : undefined,
		...layout,
	};
	container.innerHTML = renderToString(server.Pair, {
		...props,
		store: server.makeStore(),
		second: kind === 'other store' ? server.makeStore() : undefined,
	}).html;
	const hosts = () => Array.from(container.querySelectorAll('output,button,i'));
	const original = hosts();
	const second = kind === 'other store' ? client.makeStore() : undefined;
	const errors: unknown[] = [];
	const root = hydrateRoot(
		container,
		client.Pair,
		{ ...props, store, gate, abort, second },
		{ onRecoverableError: (error: unknown) => errors.push(error) },
	);
	return {
		container,
		root,
		store,
		detail: second ?? store,
		updateSibling: () => (kind === 'state' ? select() : store.set('B')),
		markSibling: () => mark(),
		start: (fn: () => void) => start(fn),
		errors,
		values: () => hosts().map((node) => node.textContent),
		release() {
			gate.pending = false;
			wait.resolve();
		},
		check(first: string, second: string) {
			const current = hosts();
			const expected = options.reveal === 'bound' ? [first, second, second] : [first, second];
			expect(current.map((node) => node.textContent)).toEqual(expected);
			original.forEach((node, i) => expect(current[i]).toBe(node));
		},
	};
}

it.each([
	['before read', true, 'shared', {}],
	['after read', false, 'shared', {}],
	['no read', true, 'unrelated', {}],
	['different store', true, 'other store', {}],
	['nested shared store', true, 'shared', { nested: true }],
	['nested different store', true, 'other store', { nested: true }],
	['inner boundary', false, 'shared', { nested: true }],
	['visible Activity', true, 'shared', { activity: true }],
] as const)(
	'keeps visible values consistent through suspended hydration (%s)',
	async (_, early, kind, options) => {
		const pair = hydratePair(early, kind, options);
		const second = (value: string) =>
			kind === 'unrelated' ? 'other' : kind === 'other store' ? 'A' : value;
		try {
			await act(() => {});
			pair.check('A', second('A'));
			await act(() => pair.store.set('B'));
			pair.check(kind === 'shared' ? 'A' : 'B', second('A'));
			await act(pair.release);
			pair.check('B', second('B'));
			await act(() => pair.store.set('C'));
			pair.check('C', second('C'));
			expect(pair.errors).toEqual([]);
		} finally {
			pair.root.unmount();
		}
	},
);

// The dehydrated reader may not yet have a client subscription.
it.each([
	['state', true],
	['state', false],
	['useTransition', true],
	['other store', true],
	['other store', false],
] as const)(
	'keeps %s updates and a dehydrated store in one transition (suspends before read=%s)',
	async (kind, early) => {
		const hook = kind === 'useTransition';
		const pair = hydratePair(early, hook ? 'state' : kind);
		onTestFinished(() => pair.root.unmount());
		await act(() => {});
		pair.check('A', 'A');
		const start = hook ? pair.start : startTransition;
		const live = pair.container.querySelector('output')!;
		await act(() =>
			start(() => {
				if (early) pair.updateSibling();
				pair.detail.set('B');
				if (!early) pair.updateSibling();
			}),
		);
		pair.check('A', 'A');
		if (hook) expect(live.getAttribute('aria-busy')).toBe('true');
		await act(pair.release);
		pair.check('B', 'B');
		if (hook) expect(live.getAttribute('aria-busy')).toBe('false');
		await act(() => pair.detail.set('C'));
		pair.check('B', 'C');
		expect(pair.errors).toEqual([]);
	},
);

it.each(['urgent', 'transition'])('allows unrelated %s state during hydration', async (mode) => {
	const pair = hydratePair(true, 'state');
	onTestFinished(() => pair.root.unmount());
	await act(() => pair.detail.set('C'));
	await act(() =>
		mode === 'urgent' ? flushSync(pair.updateSibling) : startTransition(pair.updateSibling),
	);
	pair.check('B', 'A');
	await act(pair.release);
	pair.check('B', 'C');
	expect(pair.errors).toEqual([]);
});

// ReactDOMStore-test.js:955. Reveal in a later transition, including
// an already bound ID and a store read before folding the state hook.
it.each(['first', 'bound', 'early'] as const)(
	'waits to reveal an already updated store (%s)',
	async (reveal) => {
		const pair = hydratePair(true, 'state', { reveal });
		onTestFinished(() => pair.root.unmount());
		await act(() => {});
		pair.check('-', 'A');
		await act(() => pair.store.set('B'));
		pair.check('-', 'A');
		await act(() => startTransition(pair.updateSibling));
		pair.check('-', 'A');
		await act(pair.release);
		pair.check('B', 'B');
		expect(pair.errors).toEqual([]);
	},
);

// https://github.com/react/react/blob/98a58fcec8d1e75fe6af046611fd25bd640180aa/packages/react-dom/src/__tests__/ReactDOMStore-test.js#L970-L1001
it.each([false, true])(
	'uses the visible server value on an urgent first read (write before hydration: %s)',
	async (priorWrite) => {
		const store = client.makeStore();
		if (priorWrite) await act(() => store.set('B'));
		const pair = hydratePair(true, 'state', { reveal: 'first', store });
		onTestFinished(() => pair.root.unmount());
		await act(() => {});
		pair.check('-', 'A');
		const sibling = pair.container.querySelector('output')!;
		const latest = priorWrite ? 'C' : 'B';
		await act(() => {
			if (!priorWrite) return store.set(latest);
			startTransition(() => {
				store.set(latest);
				pair.markSibling();
			});
		});
		pair.check('-', 'A');
		await act(() => flushSync(pair.updateSibling));
		pair.check('A', 'A');
		expect(sibling.getAttribute('data-marked')).toBe('false');
		await act(pair.release);
		pair.check(latest, latest);
		expect(sibling.getAttribute('data-marked')).toBe(String(priorWrite));
		expect(pair.errors).toEqual([]);
	},
);

it.each(['shared', 'other store'] as const)(
	'only replaces matching server HTML with a fallback in flushSync (%s)',
	async (kind) => {
		const pair = hydratePair(true, kind);
		onTestFinished(() => pair.root.unmount());
		await act(() => {});
		const live = pair.container.querySelector('output');
		flushSync(() => pair.store.set('B'));
		if (kind === 'shared') expect(pair.values()).toEqual(['B', 'Loading']);
		else pair.check('B', 'A');
		expect(pair.container.querySelector('output')).toBe(live);
		await act(pair.release);
		if (kind === 'shared') expect(pair.values()).toEqual(['B', 'B']);
		else pair.check('B', 'A');
		expect(pair.errors).toEqual([]);
	},
);

it('finishes independent child work when a masked read yields', async () => {
	const container = document.createElement('div');
	container.innerHTML = renderToString(server.SlicedPair, {
		store: server.makeStore(),
		other: server.makeStore(),
	}).html;
	const store = client.makeStore();
	const other = client.makeStore();
	const wait = deferred<void>();
	const gate = { pending: true, promise: wait.promise };
	let slow = false;
	const commits: string[] = [];
	const root = hydrateRoot(container, client.SlicedPair, {
		store,
		other,
		gate,
		onCommit: (text: string) => {
			commits.push(text);
		},
		slow() {
			if (!slow) return;
			// Cross the 5 ms transition slice budget before rendering Tail.
			const until = performance.now() + 14;
			while (performance.now() < until) {
				/* deliberate work */
			}
		},
	});
	onTestFinished(() => root.unmount());
	const values = () => Array.from(container.querySelectorAll('output'), (node) => node.textContent);
	await act(() => {});
	expect(values()).toEqual(['A', 'A', 'A', 'A']);
	slow = true;
	await act(async () => {
		store.set('B');
		other.set('1');
	});
	expect(values()).toEqual(['A', '1', '1', 'A']);
	expect(commits.at(-1)).toBe('1');
	slow = false;
	gate.pending = false;
	await act(() => wait.resolve());
	expect(values()).toEqual(['B', '1', '1', 'B']);
});

it('catches up with repeated writes before and during hydration', async () => {
	const store = client.makeStore();
	await act(() => store.set('B'));
	store.set('C');
	const pair = hydratePair(true, 'shared', { store });
	onTestFinished(() => pair.root.unmount());
	await act(() => {});
	pair.check('A', 'A');
	for (const value of ['D', 'E']) {
		await act(() => store.set(value));
		pair.check('A', 'A');
	}
	await act(pair.release);
	pair.check('E', 'E');
	expect(pair.errors).toEqual([]);
});

it('joins a pending transition during hydration despite a rejected write', async () => {
	const store = createStore('A');
	const action = deferred<void>();
	onTestFinished(() => action.resolve());
	await act(() =>
		startTransition(() => {
			store.set('B');
			return action.promise;
		}),
	);
	const probe = vi.fn(() => {
		expect(() => store.set('reject')).toThrow(ServerSignals.SignalWriteError);
	});
	renderToString(server.RenderProbe, { store, probe });
	expect(probe).toHaveBeenCalled();
	const pair = hydratePair(true, 'shared', { store });
	onTestFinished(() => pair.root.unmount());
	await act(pair.release);
	pair.check('A', 'A');
	await act(() => action.resolve());
	pair.check('B', 'B');
	expect(pair.errors).toEqual([]);
});

it('only emits the visible store values in static markup', () => {
	const props = {
		store: server.makeStore(),
		early: true,
		unrelated: false,
		activity: true,
		nested: true,
	};
	expect(renderToStaticMarkup(server.Pair, props).html).toBe(
		'<output>A</output><section><output>A</output></section>',
	);
});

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
				await act(() => store.set('B'));
				expect(values()).toEqual(['B']);
			}
			if (timing !== 'before hydration') {
				expect(container.querySelector('i')?.textContent).toBe('Inner');
				container.insertAdjacentHTML('beforeend', response.chunks.slice(1).join(''));
				await act(() => activateStreamedMarkup(container));
			}
			if (timing !== 'after a store update') {
				expect(values()).toEqual(['A', unrelated ? 'other' : 'A']);
				await act(() => store.set('B'));
			}
			expect(values()).toEqual(unrelated ? ['B', 'other'] : ['A', 'A']);
			expect(host.querySelector('output')?.textContent).toBe('B');
			gate.pending = false;
			await act(() => wait.resolve());
			expect(values()).toEqual(['B', unrelated ? 'other' : 'B']);
			await act(() => store.set('C'));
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
	await act(() => store.set('B'));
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
		await act(() => pair.store.set('B'));
		pair.check('A', 'A');
		await act(pair.release);
		pair.check('B', 'B');
		await act(() => pair.store.set('C'));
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
			await act(() => pair.store.set('B'));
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
			await act(() => pair.store.set('C'));
			expect(pair.values()).toEqual(['C', 'C']);
			for (const commit of commits) expect(['AA', 'BB', 'CC']).toContain(commit);
			expect(pair.errors).toEqual([]);
		} finally {
			pair.root.unmount();
		}
	},
);

// OCTANE DIVERGENCE: a second root can show the new value independently.
it.each(['shared', 'other store'] as const)('releases a removed %s reader', async (kind) => {
	const pair = hydratePair(true, kind, { controls: true });
	const host = document.createElement('div');
	const other = createRoot(host);
	document.body.append(pair.container);
	try {
		await act(() => other.render(client.Reader, { store: pair.store }));
		const first = pair.container.querySelector('output')!;
		const [increment, remove] = pair.container.querySelectorAll('input');
		await act(() => {
			if (kind === 'shared') pair.store.set('B');
			else
				startTransition(() => {
					pair.store.set('B');
					pair.detail.set('B');
				});
		});
		pair.check('A', 'A');
		expect(host.querySelector('output')?.textContent).toBe('B');
		await act(() => increment.click());
		expect(increment.value).toBe('1');
		pair.check('A', 'A');
		await act(() => remove.click());
		expect(pair.container.querySelectorAll('output')).toHaveLength(1);
		expect(pair.container.querySelector('output')).toBe(first);
		expect(first.textContent).toBe('B');
		await act(() => pair.store.set('C'));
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
			await act(() => store.set('B'));
			await act(() => other.set('C'));
			expect(values()).toEqual([repeat ? 'AA' : 'A', 'C', 'A']);
			gate.pending = false;
			await act(() => wait.resolve());
			expect(values()).toEqual([repeat ? 'BB' : 'B', 'C', 'B']);
		} finally {
			root.unmount();
		}
	},
);

it.each([false, true])(
	'forgets a temporary binding from a discarded pass (switch=%s)',
	async (firstPassOnly) => {
		const wait = deferred<void>();
		const gate = { pending: true, promise: wait.promise };
		const container = document.createElement('div');
		container.innerHTML = renderToString(server.SwitchPair, {
			store: server.makeStore(),
			temporary: server.makeStore(),
			firstPassOnly,
		}).html;
		const hosts = () => Array.from(container.querySelectorAll('output'));
		const original = hosts();
		const values = () => hosts().map((node) => node.textContent);
		const store = client.makeStore();
		const temporary = client.makeStore();
		const errors: unknown[] = [];
		const root = hydrateRoot(
			container,
			client.SwitchPair,
			{ store, temporary, gate, firstPassOnly },
			{ onRecoverableError: (error: unknown) => errors.push(error) },
		);
		document.body.append(container);
		try {
			await act(() => {});
			expect(values()).toEqual(['A', 'A']);
			// The retry adopts the same shared store on the client and on the server.
			// A store read only by a discarded pass must still be free to update.
			await act(() => temporary.set('T'));
			await act(() => container.querySelector('button')!.click());
			expect(values()).toEqual(['A', 'A', 'T']);
			await act(() => store.set('B'));
			expect(values()).toEqual(['A', 'A', 'T']);
			gate.pending = false;
			await act(() => wait.resolve());
			expect(values()).toEqual(['B', 'B', 'T']);
			original.forEach((node, i) => expect(hosts()[i]).toBe(node));
			expect(errors).toEqual([]);
		} finally {
			root.unmount();
			if (gate.pending) wait.resolve();
			container.remove();
		}
	},
);

it.each(['urgent', 'linked', 'later'])('releases the second reader first (%s)', async (mode) => {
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
	const onOpen = (reveal: () => void) => {
		if (mode === 'urgent') return reveal();
		startTransition(() => {
			if (mode === 'linked') second.store.set('B');
			reveal();
		});
	};
	const original = container.querySelectorAll('output');
	const root = hydrateRoot(container, client.UnboundPair, { first, second, onOpen });
	const values = () => Array.from(container.querySelectorAll('output'), (node) => node.textContent);
	document.body.append(container);
	try {
		if (mode !== 'linked') await act(() => second.store.set('B'));
		else await act(() => {});
		expect(values()).toEqual(['A', 'A']);
		await act(() => container.querySelector('button')!.click());
		expect(values()).toEqual(mode === 'urgent' ? ['A', 'A', 'A'] : ['A', 'A']);
		// The first gate stays pending. Once identified, the second store need
		// not wait for any remaining unmatched server ids.
		second.gate.pending = false;
		await act(() => wait.resolve());
		expect(values()).toEqual(['A', 'B', 'B']);
		await act(() => second.store.set('C'));
		expect(values()).toEqual(['A', 'C', 'C']);
		original.forEach((node, i) => expect(container.querySelectorAll('output')[i]).toBe(node));
	} finally {
		root.unmount();
		container.remove();
	}
});

function streamView(stream: ReadableStream<Uint8Array>) {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	const container = document.createElement('div');
	document.body.append(container);
	return {
		container,
		values: () => Array.from(container.querySelectorAll('output,i'), (node) => node.textContent),
		async reveal() {
			const { value } = await reader.read();
			container.insertAdjacentHTML('beforeend', decoder.decode(value));
			await act(() => activateStreamedMarkup(container));
		},
		close() {
			container.remove();
			resetStreamRuntimeGlobals();
			return reader.cancel();
		},
	};
}

it('holds a live reader when another segment has since identified its store', async () => {
	const first = deferred<void>();
	const second = deferred<void>();
	const shared = { store: server.makeStore(), nested: true };
	const stream = await renderToReadableStream(server.UnboundPair, {
		first: { ...shared, slow: first.promise },
		second: { ...shared, slow: second.promise },
	});
	const { container, values, reveal, close } = streamView(stream);
	const wait = deferred<void>();
	const gate = { pending: true, promise: wait.promise };
	const store = client.makeStore();
	const visible = { store, nested: true, slow: new Promise<void>(() => {}) };
	const blocked = { ...visible, gate, slow: new Promise<void>(() => {}) };
	let root: ReturnType<typeof hydrateRoot> | undefined;
	try {
		await reveal();
		root = hydrateRoot(container, client.UnboundPair, { first: visible, second: blocked });
		await act(() => store.set('B'));
		await act(() => container.querySelector('button')!.click());
		expect(values()).toEqual(['Inner', 'Inner', 'B']);
		first.resolve();
		await reveal();
		expect(values()).toEqual(['B', 'Inner', 'B']);
		second.resolve();
		await reveal();
		expect(values()).toEqual(['A', 'A', 'A']);
		gate.pending = false;
		await act(() => wait.resolve());
		expect(values()).toEqual(['B', 'B', 'B']);
	} finally {
		root?.unmount();
		await close();
	}
});

it('holds a reader that was live before the parent of a streamed boundary arrived', async () => {
	const outer = deferred<void>();
	const inner = deferred<void>();
	const serverGate = { pending: true, promise: outer.promise };
	const props = { early: true, nested: true, unrelated: false };
	const stream = await renderToReadableStream(server.Pair, {
		...props,
		store: server.makeStore(),
		gate: serverGate,
		slow: inner.promise,
	});
	const { container, values, reveal, close } = streamView(stream);
	const store = client.makeStore();
	const wait = deferred<void>();
	const gate = { pending: true, promise: wait.promise };
	const errors: unknown[] = [];
	let root: ReturnType<typeof hydrateRoot> | undefined;
	try {
		await reveal();
		root = hydrateRoot(
			container,
			client.Pair,
			{ ...props, store, gate, slow: new Promise<void>(() => {}) },
			{ onRecoverableError: (error: unknown) => errors.push(error) },
		);
		await act(() => store.set('B'));
		expect(values()).toEqual(['B', 'Loading']);

		serverGate.pending = false;
		outer.resolve();
		await reveal();
		expect(values()).toEqual(['B', 'Inner']);

		inner.resolve();
		await reveal();
		expect(values()).toEqual(['A', 'A']);
		gate.pending = false;
		await act(() => wait.resolve());
		expect(values()).toEqual(['B', 'B']);
		expect(errors).toEqual([]);
	} finally {
		root?.unmount();
		await close();
	}
});

it('rejects writes during both server and client rendering', () => {
	function probe(store: ReturnType<typeof client.makeStore>) {
		return {
			store,
			probe: vi.fn(() => {
				expect(() => store.set('B')).toThrow(ServerSignals.SignalWriteError);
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
