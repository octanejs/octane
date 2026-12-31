import { describe, expect, it } from 'vitest';
import { createRoot, flushSync, startTransition, type ComponentBody } from '../src/index.js';
import {
	getTransitionFallbackTimeout,
	setTransitionFallbackTimeout,
} from '../src/internal/client.js';
import { act } from './_helpers';
import {
	CaughtInPanel,
	CaughtInside,
	CaughtOutside,
	InsideTransition,
	NotCaught,
	PassedOn,
	type Setters,
} from './_fixtures/hidden-retry-error.tsrx';

function visibleText(node: Node): string {
	if (node instanceof Text) return node.data;
	if (node instanceof HTMLElement && node.style.display === 'none') return '';
	return Array.from(node.childNodes, visibleText).filter(Boolean).join(', ');
}

/** Open a page whose orders and total can each wait for a request. */
function open(Page: ComponentBody<any>, props: object = {}) {
	const requests = new Map<string, PromiseWithResolvers<string>>();
	const request = (key: string) => {
		if (!requests.has(key)) requests.set(key, Promise.withResolvers<string>());
		return requests.get(key)!;
	};
	const set = {} as Setters;
	const errors: string[] = [];
	const log: string[] = [];
	const container = document.createElement('div');
	document.body.append(container);
	const root = createRoot(container, {
		onUncaughtError: (error) => errors.push((error as Error).message),
		onCaughtError: (error) => log.push((error as Error | undefined)?.message ?? 'no reason'),
	});
	// The reason of a failure has no key, so each request for it is a new one.
	let reasons = 0;
	const load = (key: string) => {
		if (key.startsWith('!')) throw new Error(`${key.slice(1)} failed`);
		return request(key === 'reason' ? `${key} ${++reasons}` : key).promise;
	};
	flushSync(() => root.render(Page, { ...props, set, load, log }));
	return {
		set,
		errors,
		log,
		request,
		text: () => visibleText(container),
		click: () => container.querySelector('button')!.click(),
		close() {
			root.unmount();
			container.remove();
		},
	};
}

/** Lets work outside of act() finish, but not the time that a failed retry waits. */
const task = () => new Promise((resolve) => setTimeout(resolve, 5));

