import { describe, it, expect, vi } from 'vitest';
import { flushSync, startTransition } from '../src/index.js';
import { mount, act } from './_helpers';
import {
	HeldUrgentResuspend,
	HeldUrgentBodyResuspend,
	HeldStateUrgentResuspend,
	FreshUrgentSuspend,
	NestedHolds,
	FailsOnUpdate,
	MarkedHolds,
	GroupedTexts,
	SlowRows,
	DetailAfterTransition,
	type NestedSetters,
	type MarkedName,
	type MarkedSetters,
	type DetailSetters,
	type TextPart,
} from './_fixtures/transition-held-urgent-resuspend.tsrx';

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
function makeRegistry() {
	const d2 = deferred<number>();
	const d3 = deferred<number>();
	const ready = { status: 'fulfilled', value: 1, then() {} } as unknown as PromiseLike<number>;
	return {
		promiseFor: (value: number) => (value === 1 ? ready : value === 2 ? d2.promise : d3.promise),
		d2,
		d3,
	};
}
function makeStore() {
	let value = 1;
	const listeners = new Set<() => void>();
	return {
		get: () => value,
		setUrgent: (next: number) => {
			value = next;
			for (const listener of listeners) listener();
		},
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}

// React 19.2.7 shows the nearest fallback when an urgent update supersedes a
// suspended transition; external-store notifications are always urgent.
describe('urgent updates supersede suspended transitions', () => {
	it.each([2, 3])('preserves child state when request %i settles first', async (first) => {
		const { promiseFor, d2, d3 } = makeRegistry();
		let transition!: (value: number) => void;
		let urgent!: (value: number) => void;
		const root = mount(HeldStateUrgentResuspend, {
			promiseFor,
			bindSetters: (a, b) => {
				transition = a;
				urgent = b;
			},
		});
		const content = root.find('#content') as HTMLElement;
		try {
			await act(() => transition(2));
			expect(root.findAll('#fallback')).toHaveLength(0);
			await act(() => urgent(3));
			expect(root.find('#content')).toBe(content);
			expect(content.style.display).toBe('none');
			expect(root.find('#fallback').textContent).toBe('fallback');
			await act(() => (first === 2 ? d2 : d3).resolve(first));
			expect(root.findAll('#fallback')).toHaveLength(first === 2 ? 1 : 0);
			await act(() => (first === 2 ? d3 : d2).resolve(first === 2 ? 3 : 2));
			expect(root.find('#content')).toBe(content);
			expect(content.textContent).toBe('content-3');
			expect(content.style.display).toBe('');
			expect(root.findAll('#fallback')).toHaveLength(0);
			expect(root.find('#pending').textContent).toBe('idle');
		} finally {
			root.unmount();
		}
	});

	it.each([HeldUrgentResuspend, HeldUrgentBodyResuspend])(
		'shows fallback for external-store writes in %s',
		async (Fixture) => {
			const { promiseFor, d2, d3 } = makeRegistry();
			const store = makeStore();
			let start!: (fn: () => void) => void;
			const root = mount(Fixture, {
				promiseFor,
				store,
				bindStart: (value: typeof start) => {
					start = value;
				},
			});
			try {
				await act(() => {});
				await act(() => start(() => store.setUrgent(2)));
				expect(root.find('#fallback').textContent).toBe('fallback');
				expect(root.find('#pending').textContent).toBe('idle');
				await act(() => store.setUrgent(3));
				await act(() => d2.resolve(2));
				expect(root.find('#fallback').textContent).toBe('fallback');
				await act(() => d3.resolve(3));
				expect(root.find('#content').textContent).toBe('content-3');
				expect(root.findAll('#fallback')).toHaveLength(0);
			} finally {
				root.unmount();
			}
		},
	);

	it('shows a transition whose data arrives while an outer fallback covers it', async () => {
		const list = deferred<string>();
		const summary = deferred<string>();
		const set = {} as NestedSetters;
		const root = mount(NestedHolds, { set });
		try {
			await act(() =>
				set.start(() => {
					set.filter(2);
					set.list(list.promise);
				}),
			);
			expect(root.find('#pending').textContent).toBe('pending');
			expect(root.find('ul').textContent).toBe('filter 1list 1');
			await act(() => set.summary(summary.promise));
			expect(root.find('#fallback').textContent).toBe('fallback');
			await act(() => list.resolve('list 2'));
			expect(root.find('#fallback').textContent).toBe('fallback');
			await act(() => summary.resolve('summary 2'));
			expect(root.findAll('#fallback')).toHaveLength(0);
			expect(root.find('section').textContent).toBe('filter 2list 2summary 2');
			expect(root.find('#pending').textContent).toBe('idle');
		} finally {
			root.unmount();
		}
	});

	it('keeps other updates urgent when a render fails while a covered transition ends', async () => {
		const first = {} as NestedSetters;
		const set = {} as NestedSetters;
		const otherSet = {} as NestedSetters;
		let fail!: (value: boolean) => void;
		const root = mount(NestedHolds, { set, first });
		const failing = mount(FailsOnUpdate, { bind: (value: typeof fail) => (fail = value) });
		const other = mount(NestedHolds, { set: otherSet });
		const firstList = deferred<string>();
		const settle: ((value: string) => void)[] = [];
		const list = { then: (done: (value: string) => void) => void settle.push(done) };
		try {
			await act(() =>
				set.start(() => {
					set.filter(2);
					first.list(firstList.promise);
					set.list(list as unknown as Promise<string>);
				}),
			);
			await act(() => firstList.resolve('list 2'));
			await act(() => set.summary(new Promise(() => {})));
			expect(root.find('#fallback').textContent).toBe('fallback');
			// The last data shows the first list, in a flush that also renders the failing update.
			fail(true);
			expect(() => settle.forEach((done) => done('list 2'))).toThrow('render failed');
			await act(() => otherSet.list(new Promise(() => {})));
			expect(other.container.textContent).toContain('list fallback');
		} finally {
			root.unmount();
			failing.unmount();
			other.unmount();
		}
	});

	it.each(['alone', 'while a transition in another root pauses'])(
		'ends a transition once an update that is ready replaces the data it waits for, %s',
		async (how) => {
			const set = {} as NestedSetters;
			const otherSet = {} as NestedSetters;
			const root = mount(NestedHolds, { set });
			const other = mount(NestedHolds, { set: otherSet });
			try {
				await act(() => {
					set.start(() => {
						set.tab(2);
						set.list(deferred<string>().promise);
					});
					startTransition(() => set.footer(2));
				});
				expect(root.find('#pending').textContent).toBe('pending');
				expect(root.find('h1').textContent).toBe('tab 1');
				if (how === 'alone') await act(() => set.list('list 3'));
				else {
					// Each look at the time uses up a render slice.
					let now = performance.now();
					vi.spyOn(performance, 'now').mockImplementation(() => (now += 5));
					startTransition(() => {
						otherSet.tab(2);
						otherSet.footer(2);
					});
					set.list('list 3');
					await vi.waitFor(() => expect(other.find('footer').textContent).toBe('footer 2'));
				}
				expect(root.find('ul').textContent).toBe('filter 1list 3');
				expect(root.find('h1').textContent).toBe('tab 2');
				expect(root.find('footer').textContent).toBe('footer 2');
				expect(root.find('#pending').textContent).toBe('idle');
			} finally {
				vi.restoreAllMocks();
				root.unmount();
				other.unmount();
			}
		},
	);

	it.each<[string, (set: MarkedSetters) => void, MarkedName[], string]>([
		[
			'one transition',
			(set) =>
				set.start(() => {
					set.text.head('2');
					set.text.filter('2');
					set.text.list(deferred<string>().promise);
				}),
			['filter', 'list'],
			'idle tab 1 head 2 filter 2! list 3! note 1 footer 1 ',
		],
		[
			'two transitions',
			(set) => {
				set.start(() => {
					set.tab(2);
					set.text.list(deferred<string>().promise);
				});
				set.start(() => {
					set.text.note('2');
					set.text.footer('2');
				});
			},
			['footer'],
			'idle tab 2 head 1 filter 1 list 3 note 2 footer 2! ',
		],
	])(
		'keeps %s pending until every update shows, when another root uses up the slice',
		async (_, begin, also, end) => {
			const set = { text: {}, mark: {} } as MarkedSetters;
			let setRows!: (version: number) => void;
			let now = performance.now();
			const root = mount(MarkedHolds, { set });
			const other = mount(SlowRows, { bind: (value) => (setRows = value), work: () => (now += 5) });
			const seen: string[] = [];
			const observer = new MutationObserver(() => seen.push(root.container.textContent!));
			try {
				await act(() => begin(set));
				expect(root.container.textContent).toBe(
					'pending tab 1 head 1 filter 1 list 1 note 1 footer 1 ',
				);
				observer.observe(root.container, { subtree: true, childList: true, characterData: true });
				vi.spyOn(performance, 'now').mockImplementation(() => now);
				flushSync(() => set.text.list('3'));
				startTransition(() => setRows(2));
				startTransition(() => {
					for (const name of also) set.mark[name]('!');
				});
				await vi.waitFor(() => {
					expect(other.container.textContent).toBe('row 2 row 2 row 2 ');
					expect(root.container.textContent).toBe(end);
				});
				expect(seen.find((text) => text.startsWith('idle'))).toBe(end);
			} finally {
				observer.disconnect();
				vi.restoreAllMocks();
				root.unmount();
				other.unmount();
			}
		},
	);

	it.each(['menu', 'list'] as const)(
		'keeps every update of transitions that replaced data links, %s first',
		async (first) => {
			const menu = deferred<string>();
			const set = { text: {}, mark: {} } as MarkedSetters;
			const root = mount(MarkedHolds, { set, menu: true });
			const load = {
				menu: () => {
					startTransition(() => set.text.menu(menu.promise));
					set.start(() => {
						set.text.title('2');
						set.text.footer('2');
					});
				},
				list: () => startTransition(() => set.text.list(deferred<string>().promise)),
			};
			try {
				await act(load[first]);
				await act(load[first === 'menu' ? 'list' : 'menu']);
				const old = 'pending tab 1 head 1 filter 1 list 1 note 1 footer 1 title 1 menu 1 ';
				expect(root.container.textContent).toBe(old);
				// The list no longer waits. The menu still does.
				await act(() =>
					startTransition(() => {
						set.text.footer('3');
						set.text.list('3');
						set.text.note('3');
					}),
				);
				// The footer links the last transition to the title's, which can wait with the menu.
				expect(root.container.textContent).toBe(
					first === 'menu'
						? old
						: 'idle tab 1 head 1 filter 1 list 3 note 3 footer 3 title 2 menu 1 ',
				);
				await act(() => menu.resolve('2'));
				expect(root.container.textContent).toBe(
					'idle tab 1 head 1 filter 1 list 3 note 3 footer 3 title 2 menu 2 ',
				);
			} finally {
				root.unmount();
			}
		},
	);

	it('ends a transition together with its update when nested boundaries wait for each other', async () => {
		const data = { title: deferred<string>(), menu: deferred<string>(), list: deferred<string>() };
		const set = { text: {}, mark: {} } as MarkedSetters;
		const parts: TextPart[] = [
			{ name: 'top', parts: [{ name: 'menu', memo: true }] },
			{ name: 'title' },
			{ name: 'bottom', parts: [{ name: 'filter', memo: true }, { name: 'list' }] },
		];
		const root = mount(GroupedTexts, { set, parts });
		const seen: string[] = [];
		const observer = new MutationObserver(() => seen.push(root.container.textContent!));
		// An async act() runs each update in a task of its own, as on a page.
		const step = (update: () => void) => act(async () => update());
		try {
			await step(() => startTransition(() => set.text.title(data.title.promise)));
			await step(() =>
				startTransition(() => {
					set.text.menu(data.menu.promise);
					set.text.filter('2');
				}),
			);
			await step(() => startTransition(() => set.text.list(deferred<string>().promise)));
			await step(() => set.start(() => set.text.list(data.list.promise)));
			await step(() => startTransition(() => set.text.note('2')));
			await step(() => data.title.resolve('2'));
			await step(() => data.menu.resolve('2'));
			observer.observe(root.container, { childList: true, characterData: true, subtree: true });
			await step(() => data.list.resolve('3'));
			expect(seen).toEqual(['idle menu 2 title 2 filter 2 list 3 note 2 ']);
		} finally {
			observer.disconnect();
			root.unmount();
		}
	});

	it('ends a transition whose data another one replaces, once its root.render shows too', async () => {
		const set = { text: {}, mark: {} } as MarkedSetters;
		const root = mount(MarkedHolds, { set });
		try {
			await act(() =>
				set.start(() => {
					root.root.render(MarkedHolds, { set, label: 'new tab' });
					set.text.list(deferred<string>().promise);
				}),
			);
			startTransition(() => set.text.note('2'));
			startTransition(() => {
				set.text.list('3');
				set.text.note('3');
			});
			flushSync(() => {});
			expect(root.container.textContent).toBe(
				'pending tab 1 head 1 filter 1 list 3 note 3 footer 1 ',
			);
			await act(() => {});
			expect(root.container.textContent).toBe(
				'idle new tab 1 head 1 filter 1 list 3 note 3 footer 1 ',
			);
		} finally {
			root.unmount();
		}
	});

	it('keeps a transition pending while an action it is linked to is open', async () => {
		const action = deferred<void>();
		const set = {} as NestedSetters;
		const root = mount(NestedHolds, { set });
		try {
			await act(() =>
				set.start(() => {
					set.filter(2);
					set.list(deferred<string>().promise);
				}),
			);
			await act(() =>
				startTransition(async () => {
					set.filter(3);
					await action.promise;
				}),
			);
			await act(() => flushSync(() => set.list('list 3')));
			expect(root.find('ul').textContent).toBe('filter 1list 3');
			expect(root.find('#pending').textContent).toBe('pending');
			await act(() => action.resolve());
			expect(root.find('ul').textContent).toBe('filter 3list 3');
			expect(root.find('#pending').textContent).toBe('idle');
		} finally {
			root.unmount();
		}
	});

	it('renders nothing for the late answer of a transition that has ended', async () => {
		const list = deferred<string>();
		const rendered = vi.fn();
		const set = { text: {}, mark: {}, rendered } as unknown as MarkedSetters;
		const root = mount(MarkedHolds, { set });
		try {
			await act(() => {
				set.start(() => {
					set.tab(2);
					set.text.list(list.promise);
				});
				startTransition(() => set.text.note('2'));
			});
			await act(() => set.text.list('3'));
			const end = 'idle tab 2 head 1 filter 1 list 3 note 2 footer 1 ';
			expect(root.container.textContent).toBe(end);
			rendered.mockClear();
			await act(() => list.resolve('2'));
			expect(root.container.textContent).toBe(end);
			expect(rendered).not.toHaveBeenCalled();
		} finally {
			root.unmount();
		}
	});

	it('keeps the old panel while the end of a transition behind an outer fallback loads new data', async () => {
		const list = deferred<string>();
		const summary = deferred<string>();
		const detail = deferred<string>();
		const set = {} as DetailSetters;
		const root = mount(DetailAfterTransition, { set });
		try {
			await act(() => {
				set.detail(detail.promise);
				set.start(() => {
					set.filter(2);
					set.list(list.promise);
				});
			});
			await act(() => set.summary(summary.promise));
			expect(root.find('#fallback').textContent).toBe('fallback');
			await act(() => list.resolve('list 2'));
			await act(() => summary.resolve('summary 2'));
			expect(root.findAll('#fallback')).toHaveLength(0);
			expect(root.findAll('#detail-fallback')).toHaveLength(0);
			expect(root.find('#detail').textContent).toBe('detail 1');
			await act(() => detail.resolve('detail 2'));
			expect(root.find('section').textContent).toBe('summary 2filter 2list 2');
			expect(root.find('#detail').textContent).toBe('detail 2');
			expect(root.find('#pending').textContent).toBe('idle');
		} finally {
			root.unmount();
		}
	});

	it('shows the fallback for a fresh urgent suspension', async () => {
		const pending = deferred<number>();
		const root = mount(FreshUrgentSuspend, { promiseFor: () => pending.promise, value: 1 });
		try {
			await act(() => {});
			expect(root.find('#fallback').textContent).toBe('fallback');
			await act(() => pending.resolve(1));
			expect(root.find('#content').textContent).toBe('content-1');
			expect(root.findAll('#fallback')).toHaveLength(0);
		} finally {
			root.unmount();
		}
	});
});
