import { describe, expect, it, vi } from 'vitest';
import {
	destroyIntersectionMocking,
	mockIsIntersecting,
	setupIntersectionMocking,
} from '../../../intersection-observer/src/test-utils';
import { mount, nextPaint } from '../_helpers';
import { ElementSizes } from '../_fixtures/element-size.tsrx';
import { IntersectionFlags, IntersectionRatios } from '../_fixtures/intersection-ratio.tsrx';
import { ScrollEdges } from '../_fixtures/scroll-edges.tsrx';
import { RefListenerHarness } from '../_fixtures/ref-listener-hooks.tsrx';

describe('@octanejs/mantine-hooks callback ref listener lifecycle', () => {
	it.for(['ltr', 'rtl'])(
		'matches useScroller at fractional %s edges',
		async (direction, { onTestFinished }) => {
			vi.stubGlobal(
				'ResizeObserver',
				class {
					observe() {}
					disconnect() {}
				},
			);
			const result = mount(ScrollEdges, {});
			onTestFinished(() => {
				result.unmount();
				vi.unstubAllGlobals();
			});
			await nextPaint();
			const viewport = result.find('div') as HTMLElement;
			viewport.style.direction = direction;
			Object.defineProperty(viewport, 'clientWidth', { value: 100 });
			Object.defineProperty(viewport, 'scrollWidth', { value: 110 });
			for (const [position, expected] of [
				[-2, 'false:true'],
				[1, 'false:true'],
				[1.5, 'true:true'],
				[8.5, 'true:true'],
				[9, 'true:false'],
				[12, 'true:false'],
			] as const) {
				viewport.scrollLeft = direction === 'rtl' ? -position : position;
				viewport.dispatchEvent(new Event('scroll'));
				await nextPaint();
				expect(result.find('output').textContent).toBe(expected);
				expect(result.find('span').textContent).toBe(expected);
			}
		},
	);

	it('distinguishes viewport contact from exclusion at ratio zero', ({ onTestFinished }) => {
		setupIntersectionMocking(vi.fn);
		onTestFinished(destroyIntersectionMocking);
		const result = mount(IntersectionFlags, {});
		onTestFinished(result.unmount);
		const target = result.find('output');
		expect(target.textContent).toBe('null:null');
		for (const inside of [false, true, false]) {
			// Numeric zero meets the zero threshold. Boolean false means outside.
			mockIsIntersecting(target, inside ? 0 : false);
			expect(target.getAttribute('data-ratio')).toBe('0');
			expect(target.textContent).toBe(`${inside}:${inside}`);
		}
	});

	it('matches octane/dom intersection ratios at viewport thresholds', ({ onTestFinished }) => {
		setupIntersectionMocking(vi.fn);
		onTestFinished(destroyIntersectionMocking);
		const result = mount(IntersectionRatios, {});
		onTestFinished(result.unmount);
		const target = result.find('output');
		expect(target.textContent).toBe('null:null');
		for (const ratio of [0, 0.25, 0.5, 0.75, 1, 0]) {
			mockIsIntersecting(target, ratio);
			expect(target.textContent).toBe(`${ratio}:${ratio}`);
		}
	});

	it('matches octane/dom border-box sizes after Mantine publishes its frame', async ({
		onTestFinished,
	}) => {
		vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
		const listeners = new Set<(entries: ResizeObserverEntry[]) => void>();
		vi.stubGlobal(
			'ResizeObserver',
			class {
				constructor(readonly notify: (entries: ResizeObserverEntry[]) => void) {}
				observe() {
					listeners.add(this.notify);
				}
				disconnect() {
					listeners.delete(this.notify);
				}
			},
		);
		onTestFinished(() => {
			vi.useRealTimers();
			vi.unstubAllGlobals();
		});
		const result = mount(ElementSizes, {});
		onTestFinished(result.unmount);
		expect(result.find('output').textContent).toBe('unknown');
		expect(result.find('span').textContent).toBe('0:0');
		for (const inlineSize of [101.5, 80]) {
			const entry = {
				target: result.find('div'),
				borderBoxSize: [{ inlineSize, blockSize: 16 }],
				contentRect: new DOMRect(0, 0, inlineSize - 4, 12),
			} as ResizeObserverEntry;
			for (const notify of listeners) notify([entry]);
			vi.advanceTimersToNextFrame();
			await nextPaint();
			expect(result.find('output').textContent).toBe(`${inlineSize}:16`);
			expect(result.find('span').textContent).toBe(`${inlineSize}:16`);
		}
	});

	it('detaches replaced nodes without allowing stale cleanup to detach the replacement', () => {
		const onClick = vi.fn();
		const removeEventListener = vi.spyOn(HTMLElement.prototype, 'removeEventListener');
		const result = mount(RefListenerHarness, { replacement: false, onClick });
		const oldEventNode = result.find('#event-node');
		const oldFocusNode = result.find('#focus-node');

		result.update(RefListenerHarness, { replacement: true, onClick });
		const replacementEventNode = result.find('#event-node');
		replacementEventNode.dispatchEvent(new MouseEvent('click', { bubbles: true }));

		expect(onClick).toHaveBeenCalledOnce();
		expect(removeEventListener.mock.instances).toContain(oldEventNode);
		expect(removeEventListener.mock.instances).toContain(oldFocusNode);

		result.unmount();
		expect(removeEventListener.mock.instances).toContain(replacementEventNode);
		removeEventListener.mockRestore();
	});
});
