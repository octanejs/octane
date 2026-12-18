import { describe, expect, it, vi } from 'vitest';
import { mount, nextPaint } from '../_helpers';
import { ElementSizes } from '../_fixtures/element-size.tsrx';
import { RefListenerHarness } from '../_fixtures/ref-listener-hooks.tsrx';

describe('@octanejs/mantine-hooks callback ref listener lifecycle', () => {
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
