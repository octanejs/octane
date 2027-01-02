import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot, flushSync, startTransition, type Root } from '../src/index.js';
import { createScope } from 'octane/signals';
import { act } from './_helpers.js';
import {
	LayoutPart,
	Part,
	SignalPart,
	StorePart,
	TwoWaits,
	type Page,
} from './_fixtures/transition-two-roots.tsrx';

afterEach(() => vi.restoreAllMocks());

// One transition changes two roots, and each of them needs data of its own. A root
// shows the transition once its own data is there, as in React. isPending waits for
// both, unlike in React.
function open(Component: (props: any) => unknown, more: object = {}) {
	// Each row takes 6 ms of a simulated clock. A slice is 5 ms long.
	let time = performance.now();
	vi.spyOn(performance, 'now').mockImplementation(() => time);
	const waits = new Map<string, PromiseWithResolvers<string>>();
	const wait = (key: string) => {
		if (!waits.has(key)) waits.set(key, Promise.withResolvers<string>());
		return waits.get(key)!;
	};
	const page: Page = {
		setState: {},
		start: {},
		load: (key) => wait(key).promise,
		work: () => void (time += 6),
	};
	const parts: Record<string, { root: Root; container: HTMLElement }> = {};
	for (const name of ['A', 'B']) {
		const container = document.createElement('div');
		parts[name] = { root: createRoot(container), container };
		parts[name].root.render(Component as any, { ...more, name, page });
	}
	return {
		page,
		/** Give the root a new label, by one of the two ways to change it. */
		change(name: string, how: string, label = 'new') {
			if (how === 'state') page.setState[name](label);
			else parts[name].root.render(Component as any, { ...more, name, page, label });
		},
		answer: (key: string) => wait(key).resolve(`data of ${key}`),
		unmount: (name: string) => parts[name].root.unmount(),
		text: (name: string) =>
			[...parts[name].container.querySelectorAll('h1, p, b, i')]
				.map((node) => node.textContent)
				.join(', '),
		close: () => Object.values(parts).forEach(({ root }) => root.unmount()),
	};
}

const WAYS = ['root.render', 'state'];

describe.each(WAYS.flatMap((a) => WAYS.map((b) => [a, b])))(
	'a transition that changes root A by %s and root B by %s',
	(a, b) => {
		const ways: Record<string, string> = { A: a, B: b };
		async function begin(first: string) {
			const page = open(Part);
			await act(() => {});
			const second = first === 'A' ? 'B' : 'A';
			await act(() =>
				page.page.start[first](() => {
					page.change('A', ways.A);
					page.change('B', ways.B);
				}),
			);
			expect(page.text(first)).toBe('old, pending, no data');
			expect(page.text(second)).toBe('old, idle, no data');
			return { page, first, second };
		}

		it.each(['A', 'B'])('shows each root with its data, root %s first', async (name) => {
			const { page, first, second } = await begin(name);
			await act(() => page.answer(`${first} new`));
			expect(page.text(first)).toBe(`new, pending, data of ${first} new`);
			expect(page.text(second)).toBe('old, idle, no data');
			await act(() => page.answer(`${second} new`));
			expect(page.text(first)).toBe(`new, idle, data of ${first} new`);
			expect(page.text(second)).toBe(`new, idle, data of ${second} new`);
			page.close();
		});

		it.each(['A', 'B'])('ends when the other root answers while root %s renders', async (name) => {
			const { page, first, second } = await begin(name);
			const work = page.page.work;
			const seen: string[] = [];
			page.page.work = (root, label) => {
				work(root, label);
				if (root === first && label === 'new') page.answer(`${second} new`);
				seen.push(`${page.text(first)} | ${page.text(second)}`);
			};
			await act(() => page.answer(`${first} new`));
			// isPending never falls before both roots show.
			expect(seen.filter((text) => text.includes('old') && !text.includes('pending'))).toEqual([]);
			expect(page.text(first)).toBe(`new, idle, data of ${first} new`);
			expect(page.text(second)).toBe(`new, idle, data of ${second} new`);
			page.close();
		});

		it.each(['A', 'B'])(
			'ends when the root without data goes away, root %s stays',
			async (name) => {
				const { page, first, second } = await begin(name);
				await act(() => page.answer(`${first} new`));
				expect(page.text(first)).toBe(`new, pending, data of ${first} new`);
				await act(() => page.unmount(second));
				expect(page.text(first)).toBe(`new, idle, data of ${first} new`);
				page.close();
			},
		);
	},
);

