import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot, flushSync, startTransition } from '../src/index.js';
import { installTestClock } from '../src/testing.js';
import { act } from './_helpers.js';
import {
	CardPage,
	PanelPage,
	SearchesPage,
	TitlePage,
	type Remote,
} from './_fixtures/transition-waiting-root.tsrx';

afterEach(() => vi.restoreAllMocks());

// A component that loads data without a @try around it makes the whole root wait.
// The render that shows isPending falling is then dropped, and the root renders
// again when the data arrives.
describe('a transition that starts while the whole page waits for data', () => {
	function open(Page: (props: { remote: Remote; title?: string }) => unknown) {
		// Each row takes 6 ms of a simulated clock. A slice is 5 ms long.
		let time = performance.now();
		vi.spyOn(performance, 'now').mockImplementation(() => time);
		const waits = new Map<string, PromiseWithResolvers<string>>();
		const wait = (key: string) => {
			if (!waits.has(key)) waits.set(key, Promise.withResolvers<string>());
			return waits.get(key)!;
		};
		const remote = {
			set: {},
			load: (key) => wait(key).promise,
			work: () => {
				time += 6;
			},
		} as Remote;
		const container = document.createElement('div');
		const root = createRoot(container);
		root.render(Page as any, { remote });
		return {
			remote,
			show: (title: string) => root.render(Page as any, { remote, title }),
			answer: (key: string) => wait(key).resolve(`${key} data`),
			text: () =>
				[...container.querySelectorAll('h1, h2, p')].map((node) => node.textContent).join(', '),
			unmount: () => root.unmount(),
		};
	}

	it('ends, next to a part that opens with an initial deferred value', async () => {
		const { remote, answer, text, unmount } = open(PanelPage);
		await act(() => {});
		await act(() => {
			flushSync(() => {
				remote.set.open(false);
				remote.set.tab('second');
			});
			flushSync(() => remote.set.open(true));
		});
		await act(() => remote.start(() => remote.set.count(2)));
		await act(() => answer('second'));
		expect(text()).toBe('idle, second, second data, count 2');
		unmount();
	});

	// No act(), as in a browser. The clock runs the work that is due, but no timers.
	async function openWithClock(Page: Parameters<typeof open>[0] = CardPage) {
		const clock = installTestClock();
		const { remote, show, answer, text, unmount } = open(Page);
		const step = async (action: () => void) => {
			action();
			await clock.advance(0);
		};
		await step(() => {});
		return {
			remote,
			show,
			answer,
			step,
			text: async () => {
				await clock.settle();
				return text();
			},
			close: () => {
				unmount();
				clock.uninstall();
			},
		};
	}

	it('ends, after more updates of the parts that wait', async () => {
		const { remote, answer, step, text, close } = await openWithClock();
		try {
			await step(() => flushSync(() => remote.set.left('old')));
			await step(() => remote.start(() => remote.set.count(2)));
			await step(() => startTransition(() => remote.set.tab('second')));
			await step(() => {
				flushSync(() => remote.set.left('new'));
				flushSync(() => remote.set.tab('third'));
			});
			await step(() => {
				answer('second');
				answer('new');
			});
			await step(() => answer('third'));
			expect(await text()).toBe('idle, third, third data, new data, count 2, card none');
		} finally {
			close();
		}
	});

	it('shows a search whose data arrives after that of the page', async () => {
		const { remote, answer, text, unmount } = open(SearchesPage);
		await act(() => {});
		await act(() =>
			flushSync(() => {
				remote.set.left('second');
				remote.set.right('third');
			}),
		);
		await act(() => remote.set.card('card'));
		// The data of the third tab is no longer needed, and never comes.
		await act(() => flushSync(() => remote.set.right('first')));
		await act(() => answer('card'));
		expect(text()).toBe('first data, first data, card data');
		await act(() => answer('second'));
		expect(text()).toBe('second data, first data, card data');
		unmount();
	});

	it('shows an ordinary update with its data, although a transition still waits', async () => {
		const { remote, answer, text, unmount } = open(SearchesPage);
		await act(() => {});
		await act(() => startTransition(() => remote.set.left('second')));
		await act(() => remote.set.card('card'));
		await act(() => answer('card'));
		expect(text()).toBe('first data, first data, card data');
		await act(() => answer('second'));
		expect(text()).toBe('second data, first data, card data');
		unmount();
	});

	it('shows a transition with its data, although a search still waits', async () => {
		const { remote, answer, text, unmount } = open(CardPage);
		await act(() => {});
		await act(() => flushSync(() => remote.set.tab('second')));
		await act(() => remote.start(() => remote.set.left('left')));
		await act(() => remote.set.count(2));
		await act(() => answer('left'));
		expect(text()).toBe('idle, first, first data, left data, count 2, card none');
		await act(() => answer('second'));
		expect(text()).toBe('idle, second, second data, left data, count 2, card none');
		unmount();
	});

	it('ends, when the data of the page arrives before that of the search and of a card', async () => {
		const { remote, answer, text, unmount } = open(CardPage);
		await act(() => {});
		await act(() => flushSync(() => remote.set.tab('second')));
		await act(() => {
			remote.start(() => remote.set.left('closed'));
			flushSync(() => {
				remote.set.left('left');
				remote.set.right('right');
			});
		});
		await act(() => answer('left'));
		await act(() => answer('right'));
		await act(() => answer('second'));
		expect(text()).toBe('idle, second, second data, left data, count 1, right data');
		unmount();
	});

	// Its last render goes with one of the transition that waits, which is dropped.
	it('ends, although another one of the same component still waits', async () => {
		const { remote, show, answer, step, text, close } = await openWithClock(TitlePage);
		try {
			await step(() => startTransition(() => remote.set.tab('second')));
			await step(() => flushSync(() => remote.start(() => show('new title'))));
			expect(await text()).toBe('idle, new title, first data');
			await step(() => answer('second'));
			expect(await text()).toBe('idle, new title, second data');
		} finally {
			close();
		}
	});
});
