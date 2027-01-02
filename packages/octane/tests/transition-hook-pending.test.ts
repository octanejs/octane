import { describe, expect, it } from 'vitest';
import { createRoot, flushSync, startTransition } from '../src/index.js';
import { act, mount } from './_helpers';
import {
	ButtonPage,
	MemoSearchPage,
	PageWithDialog,
	PendingPair,
	type SearchControls,
	SearchPage,
	SlowPage,
	type Start,
} from './_fixtures/transition-hook-pending.tsrx';

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function mountPair() {
	let first!: Start;
	let second!: Start;
	const root = mount(PendingPair, {
		bind: (a, b) => {
			first = a;
			second = b;
		},
	});
	return {
		root,
		first: (fn: Parameters<Start>[0]) => first(fn),
		second: (fn: Parameters<Start>[0]) => second(fn),
	};
}

// React parity: a hook's isPending covers every Action it started and falls
// only when the last of them settles, however the Actions overlap or nest.
describe('useTransition pending ownership across overlapping Actions', () => {
	it('stays pending until the last of two overlapping Actions from one hook settles', async () => {
		const a = deferred();
		const b = deferred();
		const { root, first } = mountPair();
		try {
			await act(() => first(() => a.promise));
			await act(() => first(() => b.promise));
			expect(root.find('span').textContent).toBe('true:false');
			await act(async () => {
				a.resolve();
				await a.promise;
			});
			expect(root.find('span').textContent).toBe('true:false');
			await act(async () => {
				b.resolve();
				await b.promise;
			});
			expect(root.find('span').textContent).toBe('false:false');
		} finally {
			a.resolve();
			b.resolve();
			await act(() => {});
			root.unmount();
		}
	});

	it('shares one pending window between a hook and a second hook started inside its Action', async () => {
		const inner = deferred();
		const { root, first, second } = mountPair();
		try {
			await act(() => first(() => second(() => inner.promise)));
			expect(root.find('span').textContent).toBe('true:true');
			await act(async () => {
				inner.resolve();
				await inner.promise;
			});
			expect(root.find('span').textContent).toBe('false:false');
		} finally {
			inner.resolve();
			await act(() => {});
			root.unmount();
		}
	});

	it('counts a hook once however many nested starts it performs inside its own Action', async () => {
		const outer = deferred();
		const { root, first } = mountPair();
		try {
			await act(() =>
				first(async () => {
					first(() => {});
					first(() => {});
					await outer.promise;
				}),
			);
			expect(root.find('span').textContent).toBe('true:false');
			await act(async () => {
				outer.resolve();
				await outer.promise;
			});
			expect(root.find('span').textContent).toBe('false:false');
		} finally {
			outer.resolve();
			await act(() => {});
			root.unmount();
		}
	});

	it('settles an Action whose starting hook unmounted before it finished', async () => {
		const pending = deferred();
		const { root, first } = mountPair();
		let unmounted = false;
		try {
			await act(() => first(() => pending.promise));
			expect(root.find('span').textContent).toBe('true:false');
			root.unmount();
			unmounted = true;
			await act(async () => {
				pending.resolve();
				await pending.promise;
			});
			expect(root.container.innerHTML).toBe('');
		} finally {
			pending.resolve();
			await act(() => {});
			if (!unmounted) root.unmount();
		}
	});
});

