import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRoot, flushSync, startTransition } from 'octane';
import { MeasuredDrag, drag } from './_fixtures/measuring.tsrx';

let width: number;
let resize: () => void;

beforeEach(() => {
	width = 10;
	drag.y = 0;
	const observers = new Map<ResizeObserverCallback, Set<Element>>();
	vi.stubGlobal(
		'ResizeObserver',
		class {
			targets = new Set<Element>();
			constructor(callback: ResizeObserverCallback) {
				observers.set(callback, this.targets);
			}
			observe(target: Element) {
				this.targets.add(target);
			}
			unobserve(target: Element) {
				this.targets.delete(target);
			}
			disconnect() {
				this.targets.clear();
			}
		},
	);
	resize = () => {
		for (const [callback, targets] of observers)
			if (targets.size)
				callback(
					[...targets].map((target) => ({ target }) as ResizeObserverEntry),
					null as any,
				);
	};
	// As in a browser, an element outside the document measures as empty.
	vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
		return new DOMRect(0, 0, this.isConnected ? width : 0, this.isConnected ? width : 0);
	});
});

afterEach(() => {
	document.body.replaceChildren();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

it('keeps what it measured during an async action after the elements are removed', async () => {
	const scroller = document.body.appendChild(document.createElement('div'));
	scroller.style.overflow = 'auto';
	const root = createRoot(scroller.appendChild(document.createElement('div')));
	flushSync(() => root.render(MeasuredDrag));
	const output = scroller.querySelector('output')!;
	flushSync(() => {
		scroller
			.querySelector('#item')!
			.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
	});
	await settle();
	expect(output.textContent).toBe('10,10,10');

	let finish!: () => void;
	const action = new Promise<void>((resolve) => (finish = resolve));
	startTransition(async () => {
		await action;
	});
	await settle();
	width = 30;
	resize();
	scroller.scrollTop = 9;
	scroller.dispatchEvent(new Event('scroll'));
	await settle();

	scroller.remove();
	scroller.scrollTop = 0;
	finish();
	await vi.waitFor(() => {
		expect(output.textContent).toBe('30,30,30');
		expect(drag.y).toBe(9);
	});
	root.unmount();
});
