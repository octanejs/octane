import { afterEach, expect, it, vi } from 'vitest';
import { flushSync, hydrateRoot } from 'octane';
import { renderToString } from 'octane/server';
import { Scroller } from './_fixtures/horizontal-overflow.tsrx';
import { mount } from './_helpers';
import { loadServerFixture } from './_server-fixture.js';

afterEach(() => vi.unstubAllGlobals());

it('keeps the initial tolerance and ignores late notifications for replaced content', () => {
	const targets = new Map<Element, () => void>();
	vi.stubGlobal(
		'ResizeObserver',
		class {
			constructor(readonly notify: () => void) {}
			observe(element: Element) {
				targets.set(element, this.notify);
			}
			disconnect() {
				targets.clear();
			}
		},
	);
	const view = mount(Scroller, { tolerance: 1 });
	try {
		const scroller = view.find('section');
		const reading = () => scroller.getAttribute('data-overflow');
		const resize = targets.get(view.find('div'))!;
		expect(targets.get(scroller)).toBe(resize);
		let width = 102;
		Object.defineProperty(scroller, 'clientWidth', { value: 100 });
		Object.defineProperty(scroller, 'scrollWidth', { get: () => width });
		flushSync(resize);
		expect(reading()).toBe('true');
		view.update(Scroller, { tolerance: 0 });
		width = 101;
		flushSync(resize);
		expect(reading()).toBe('false');

		view.update(Scroller, { missing: true });
		expect(reading()).toBe('null');
		expect(targets.size).toBe(0);
		view.update(Scroller, { replace: true });
		expect(reading()).toBe('false');
		width = 110;
		flushSync(resize);
		expect(reading()).toBe('false');
		flushSync(targets.get(view.find('article'))!);
		expect(reading()).toBe('true');

		width = 100;
		view.update(Scroller, {});
		expect(reading()).toBe('false');
		expect(targets.get(scroller)).toBe(targets.get(view.find('div')));
	} finally {
		view.unmount();
	}
	expect(targets.size).toBe(0);
});

it('hydrates an unknown server reading and measures at commit even without ResizeObserver', () => {
	vi.stubGlobal('ResizeObserver', undefined);
	const dom = loadServerFixture('packages/octane/src/dom/horizontal-overflow.tsrx');
	const server = loadServerFixture('packages/octane/tests/_fixtures/horizontal-overflow.tsrx', {
		runtimeModules: { 'octane/dom': dom },
	});
	const container = document.createElement('main');
	container.innerHTML = renderToString(server.Scroller, {}).html;
	const target = container.querySelector('section')!;
	expect(target.dataset.overflow).toBe('null');
	Object.defineProperty(target, 'scrollWidth', { value: 101 });
	Object.defineProperty(target, 'clientWidth', { value: 100 });
	const root = hydrateRoot(container, Scroller, {});
	try {
		flushSync(() => {});
		expect(container.querySelector('section')).toBe(target);
		expect(target.dataset.overflow).toBe('true');
		expect(target.tabIndex).toBe(0);
	} finally {
		root.unmount();
	}
});

it('rejects non-numeric, negative and non-finite tolerances without coercion', () => {
	const valueOf = vi.fn();
	for (const tolerance of [{ valueOf }, -1, Infinity, NaN]) {
		expect(() => mount(Scroller, { tolerance } as any)).toThrow(RangeError);
	}
	expect(valueOf).not.toHaveBeenCalled();
});