// The search defers its query, so its results load in the background. A transition's
// last render shows isPending falling and reaches the search, which still waits: the
// transition waits with it, as in React, and shows once the results arrive.
describe('a transition that starts while a deferred value loads', () => {
	/** Real timers and no act(), as in a browser. Gives the transition time to render and wait. */
	const settle = () => new Promise<void>((done) => setTimeout(done, 40));

	async function open(Page: typeof SearchPage = SearchPage) {
		const waits = new Map<string, PromiseWithResolvers<string>>();
		const loads: string[] = [];
		const load = (query: string) => {
			loads.push(query);
			if (!waits.has(query)) waits.set(query, Promise.withResolvers<string>());
			return waits.get(query)!.promise;
		};
		const controls = {} as SearchControls;
		const container = document.createElement('div');
		const root = createRoot(container);
		root.render(Page, { controls, load });
		const text = () =>
			[...container.querySelectorAll('h1, li, p')].map((node) => node.textContent).join(', ');
		const step = async (action: () => void, expected: string | null) => {
			action();
			await settle();
			if (expected !== null) await expect.poll(text).toBe(expected);
		};
		await expect.poll(text).toBe('note, results a, count 1');
		await step(() => controls.setQuery('b'), 'note, results a, count 1');
		return {
			controls,
			loads,
			step,
			arrive: (query: string, expected: string | null) =>
				step(() => waits.get(query)!.resolve(`results ${query}`), expected),
			unmount: () => root.unmount(),
		};
	}

	type Row = [
		name: string,
		update: (controls: SearchControls) => void,
		waiting: string,
		arrived: string,
	];
	it.each<Row>([
		[
			'of a child, by a hook above the search',
			({ startPage, setCount }) => startPage(() => setCount(2)),
			'note pending, results a, count 1',
			'note, results b, count 2',
		],
		[
			'of a child, by startTransition',
			({ setCount }) => startTransition(() => setCount(2)),
			'note, results a, count 2',
			'note, results b, count 2',
		],
		[
			'of the component that has the hook',
			({ startPage, setNote }) => startPage(() => setNote('new note')),
			'note pending, results a, count 1',
			'new note, results b, count 1',
		],
		[
			'of a child with a hook of its own',
			({ startCount, setCount }) => startCount(() => setCount(2)),
			'note, results a, count 2',
			'note, results b, count 2',
		],
		[
			'that changes nothing',
			({ startPage }) => startPage(() => {}),
			'note pending, results a, count 1',
			'note, results b, count 1',
		],
	])('shows an update %s', async (_name, update, waiting, arrived) => {
		const { controls, step, arrive, unmount } = await open();
		await step(() => update(controls), waiting);
		await arrive('b', arrived);
		unmount();
	});

	it('shows an update with the newest results when the older ones never arrive', async () => {
		const { controls, step, arrive, unmount } = await open();
		const waiting = 'note pending, results a, count 1';
		await step(() => controls.startPage(() => controls.setCount(2)), waiting);
		await step(() => controls.setQuery('c'), waiting);
		await arrive('c', 'note, results c, count 2');
		unmount();
	});

	it('renders the newest results once when the older ones never arrive', async () => {
		const { controls, loads, step, arrive, unmount } = await open();
		for (const query of ['c', 'd', 'e'])
			await step(() => controls.setQuery(query), 'note, results a, count 1');
		loads.length = 0;
		await arrive('e', 'note, results e, count 1');
		expect(loads).toEqual(['e']);
		unmount();
	});

	it('shows the update of an action when the query changes during it and after it', async () => {
		const { controls, step, arrive, unmount } = await open();
		await arrive('b', 'note, results b, count 1');
		const saved = Promise.withResolvers<void>();
		const save = async () => {
			await saved.promise;
			controls.setCount(2);
		};
		const setQuery = (query: string) => act(() => flushSync(() => controls.setQuery(query)));
		await act(() => startTransition(save));
		await setQuery('c');
		await act(() => saved.resolve());
		await setQuery('d');
		await step(() => {}, 'note, results b, count 2');
		await arrive('d', 'note, results d, count 2');
		unmount();
	});

	it('stays pending until an action that changes the same state ends', async () => {
		const { controls, step, arrive, unmount } = await open();
		await arrive('b', 'note, results b, count 1');
		const saved = Promise.withResolvers<void>();
		const waiting = 'note pending, results b, count 1';
		const update = () => {
			controls.setCount(2);
			controls.setQuery('c');
		};
		const save = async () => {
			controls.setQuery('d');
			await saved.promise;
			startTransition(() => controls.setCount(3));
		};
		await step(() => controls.startPage(update), waiting);
		await step(() => startTransition(save), waiting);
		await arrive('c', waiting);
		await step(() => saved.resolve(), waiting);
		await arrive('d', 'note, results d, count 3');
		unmount();
	});

	it('ends when an action sets its state back to what is on screen', async () => {
		const { controls, step, arrive, unmount } = await open();
		await arrive('b', 'note, results b, count 1');
		const saved = Promise.withResolvers<void>();
		const save = () => {
			controls.setQuery('b');
			return saved.promise;
		};
		await step(
			() => controls.startPage(() => controls.setQuery('c')),
			'note pending, results b, count 1',
		);
		await step(() => startTransition(save), 'note, results b, count 1');
		await step(() => saved.resolve(), 'note, results b, count 1');
		unmount();
	});

	it('shows an update when the first query, whose results are there, is back', async () => {
		const { controls, step, unmount } = await open();
		const waiting = 'note pending, results a, count 1';
		await step(() => controls.startPage(() => controls.setCount(2)), waiting);
		await step(() => controls.setQuery('a'), 'note, results a, count 2');
		unmount();
	});

	it('ends a transition that is on screen before the data it waits for is replaced', async () => {
		const { controls, step, arrive, unmount } = await open();
		await arrive('b', 'note, results b, count 1');
		await step(() => {
			controls.startPage(() => controls.setCount(2));
			flushSync(() => controls.setQuery('c'));
		}, null);
		await step(() => controls.setQuery('b'), 'note, results b, count 2');
		unmount();
	});

	it('ends a transition that changes nothing when the data it waits for is replaced', async () => {
		const { controls, step, unmount } = await open();
		await step(() => controls.startPage(() => {}), 'note pending, results a, count 1');
		await step(() => controls.setQuery('a'), 'note, results a, count 1');
		unmount();
	});

	it('shows an update of the page and a child next to a memo search', async () => {
		const { controls, step, arrive, unmount } = await open(MemoSearchPage);
		const update = () => {
			controls.setCount(2);
			controls.setNote('new note');
		};
		await step(() => controls.startPage(update), 'new note, results a, count 2');
		await arrive('b', 'new note, results b, count 2');
		unmount();
	});

	it('shows updates of a child next to a memo search that never gets its data', async () => {
		const { controls, step, unmount } = await open(MemoSearchPage);
		await step(() => controls.startPage(() => controls.setCount(2)), 'note, results a, count 2');
		await step(() => startTransition(() => controls.setCount(3)), 'note, results a, count 3');
		await step(() => controls.setNote('new note'), 'new note, results a, count 3');
		unmount();
	});

	it.each([
		['', 1],
		[' after a transition', 2],
	])('shows results that arrived while the search was hidden%s', async (_name, count) => {
		const { controls, step, arrive, unmount } = await open(MemoSearchPage);
		if (count === 2) controls.startPage(() => controls.setCount(count));
		await settle();
		controls.setHidden(true);
		await settle();
		await arrive('b', null);
		await step(() => controls.setHidden(false), `note, results b, count ${count}`);
		unmount();
	});
});

