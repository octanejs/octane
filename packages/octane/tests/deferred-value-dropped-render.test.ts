import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, startTransition } from '../src/index.js';
import { act, mount } from './_helpers.js';
import { Hideable, Page, type Remote, Tabs } from './_fixtures/deferred-value-dropped-render.tsrx';

afterEach(() => vi.restoreAllMocks());

// A card that loads data without a @try around it makes the whole root wait: its
// render is dropped. The transitions here take several slices, and a deferred
// value gets its turn between two of them.
describe('a deferred value next to a component that waits for data', () => {
	async function open(App: (props: any) => unknown, props?: { mode: 'visible' | 'hidden' }) {
		// Each component takes 6 ms of a simulated clock. A slice is 5 ms long.
		let time = performance.now();
		vi.spyOn(performance, 'now').mockImplementation(() => time);
		const waits = new Map<string, PromiseWithResolvers<string>>();
		const wait = (key: string) => {
			if (!waits.has(key)) waits.set(key, Promise.withResolvers<string>());
			return waits.get(key)!;
		};
		let copies = 0;
		const remote: Remote = {
			set: {},
			load: (key) => wait(key).promise,
			work(name) {
				time += 6;
				if (name === 'copy') copies++;
			},
		};
		const page = mount(App as any, { remote, ...props });
		await act(() => {});
		copies = 0;
		const answer = (key: string) => wait(key).resolve(`${key} data`);
		return {
			set: remote.set,
			answer,
			arrive: (key: string) => act(() => answer(key)),
			copies: () => copies,
			text: () => page.container.textContent!.trim(),
			unmount: page.unmount,
		};
	}

	it.each([
		['before', false],
		['after', true],
	])(
		'catches up when an update drops a transition that had it (changed %s the data arrived)',
		async (_when, dataFirst) => {
			const { set, answer, arrive, text, unmount } = await open(Page);
			await act(() => startTransition(() => set.left('slow')));
			if (dataFirst) answer('slow');
			flushSync(() => set.tab('second'));
			if (!dataFirst) answer('slow');
			flushSync(() => set.right('other'));
			await new Promise((done) => setTimeout(done, 20));
			await arrive('other');
			expect(text()).toBe('second second slow data other data');
			unmount();
		},
	);

	it.each([
		['hides', 'visible', 'hidden'],
		['shows', 'hidden', 'visible'],
	] as const)('catches up in a part that a waiting transition %s', async (_name, before, after) => {
		const { set, arrive, text, unmount } = await open(Hideable, { mode: before });
		await act(() => {
			flushSync(() => set.left('slow'));
			startTransition(() => set.mode(after));
		});
		await act(() => flushSync(() => set.tab('second')));
		await arrive('slow');
		expect(text()).toBe('second second slow data closed');
		unmount();
	});

	it.each([
		['newest', ['third', 'second']],
		['oldest', ['second', 'third']],
	])('shows its data after another update, with the %s data first', async (_first, order) => {
		const { set, arrive, text, unmount } = await open(Tabs);
		for (const tab of ['second', 'third']) await act(() => flushSync(() => set.tab(tab)));
		await act(() => flushSync(() => set.note('written')));
		for (const key of order) await arrive(key);
		expect(text()).toBe('third third third data writtenclosed');
		unmount();
	});

	it('shows its data when a card beside it loads as the tab changes', async () => {
		const { set, answer, arrive, text, unmount } = await open(Tabs);
		await act(() => flushSync(() => set.tab('second')));
		await act(() => startTransition(() => set.left('slow')));
		await act(() => {
			flushSync(() => set.tab('third'));
			answer('slow');
		});
		for (const key of ['second', 'third']) await arrive(key);
		expect(text()).toBe('third third third data emptyslow data');
		unmount();
	});

	it('shows the data of each tab when a transition opens the next one before it arrives', async () => {
		const { set, arrive, text, unmount } = await open(Tabs);
		await act(() => flushSync(() => set.tab('second')));
		await act(() => startTransition(() => set.tab('third')));
		await arrive('second');
		expect(text()).toBe('second second second data emptyclosed');
		await arrive('third');
		expect(text()).toBe('third third third data emptyclosed');
		unmount();
	});

	it('does not render again and again while a card and three tabs wait for data', async () => {
		const { set, arrive, copies, text, unmount } = await open(Tabs);
		await act(() => flushSync(() => set.tab('second')));
		await act(() => flushSync(() => set.left('slow')));
		await act(() => flushSync(() => set.tab('third')));
		set.start(() => set.tab('fourth'));
		await new Promise((done) => setTimeout(done, 20));
		for (const key of ['fourth', 'slow', 'second']) await arrive(key);
		expect(text()).toBe('fourth fourth fourth data emptyslow data');
		expect(copies()).toBeLessThan(20);
		unmount();
	});

	describe('in a hidden part, does not render again and again until the data arrives', () => {
		it('when a transition changes the value', async () => {
			const { set, arrive, copies, text, unmount } = await open(Hideable, { mode: 'hidden' });
			await act(() => {
				flushSync(() => set.left('slow'));
				startTransition(() => set.tab('second'));
			});
			await arrive('slow');
			expect(text()).toBe('second second slow data closed');
			expect(copies()).toBeLessThan(10);
			unmount();
		});

		it('when a transition hides it and changes the value', async () => {
			const { set, arrive, copies, text, unmount } = await open(Hideable, { mode: 'visible' });
			await act(() => {
				flushSync(() => set.left('slow'));
				startTransition(() => {
					set.mode('hidden');
					set.tab('second');
				});
			});
			await arrive('slow');
			expect(text()).toBe('second second slow data closed');
			expect(copies()).toBeLessThan(10);
			unmount();
		});

		it('when only the first of two cards has its data', async () => {
			const { set, arrive, copies, text, unmount } = await open(Hideable, { mode: 'hidden' });
			await act(() =>
				startTransition(() => {
					set.tab('second');
					set.left('slow');
					set.right('other');
				}),
			);
			await arrive('slow');
			await arrive('other');
			expect(text()).toBe('second second slow data other data');
			expect(copies()).toBeLessThan(10);
			unmount();
		});
	});
});
