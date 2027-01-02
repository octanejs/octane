import { describe, expect, it, vi } from 'vitest';
import { createRoot, flushSync, startTransition, type ComponentBody } from '../src/index.js';
import { act, mount } from './_helpers';
import {
	ActionInTransition,
	CancelledOut,
	CaughtReducer,
	ChildRef,
	CountedReducer,
	DeclaredRef,
	HiddenRef,
	LayoutEffect,
	NewReducer,
	NewReducerFromParent,
	OtherStates,
	PassiveEffect,
	ReturnedRef,
	SpreadRef,
	SyncUpdate,
	Tickets,
	type Controls,
	UncommittedReducer,
	WaitingTransition,
} from './_fixtures/reducer-idle-actions.tsrx';

type Measure = { width: number; start: number; measured: () => void };
const callbacks: Array<[string, ComponentBody<Measure>]> = [
	['a ref declared in the component', DeclaredRef],
	['a ref from a call', ReturnedRef],
	['a ref in spread props', SpreadRef],
	['a ref passed to a child', ChildRef],
	['a layout effect', LayoutEffect],
	['an effect', PassiveEffect],
	['flushSync in a layout effect', SyncUpdate],
];

/** Counts the calls, and ends a loop of effects that would run without end. */
function measurement() {
	const measured = vi.fn(() => {
		if (measured.mock.calls.length > 200) throw new Error('measured without end');
	});
	return measured;
}

describe('an action from a ref or an effect that changes no state', () => {
	it.each(callbacks)('settles with %s', async (_name, body) => {
		const measured = measurement();
		const view = mount(body, { width: 7, start: 0, measured });
		try {
			await act(() => {});
			expect(view.find('p').textContent).toBe('7');
			expect(measured).toHaveBeenCalledTimes(2);
		} finally {
			view.unmount();
		}
	});

	it.each(callbacks)('does not call it again with %s', async (_name, body) => {
		const measured = measurement();
		const view = mount(body, { width: 7, start: 7, measured });
		try {
			await act(() => {});
			expect(view.find('p').textContent).toBe('7');
			expect(measured).toHaveBeenCalledTimes(1);
		} finally {
			view.unmount();
		}
	});

	it('settles in an <Activity> that hides and shows again', async () => {
		const measured = measurement();
		const props = { width: 7, start: 0, measured };
		const view = mount(HiddenRef, { ...props, mode: 'hidden' });
		try {
			await act(() => {});
			expect(measured).not.toHaveBeenCalled();
			await act(() => view.root.render(HiddenRef, { ...props, mode: 'visible' }));
			expect(view.find('p').textContent).toBe('7');
			expect(measured).toHaveBeenCalledTimes(2);
			await act(() => view.root.render(HiddenRef, { ...props, mode: 'hidden' }));
			await act(() => view.root.render(HiddenRef, { ...props, mode: 'visible' }));
			expect(view.find('p').textContent).toBe('7');
			expect(measured).toHaveBeenCalledTimes(3);
		} finally {
			view.unmount();
		}
	});

	it('settles next to an Action and its optimistic state', async () => {
		const measured = measurement();
		const saved = Promise.withResolvers<string>();
		const save = () => saved.promise;
		const view = mount(OtherStates, { width: 7, start: 0, measured, save });
		try {
			await act(() => {});
			expect(view.find('p').textContent).toBe('7 old');
			await act(() => view.click('button'));
			expect(view.find('p').textContent).toBe('7 new, saving');
			await act(() => saved.resolve('new'));
			expect(view.find('p').textContent).toBe('7 new');
		} finally {
			view.unmount();
		}
	});

	it('skips the render if two actions cancel each other out', async () => {
		const changed = vi.fn();
		const view = mount(CancelledOut, { changed });
		try {
			await act(() => {});
			expect(view.find('p').textContent).toBe('0');
			expect(changed.mock.calls).toEqual([[0]]);
		} finally {
			view.unmount();
		}
	});
});

