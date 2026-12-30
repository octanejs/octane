import { describe, expect, it } from 'vitest';
import { act, mount } from './_helpers';
import {
	HeldTransitionCallback,
	HeldTransitionLazy,
} from './_fixtures/held-transition-callback.tsrx';

function fulfilled<T>(value: T): PromiseLike<T> {
	return { then() {}, status: 'fulfilled', value } as any;
}

describe('a transition rendered again after it suspends', () => {
	it.each([
		['useCallback', false],
		['useMemo', true],
	])(
		'commits a %s handler that closes over the committed instance, not the dropped render',
		async (_hook, memo) => {
			let resolve!: (value: string) => void;
			const next = new Promise<string>((res) => (resolve = res));
			const log: string[] = [];
			const start: { current: (() => void) | null } = { current: null };
			const root = mount(HeldTransitionCallback, {
				log,
				memo,
				initial: fulfilled('first'),
				next,
				start,
			});
			try {
				await act(() => start.current!());
				expect(root.findAll('#mounted-button')).toHaveLength(0);

				await act(() => resolve('second'));
				expect(root.find('#held-read').textContent).toBe('second');
				root.click('#mounted-button');
				expect(log).toEqual(['mounted']);
			} finally {
				root.unmount();
			}
		},
	);

	it.each([
		['lazy', false],
		['memo(lazy)', true],
	])(
		'keeps the %s component a useMemo created in the dropped render, so it loads',
		async (_kind, wrap) => {
			const Loaded = () => 'loaded';
			const load = () =>
				new Promise<{ default: typeof Loaded }>((res) =>
					setTimeout(() => res({ default: Loaded }), 5),
				);
			const start: { current: (() => void) | null } = { current: null };
			const root = mount(HeldTransitionLazy, { load, wrap, start });
			try {
				await act(() => start.current!());
				await act(() => new Promise((res) => setTimeout(res, 50)));
				expect(root.container.textContent).toBe('loaded');
			} finally {
				root.unmount();
			}
		},
	);
});