describe('two transitions of one useTransition that wait in one root', () => {
	async function begin() {
		const page = open(TwoWaits);
		await act(() => page.change('A', 'root.render', 'old'));
		await act(() => page.page.start.A(() => page.change('A', 'root.render')));
		await act(() => page.page.start.A(() => page.change('A', 'state')));
		expect(page.text('A')).toBe('old and old, pending, no data, no data');
		return page;
	}

	it.each([
		['root.render', 'props new', 'state new'],
		['state', 'state new', 'props new'],
	])('show together when the data of the %s comes first', async (_, first, second) => {
		const page = await begin();
		await act(() => page.answer(first));
		expect(page.text('A')).toBe('old and old, pending, no data, no data');
		await act(() => page.answer(second));
		expect(page.text('A')).toBe('new and new, idle, data of props new, data of state new');
		page.close();
	});

	it('show the root.render when an update takes back what the other waits for', async () => {
		const page = await begin();
		await act(() => page.answer('props new'));
		await act(() => page.change('A', 'state', 'old'));
		expect(page.text('A')).toBe('new and old, idle, data of props new, no data');
		page.close();
	});
});

describe('a transition over two roots that also changes what both read', () => {
	it.each(WAYS)('shows a signal in both at once, with a change by %s', async (how) => {
		const shared$ = createScope({ scopeKey: 'two-roots' }).signal$('shared', 'old signal');
		const page = open(SignalPart, { shared$ });
		// Both roots render in one slice.
		page.page.work = () => {};
		await act(() => {});
		await act(() =>
			page.page.start.A(() => {
				shared$.set('new signal');
				page.change('A', how);
				page.change('B', how);
			}),
		);
		await act(() => page.answer('A new'));
		expect(page.text('A')).toBe('old signal, old, pending, no data');
		expect(page.text('B')).toBe('old signal, old, idle, no data');
		await act(() => page.answer('B new'));
		expect(page.text('A')).toBe('new signal, new, idle, data of A new');
		expect(page.text('B')).toBe('new signal, new, idle, data of B new');
		page.close();
	});

	it('never shows two values of a store in one root', async () => {
		let value = 'old store';
		const listeners = new Set<() => void>();
		const store = {
			get: () => value,
			subscribe: (listener: () => void) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
		};
		const set = (next: string) => {
			value = next;
			listeners.forEach((listener) => listener());
		};
		const page = open(StorePart, { store });
		await act(() => {});
		await act(() =>
			startTransition(() => {
				set('new store');
				page.change('A', 'root.render');
				page.change('B', 'root.render');
			}),
		);
		await act(() => page.answer('A new'));
		expect(page.text('A')).toBe('new store, new, idle, data of A new, new store');
		expect(page.text('B')).toBe('old store, old, idle, no data');
		await act(() => set('newest store'));
		expect(page.text('A')).toBe('newest store, new, idle, data of A new, newest store');
		expect(page.text('B')).toBe('newest store, old, idle, no data');
		await act(() => page.answer('B new'));
		expect(page.text('A')).toBe('newest store, new, idle, data of A new, newest store');
		expect(page.text('B')).toBe('newest store, new, idle, data of B new, newest store');
		page.close();
	});
});

describe('a transition that waits while something else updates its root', () => {
	async function begin() {
		const visible$ = createScope({ scopeKey: 'waits' }).signal$('visible', true);
		const on = { effect: () => {} };
		const page = open(LayoutPart, { visible$, effect: () => on.effect() });
		await act(() => {});
		const hide = () => visible$.set(false);
		return { page, hide, on, count: () => page.page.setState.count('') };
	}

	it.each(['state', 'signal'])(
		'ends when a layout effect writes a %s that ends its wait',
		async (how) => {
			const { page, hide, on, count } = await begin();
			await act(() => page.page.start.A(() => page.change('A', 'state')));
			expect(page.text('A')).toBe('old 0, pending, no data');
			on.effect = () => (how === 'state' ? page.change('A', 'state', 'old') : hide());
			await act(() => flushSync(count));
			expect(page.text('A')).toBe(how === 'state' ? 'old 1, idle, no data' : 'new 1, idle, hidden');
			page.close();
		},
	);

	it('shows what its callback sets after it took a change back', async () => {
		const { page, count } = await begin();
		await act(() => {
			count();
			page.page.start.A(() => {
				page.change('A', 'state');
				page.change('A', 'state', 'old');
				flushSync(() => {});
				page.change('A', 'state');
			});
		});
		expect(page.text('A')).toBe('old 1, pending, no data');
		await act(() => page.answer('A new'));
		expect(page.text('A')).toBe('new 1, idle, data of A new');
		page.close();
	});

	it('shows what its Action sets after it took a change back', async () => {
		const { page, count } = await begin();
		const gate = Promise.withResolvers<void>();
		await act(() =>
			page.page.start.A(async () => {
				page.change('A', 'state');
				page.change('A', 'state', 'old');
				await gate.promise;
				startTransition(() => page.change('A', 'state'));
			}),
		);
		await act(() => flushSync(count));
		expect(page.text('A')).toBe('old 1, pending, no data');
		await act(() => gate.resolve());
		expect(page.text('A')).toBe('old 1, pending, no data');
		await act(() => page.answer('A new'));
		expect(page.text('A')).toBe('new 1, idle, data of A new');
		page.close();
	});
});