describe('an action from an effect still counts', () => {
	it.each(['action', 'factor'] as const)(
		'if the same step gives the component another reducer (the %s comes first)',
		async (first) => {
			const view = mount(NewReducer, { first });
			try {
				await act(() => {});
				expect(view.find('p').textContent).toBe('20');
			} finally {
				view.unmount();
			}
		},
	);

	it('if the same step gives the component another reducer through a prop', async () => {
		const view = mount(NewReducerFromParent);
		try {
			await act(() => {});
			expect(view.find('p').textContent).toBe('20');
		} finally {
			view.unmount();
		}
	});

	it('and reaches its reducer once', async () => {
		const reduce = vi.fn((size: number, action: string) => (action === 'grow' ? size + 1 : size));
		const view = mount(CountedReducer, { reduce });
		try {
			await act(() => {});
			expect(view.find('p').textContent).toBe('1');
			expect(reduce.mock.calls).toEqual([
				[0, 'keep'],
				[0, 'grow'],
			]);
		} finally {
			view.unmount();
		}
	});

	// This reducer gives out a new number in each call, so a result from another call would show.
	// React calls it a second time too if the data of the parent's render comes later.
	it.each([
		['alone', 'first 1'],
		['after a state of its own', 'first 1'],
		['before a state of its own', 'first 1'],
		['with its parent', 'first 1'],
		['with its parent, which waits for data', 'second 2'],
	])('and shows what its reducer returned last (%s)', async (also, shown) => {
		const first = Promise.resolve('first');
		const second = Promise.withResolvers<string>();
		const pages = [first, also.includes('waits') ? second.promise : first];
		let drawn = 0;
		const reduce = (ticket: number, action: string) => (action === 'draw' ? ++drawn : ticket);
		const view = mount(Tickets, { reduce, also, load: (round: number) => pages[round] });
		try {
			await act(() => {});
			await act(() => second.resolve('second'));
			expect(view.find('p').textContent).toBe(shown);
			expect(shown).toContain(String(drawn));
		} finally {
			view.unmount();
		}
	});

	it('with its transition if that waits for an Action', async () => {
		const saved = Promise.withResolvers<void>();
		const view = mount(ActionInTransition, { saved: saved.promise });
		try {
			await act(() => {});
			expect(view.find('p').textContent).toBe('0');
			await act(() => saved.resolve());
			expect(view.find('p').textContent).toBe('1');
		} finally {
			view.unmount();
		}
	});

	it('and shows the error of its reducer in the @catch', async () => {
		const onCaughtError = vi.fn();
		const container = document.createElement('div');
		const root = createRoot(container, { onCaughtError });
		const reduce = () => {
			throw new Error('reducer failed');
		};
		try {
			await act(() => root.render(CaughtReducer, { reduce }));
			expect(container.textContent).toBe('reducer failed');
			expect(onCaughtError).toHaveBeenCalledTimes(1);
		} finally {
			root.unmount();
		}
	});

	it('in a transition, and actions without a change leave that transition alone', async () => {
		const pages = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
		const load = (tab: number) => pages[tab].promise;
		const view = mount(WaitingTransition, { load, other: 0 });
		try {
			await act(() => pages[0].resolve('first'));
			expect(view.find('div').textContent).toBe('first');
			await act(() => view.root.render(WaitingTransition, { load, other: 1 }));
			expect(view.find('div').textContent).toBe('first');
			await act(() => view.root.render(WaitingTransition, { load, other: 2 }));
			expect(view.find('div').textContent).toBe('first');
			await act(() => pages[1].resolve('second'));
			expect(view.find('div').textContent).toBe('second');
		} finally {
			view.unmount();
		}
	});

	// The transition's reducer would return the 20 that's there.
	it.each(['waits for data', 'is between two time slices'])(
		'while a transition with another reducer %s',
		async (state) => {
			let now = 0;
			vi.spyOn(performance, 'now').mockImplementation(() => now);
			const interrupt = new MessageChannel();
			const pages = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
			pages[0].resolve('first');
			const controls: Controls = {};
			let rows = 0;
			const sliced = state === 'is between two time slices';
			const work = (factor: number) => {
				if (factor === 1) return;
				now += 3;
				// This message comes before the one that starts the next slice.
				if (++rows === 1 && sliced) interrupt.port2.postMessage(null);
			};
			const load = (factor: number) => pages[factor - 1].promise;
			const view = mount(UncommittedReducer, { controls, load, work });
			const text = (selector: string) => view.find(selector).textContent;
			let rowsBefore = 0;
			interrupt.port1.onmessage = () => {
				rowsBefore = rows;
				controls.scaleFromEffect!();
			};
			try {
				await act(() => {});
				expect(text('div p') + text('i')).toBe('20first');
				startTransition(() => controls.setFactor!(2));
				if (sliced) {
					await vi.waitFor(() => expect(text('b')).toBe('1'));
					expect(rowsBefore).toBeLessThan(8);
				} else {
					await vi.waitFor(() => expect(rows).toBe(8));
					flushSync(() => controls.scaleFromEffect!());
				}
				expect(text('p')).toBe('10');
				await act(() => pages[1].resolve('second'));
				expect(text('p') + text('i')).toBe('10second');
			} finally {
				view.unmount();
				interrupt.port1.close();
				vi.restoreAllMocks();
			}
		},
	);
});
