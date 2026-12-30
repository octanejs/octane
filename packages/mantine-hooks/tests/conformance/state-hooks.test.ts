import { describe, expect, it, vi } from 'vitest';
import { mount, nextPaint } from '../_helpers';
import { DebouncedValues } from '../_fixtures/debounced-value.tsrx';
import { DocumentVisibility } from '../_fixtures/document-visibility.tsrx';
import { CounterWithOmittedOptions, FetchHooks, StateHooks } from '../_fixtures/state-hooks.tsrx';

describe('@octanejs/mantine-hooks state hooks', () => {
	it('matches octane/dom visibility after mounting hidden and switching tabs', async ({
		onTestFinished,
	}) => {
		const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
		onTestFinished(() => state.mockRestore());
		const result = mount(DocumentVisibility, {});
		onTestFinished(result.unmount);
		await nextPaint();
		expect(result.find('output').textContent).toBe('hidden:hidden');
		for (const next of ['visible', 'hidden'] as const) {
			state.mockReturnValue(next);
			document.dispatchEvent(new Event('visibilitychange'));
			await nextPaint();
			expect(result.find('output').textContent).toBe(`${next}:${next}`);
		}
	});

	it('matches Octane trailing values while keeping Mantine leading and controls independent', async ({
		onTestFinished,
	}) => {
		vi.useFakeTimers();
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const result = mount(DebouncedValues, { value: 'a', wait: 20 });
		onTestFinished(result.unmount);
		async function expectValuesAfter(ms: number, expected: string) {
			vi.advanceTimersByTime(ms);
			await nextPaint();
			expect(result.find('output').textContent).toBe(expected);
		}
		await nextPaint();
		expect(result.find('output').textContent).toBe('a:a');

		result.update(DebouncedValues, { value: 'b', wait: 20 });
		await nextPaint();
		await expectValuesAfter(10, 'a:a');
		expect(result.find('span').textContent).toBe('b');

		result.update(DebouncedValues, { value: 'c', wait: 20 });
		await nextPaint();
		expect(result.find('span').textContent).toBe('b');
		result.click('#flush');
		expect(result.find('span').textContent).toBe('c');
		await expectValuesAfter(15, 'a:a');

		result.update(DebouncedValues, { value: 'c', wait: 10 });
		await nextPaint();
		await expectValuesAfter(9, 'a:a');
		await expectValuesAfter(1, 'c:c');

		result.update(DebouncedValues, { value: 'd', wait: 10 });
		await nextPaint();
		result.click('#cancel');
		await expectValuesAfter(10, 'd:c');
	});

	it('uses counter defaults when TSRX omits options', () => {
		const result = mount(CounterWithOmittedOptions, {});
		expect(result.find('#optional-counter').textContent).toBe('1');
		expect(result.find('#default-counter').textContent).toBe('0');
		result.click('#optional-counter');
		expect(result.find('#optional-counter').textContent).toBe('2');
		result.unmount();
	});

	it('preserves Mantine state hook behavior through Octane renders', () => {
		const result = mount(StateHooks, {});

		expect(result.find('#count').textContent).toBe('1');
		result.click('#increment');
		expect(result.find('#count').textContent).toBe('2');
		result.click('#increment');
		expect(result.find('#count').textContent).toBe('2');

		expect(result.find('#opened').textContent).toBe('closed');
		result.click('#open');
		expect(result.find('#opened').textContent).toBe('open');

		result.click('#append');
		expect(result.find('#items').textContent).toBe('Ada,Grace');
		result.unmount();
	});

	it('keeps loading set while a replacement fetch is pending', async () => {
		const requests: Array<{
			resolve: (value: Response) => void;
			reject: (reason: Error) => void;
		}> = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(
				() =>
					new Promise<Response>((resolve, reject) => {
						requests.push({ resolve, reject });
					}),
			),
		);
		const result = mount(FetchHooks, {});

		result.click('#fetch');
		result.click('#fetch');
		requests[0].reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
		await Promise.resolve();
		await nextPaint();
		expect(result.find('#loading').textContent).toBe('loading');

		requests[1].resolve(new Response(JSON.stringify({ value: 'latest' }), { status: 200 }));
		await vi.waitFor(async () => {
			await nextPaint();
			expect(result.find('#loading').textContent).toBe('idle');
		});
		expect(result.find('#data').textContent).toBe('latest');
		result.unmount();
		vi.unstubAllGlobals();
	});
});
