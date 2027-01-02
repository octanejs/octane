// A `@pending` can fail too, and the `@catch` beside it shows that.
import { afterEach, describe, expect, it } from 'vitest';
import { createRoot, flushSync } from '../src/index.js';
import { act } from './_helpers';
import { Page, type PageProps, type Place } from './_fixtures/failing-pending.tsrx';

let close = () => {};
afterEach(() => close());

const places: Place[] = ['render', 'ref', 'layout effect', 'effect', 'own update', 'outer update'];

describe.each([
	['alone', false],
	['inside another @try', true],
])('a @try whose @pending fails (%s)', (_, nested) => {
	it.each(places)('shows and reports the error in its own @catch: %s', async (place) => {
		const container = document.body.appendChild(document.createElement('div'));
		const reports: string[] = [];
		const report = (by: string) => (error: unknown) =>
			void reports.push(`${by}: ${(error as Error).message}`);
		const root = createRoot(container, {
			onCaughtError: report('caught'),
			onUncaughtError: report('uncaught'),
		});
		close = () => {
			root.unmount();
			container.remove();
		};
		const set = {} as PageProps['set'];
		await act(() => root.render(Page, { place, nested, set }));
		const input = container.querySelector('input')!;
		const shown = () =>
			[...container.querySelector('section')!.children]
				.filter((element) => (element as HTMLElement).style.display !== 'none')
				.map((element) => element.textContent);
		expect(shown()).toEqual(['content']);

		for (let round = 1; round <= 2; round++) {
			const request = Promise.withResolvers<string>();
			await act(() => flushSync(() => set.request(request.promise)));
			if (place.endsWith('update') && !(place === 'outer update' && round === 2)) {
				expect(shown()).toEqual(['loading']);
				await act(() => set.fail());
			}
			expect(shown()).toEqual(['loading failed']);
			expect(reports.splice(0)).toEqual(['caught: loading failed']);

			await act(() => request.resolve('data'));
			expect(shown()).toEqual(['loading failed']);
			await act(() => container.querySelector('button')!.click());
			expect(shown()).toEqual(['content']);
			expect(reports).toEqual([]);
		}
		expect(container.querySelector('input')).toBe(input);
	});
});