it('is pending at once when a memo child starts its transition in flushSync', async () => {
	const controls = {} as SearchControls;
	const data = Promise.withResolvers<string>();
	const root = mount(ButtonPage, { controls, load: () => data.promise });
	flushSync(() => controls.startPage(() => controls.setQuery('b')));
	expect(root.container.textContent).toBe('savingresults a');
	await act(() => data.resolve('results b'));
	expect(root.container.textContent).toBe('saveresults b');
	root.unmount();
});

describe('a transition started while the render that ends the last one is paused', () => {
	it('ends, and so does the next one', async () => {
		const controls = {} as SearchControls;
		const container = document.createElement('div');
		const root = createRoot(container);
		const headings: string[] = [];
		let again: (() => void) | null = null;
		const render = (index: number, pending: boolean) => {
			const end = performance.now() + 2;
			while (performance.now() < end);
			if (again !== null && index === 10 && !pending) {
				// The rest of the rows need another slice, and this runs before it.
				setTimeout(again);
				again = null;
			}
		};
		root.render(SlowPage, { controls, render });
		const text = () =>
			[...container.querySelectorAll('h1, p')].map((n) => n.textContent).join(', ');
		await expect.poll(text).toBe('idle, count 1');
		again = () => {
			headings.push(text());
			controls.startPage(() => controls.setCount(3));
		};
		controls.startPage(() => controls.setCount(2));
		await expect.poll(text, { timeout: 5000 }).toBe('idle, count 3');
		expect(headings).toEqual(['pending, count 1']);
		controls.startPage(() => controls.setCount(4));
		await expect.poll(text, { timeout: 5000 }).toBe('idle, count 4');
		root.unmount();
	});
});

// React parity: start keeps working after its component is gone.
describe('useTransition start of a removed component', () => {
	function mountClosed() {
		let start!: Start;
		let setOpen!: (open: boolean) => void;
		let setResult!: (result: string) => void;
		const root = mount(PageWithDialog, {
			bindStart: (value) => {
				start = value;
			},
			bind: (open, result) => {
				setOpen = open;
				setResult = result;
			},
		});
		return {
			root,
			close: () => act(() => setOpen(false)),
			start: (fn: Parameters<Start>[0]) => start(fn),
			setResult: (result: string) => setResult(result),
		};
	}

	it('runs its function, which updates another component', async () => {
		const { root, close, start, setResult } = mountClosed();
		try {
			await close();
			expect(root.find('main').querySelector('dialog')).toBe(null);
			await act(() => start(() => setResult('saved')));
			expect(root.find('p').textContent).toBe('saved:false');
		} finally {
			root.unmount();
		}
	});

	it('runs an async Action, whose later update shows', async () => {
		const saved = deferred();
		const { root, close, start, setResult } = mountClosed();
		try {
			await close();
			await act(() =>
				start(async () => {
					await saved.promise;
					setResult('saved');
				}),
			);
			expect(root.find('p').textContent).toBe('none:false');
			await act(async () => {
				saved.resolve();
				await saved.promise;
			});
			expect(root.find('p').textContent).toBe('saved:false');
		} finally {
			saved.resolve();
			await act(() => {});
			root.unmount();
		}
	});

	it('runs when the component closes in the same event', async () => {
		const { root, start, setResult } = mountClosed();
		const page = mountClosed();
		try {
			await act(async () => {
				await page.close();
				page.start(() => page.setResult('saved'));
			});
			expect(page.root.find('p').textContent).toBe('saved:false');
			await act(() => start(() => setResult('open')));
			expect(root.find('p').textContent).toBe('open:false');
		} finally {
			page.root.unmount();
			root.unmount();
		}
	});
});