// A failed request retries the outer boundary, which can still wait for other data.
// React 19.2.8 then shows nothing of that retry and starts the next one anew.
describe('an inner request that fails while the outer @try shows its fallback', () => {
	it.each(['list', 'orders'] as const)('shows the data of a new request (%s)', async (source) => {
		const page = open(CaughtInside);
		try {
			await act(() => page.set[source]('a'));
			expect(page.text()).toBe('Loading orders, no total');
			await act(() => page.set.total('t'));
			expect(page.text()).toBe('Loading');
			await act(() => page.request('a').reject(new Error('orders failed')));
			expect(page.text()).toBe('Loading');
			await act(() => page.set[source]('b'));
			await act(() => page.request('t').resolve('total'));
			expect(page.text()).toBe('Loading orders, total');
			await act(() => page.request('b').resolve('orders b'));
			expect(page.text()).toBe('orders b, total');
		} finally {
			page.close();
		}
	});

	const offline = new Error('offline');
	it.each([
		['without a reason', undefined],
		['with an error that another @try has passed on', offline],
	])('shows the data of a new request after one fails %s', async (_, reason) => {
		const other = open(PassedOn, { error: reason ?? null });
		const page = open(CaughtInside);
		try {
			await act(() => page.set.orders('a'));
			await act(() => page.set.total('t'));
			await act(() => page.request('a').reject(reason));
			await act(() => page.set.orders('b'));
			await act(() => page.request('t').resolve('total'));
			await act(() => page.request('b').resolve('orders b'));
			expect(page.text()).toBe('orders b, total');
		} finally {
			page.close();
			other.close();
		}
	});

	it('cleans up and reports the error when it shows', async () => {
		const page = open(CaughtInside);
		try {
			await act(() => page.set.orders('a'));
			await act(() => page.set.total('t'));
			await act(() => page.request('a').reject(new Error('a failed')));
			await act(() => page.set.orders('b'));
			await act(() => page.request('b').reject(new Error('b failed')));
			expect(page.log).toEqual([]);
			await act(() => page.request('t').resolve('total'));
			expect(page.text()).toBe('b failed, total');
			expect(page.log.sort()).toEqual(['b failed', 'error attached', 'orders closed']);
		} finally {
			page.close();
		}
	});

	it('ignores a reset before the error shows', async () => {
		const page = open(CaughtInside, { logRefs: true });
		try {
			await act(() => page.set.orders('a'));
			await act(() => page.set.total('t'));
			await act(() => page.request('a').reject(new Error('a failed')));
			page.log.length = 0;
			await act(() => page.set.reset());
			expect(page.log).toEqual([]);
			expect(page.text()).toBe('Loading');
			await act(() => page.request('t').resolve('total'));
			expect(page.text()).toBe('a failed, total');
			await act(() => page.set.reset());
			expect(page.text()).toBe('no orders, total');
		} finally {
			page.close();
		}
	});

	it('shows the outer @catch at once when the inner one throws', async () => {
		const page = open(CaughtInside, { inCatch: 'throw' });
		try {
			await act(() => page.set.orders('a'));
			await act(() => page.set.total('t'));
			await act(() => page.request('a').reject(new Error('orders failed')));
			expect(page.text()).toBe('orders failed again');
		} finally {
			page.close();
		}
	});

	it('waits for the request of the inner @catch', async () => {
		const page = open(CaughtInside, { inCatch: 'wait' });
		try {
			await act(() => page.set.orders('a'));
			await act(() => page.set.total('t'));
			await act(() => page.request('a').reject(new Error('orders failed')));
			await act(() => page.request('t').resolve('total'));
			expect(page.text()).toBe('Loading');
			await act(() => page.request('reason 1').resolve('reason'));
			expect(page.text()).toBe('reason, total');
		} finally {
			page.close();
		}
	});

	it('shows the data of a new request instead of a @catch that waits', async () => {
		const page = open(CaughtInside, { inCatch: 'wait' });
		try {
			await act(() => page.set.orders('a'));
			await act(() => page.set.total('t'));
			await act(() => page.request('a').reject(new Error('orders failed')));
			await act(() => page.set.orders('b'));
			await act(() => page.request('t').resolve('total'));
			expect(page.text()).toBe('Loading orders, total');
			await act(() => page.request('b').resolve('orders b'));
			expect(page.text()).toBe('orders b, total');
		} finally {
			page.close();
		}
	});

	it('shows the data of a new request after a nested @catch throws', async () => {
		const page = open(CaughtInside, { nested: 'pending' });
		try {
			await act(() => page.set.orders('a'));
			await act(() => page.set.count('c'));
			await act(() => page.set.total('t'));
			await act(() => page.request('a').reject(new Error('orders failed')));
			await act(() => page.set.orders('b'));
			await act(() => page.set.count(''));
			await act(() => page.request('t').resolve('total'));
			await act(() => page.request('b').resolve('orders b'));
			expect(page.text()).toBe('orders b, no count, total');
		} finally {
			page.close();
		}
	});

	it('shows the data of a new request after a nested @catch has waited', async () => {
		const page = open(CaughtInside, { nested: 'pending', inNested: 'wait' });
		try {
			// The whole page renders, so the nested @catch passes its wait on through that render.
			await act(() => page.set.list('!orders'));
			expect(page.text()).toBe('Loading orders, no total');
			await act(() => page.request('reason 1').resolve('reason'));
			await act(() => page.set.count('c'));
			await act(() => page.set.total('t'));
			await act(() => page.request('c').reject(new Error('count failed')));
			await act(() => page.set.count('d'));
			await act(() => page.request('t').resolve('total'));
			await act(() => page.request('d').resolve('count'));
			expect(page.text()).toBe('reason, count, total');
		} finally {
			page.close();
		}
	});

	it('keeps the error that a nested @catch throws', async () => {
		const page = open(CaughtInside, { nested: 'catch' });
		try {
			await act(() => page.set.orders('a'));
			await act(() => page.set.total('t'));
			await act(() => page.request('a').reject(new Error('orders failed')));
			await act(() => page.request('t').resolve('total'));
			expect(page.text()).toBe('orders failed again, total');
		} finally {
			page.close();
		}
	});

	it('keeps the error that a nested @catch throws when the page changes', async () => {
		const page = open(InsideTransition, { nested: 'catch' });
		try {
			await act(() => page.set.orders('a'));
			await act(() => page.set.total('t'));
			await act(() => page.request('a').reject(new Error('orders failed')));
			await act(() => page.set.page(2));
			await act(() => page.request('t').resolve('total'));
			expect(page.text()).toBe('page 2, orders failed again, total, no note');
		} finally {
			page.close();
		}
	});

	it('keeps the error of a render that a nested @catch throws when the page changes', async () => {
		const page = open(InsideTransition, { nested: 'pending' });
		try {
			await act(() => page.set.count('c'));
			await act(() => page.set.total('t'));
			await act(() => page.set.orders('!orders'));
			await act(() => page.set.page(2));
			await act(() => page.request('t').resolve('total'));
			expect(page.text()).toBe('page 2, orders failed again, total, no note');
		} finally {
			page.close();
		}
	});

	it('shows the outer @catch when the inner one throws and other data follows', async () => {
		const page = open(CaughtInside, { inCatch: 'throw' });
		try {
			// Outside act(), a failed retry waits before it shows, like React's.
			flushSync(() => page.set.orders('a'));
			flushSync(() => page.set.total('t'));
			page.request('a').reject(new Error('orders failed'));
			await task();
			expect(page.text()).toBe('Loading');
			page.request('t').resolve('total');
			await expect.poll(() => page.text()).toBe('orders failed again');
		} finally {
			page.close();
		}
	});

	it('keeps the request of the inner @catch when a click brings its data', async () => {
		// A page that has used a transition finishes a retry after the click.
		startTransition(() => {});
		const page = open(CaughtInPanel, {
			inCatch: 'wait',
			onClick: () => page.request('reason 1').resolve('reason'),
		});
		try {
			await act(() => page.set.orders('a'));
			await act(() => page.set.total('t'));
			await act(() => page.request('a').reject(new Error('orders failed')));
			page.click();
			await task();
			await act(() => page.request('t').resolve('total'));
			expect(page.text()).toBe('clicks 1, reason, total');
		} finally {
			page.close();
		}
	});

	it('keeps the request of the inner @catch when a boundary between the two waits', async () => {
		const page = open(CaughtInPanel, { inCatch: 'wait', middle: true });
		try {
			await act(() => page.set.orders('a'));
			await act(() => page.set.count('c'));
			await act(() => page.set.total('t'));
			await act(() => page.request('a').reject(new Error('orders failed')));
			await act(() => page.request('c').resolve('count'));
			await act(() => page.request('t').resolve('total'));
			await act(() => page.request('reason 1').resolve('reason'));
			expect(page.text()).toBe('clicks 0, reason, count, total');
		} finally {
			page.close();
		}
	});

	it('shows the data of a new request that comes with the other data', async () => {
		const page = open(CaughtInPanel);
		try {
			await act(() => page.set.list('a'));
			await act(() => page.set.total('t'));
			await act(() => page.request('a').reject(new Error('orders failed')));
			await act(() => {
				page.request('t').resolve('total');
				page.set.list('b');
			});
			expect(page.text()).toBe('clicks 0, Loading orders, total');
			await act(() => page.request('b').resolve('orders b'));
			expect(page.text()).toBe('clicks 0, no note, orders b, total');
		} finally {
			page.close();
		}
	});

	it.each(['now', 'transition'])('shows the data that a click asks for (%s)', async (kind) => {
		startTransition(() => {});
		const page = open(CaughtInPanel, {
			onClick: () => {
				page.request('t').resolve('total');
				if (kind === 'now') page.set.orders('b');
				else startTransition(() => page.set.orders('b'));
			},
		});
		try {
			await act(() => page.set.orders('a'));
			await act(() => page.set.total('t'));
			await act(() => page.request('a').reject(new Error('orders failed')));
			page.click();
			await task();
			await act(() => page.request('b').resolve('orders b'));
			expect(page.text()).toBe('clicks 1, no note, orders b, total');
		} finally {
			page.close();
		}
	});

	it('starts over with a new context value', async () => {
		const page = open(CaughtInPanel);
		try {
			await act(() => page.set.orders('a'));
			await act(() => page.set.total('t'));
			await act(() => page.request('a').reject(new Error('orders failed')));
			await act(() => page.set.filter('new '));
			await act(() => page.request('t').resolve('total'));
			expect(page.text()).toBe('clicks 0, Loading orders, total');
			await act(() => page.request('new a').resolve('new orders'));
			expect(page.text()).toBe('clicks 0, no note, new orders, total');
		} finally {
			page.close();
		}
	});

	it.each([
		['c', 't', 'Loading'],
		['t', 'c', 'Loading panel, total'],
	])(
		'reports the error only when it shows (a boundary between the two, %s before %s)',
		async (first, second, waiting) => {
			const page = open(CaughtInPanel, { middle: true });
			try {
				await act(() => page.set.orders('a'));
				await act(() => page.set.count('c'));
				await act(() => page.set.total('t'));
				await act(() => page.request('a').reject(new Error('orders failed')));
				await act(() => page.request(first).resolve('ready'));
				expect(page.text()).toBe(`clicks 0, ${waiting.replace('total', 'ready')}`);
				expect(page.log).toEqual([]);
				await act(() => page.request(second).resolve('ready'));
				expect(page.text()).toBe('clicks 0, orders failed, ready, ready');
				expect(page.log.sort()).toEqual(['error attached', 'orders closed', 'orders failed']);
			} finally {
				page.close();
			}
		},
	);

	it('reports the error after the page around it waits too', async () => {
		const page = open(InsideTransition);
		try {
			await act(() => page.set.orders('a'));
			await act(() => page.set.total('t'));
			await act(() => page.request('a').reject(new Error('orders failed')));
			await act(() => {
				page.set.page(2);
				page.set.total('');
				page.set.note('n');
			});
			expect(page.text()).toBe('page 2, Loading page');
			await act(() => page.request('n').resolve('note'));
			expect(page.text()).toBe('page 2, orders failed, no total, note');
			expect(page.log.sort()).toEqual(['error attached', 'orders closed', 'orders failed']);
		} finally {
			page.close();
		}
	});

	it('shows one @catch after a transition that waits for more', async () => {
		const page = open(InsideTransition);
		try {
			await act(() => page.set.orders('a'));
			await act(() => page.set.total('t'));
			await act(() => page.request('a').reject(new Error('orders failed')));
			await act(() => page.set.start(() => page.set.note('n')));
			await act(() => page.request('t').resolve('total'));
			await act(() => page.request('n').resolve('note'));
			expect(page.text()).toBe('page 2, orders failed, total, note');
		} finally {
			page.close();
		}
	});

	it('ends the transition that made the request', async () => {
		const page = open(InsideTransition);
		const timeout = getTransitionFallbackTimeout();
		setTransitionFallbackTimeout(1);
		try {
			await act(() => page.set.start(() => page.set.orders('a')));
			await expect.poll(() => page.text()).toContain('Loading orders');
			await act(() => page.set.total('t'));
			await act(() => page.request('a').reject(new Error('orders failed')));
			await act(() => page.request('t').resolve('total'));
			expect(page.text()).toBe('page 2, orders failed, total, no note');
		} finally {
			setTransitionFallbackTimeout(timeout);
			page.close();
		}
	});

	it('keeps the outer @catch when the other data arrives', async () => {
		const page = open(CaughtOutside);
		try {
			await act(() => page.set.orders('a'));
			await act(() => page.set.total('t'));
			await act(() => page.request('a').reject(new Error('orders failed')));
			expect(page.text()).toBe('orders failed');
			await act(() => page.request('t').resolve('total'));
			expect(page.text()).toBe('orders failed');
		} finally {
			page.close();
		}
	});

	it('shows the outer @catch when nothing else waits any more', async () => {
		const page = open(CaughtOutside, { totalFirst: true });
		try {
			await act(() => page.set.orders('a'));
			await act(() => page.set.total('t'));
			await act(() => page.request('a').reject(new Error('orders failed')));
			expect(page.text()).toBe('Loading');
			await act(() => page.set.total(''));
			expect(page.text()).toBe('orders failed');
		} finally {
			page.close();
		}
	});

	it.each([false, true])(
		'reports an error without a @catch when an update follows it (%s)',
		async (nested) => {
			const page = open(NotCaught, { nested });
			try {
				// Outside act(), a failed retry waits before it shows, like React's.
				flushSync(() => page.set.orders('a'));
				flushSync(() => page.set.total('t'));
				page.request('a').reject(new Error('orders failed'));
				await task();
				expect(page.text()).toBe('Loading');
				flushSync(() => page.set.total('u'));
				page.request('u').resolve('total');
				await expect.poll(() => page.errors).toEqual(['orders failed']);
				expect(page.text()).toBe('');
			} finally {
				page.close();
			}
		},
	);

	it('reports an error without a @catch while a transition of another part waits', async () => {
		const page = open(NotCaught);
		try {
			flushSync(() => {
				startTransition(() => page.set.total('later'));
				page.set.total('now');
			});
			flushSync(() => page.set.orders('a'));
			page.request('a').reject(new Error('orders failed'));
			await task();
			page.request('now').resolve('total');
			page.request('later').resolve('total');
			await expect.poll(() => page.errors).toEqual(['orders failed']);
		} finally {
			page.close();
		}
	});
});
