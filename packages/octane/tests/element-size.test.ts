import { afterEach, expect, it, vi } from 'vitest';
import { flushSync, hydrateRoot } from 'octane';
import { renderToString } from 'octane/server';
import { Measured, Panel } from './_fixtures/element-size.tsrx';
import { mount } from './_helpers';
import { loadServerFixture } from './_server-fixture.js';

const border = { box: 'border-box' } as const;

function observeSizes() {
	const targets = new Map<Element, (width: number) => void>();
	vi.stubGlobal(
		'ResizeObserver',
		class {
			target!: Element;
			constructor(readonly deliver: ResizeObserverCallback) {}
			observe(target: Element) {
				this.target = target;
				targets.set(target, (width) => {
					const entry = {
						target,
						borderBoxSize: [{ inlineSize: width, blockSize: 15 }],
						contentBoxSize: [{ inlineSize: width - 4, blockSize: 11 }],
					} as ResizeObserverEntry;
					flushSync(() => this.deliver([entry], this));
				});
			}
			disconnect() {
				targets.delete(this.target);
			}
			unobserve() {
				this.disconnect();
			}
		},
	);
	return targets;
}

afterEach(() => {
	vi.unstubAllGlobals();
});

it('starts without a size and ignores late deliveries for a replaced element or box', () => {
	const targets = observeSizes();
	const view = mount(Measured, border);
	try {
		const output = view.find('output');
		expect(output.textContent).toBe('unknown');
		const original = view.find('div');
		const deliver = targets.get(original)!;
		deliver(91.5);
		expect(output.textContent).toBe('91.5:15');
		view.click('button');
		deliver(91.5);
		expect(view.find('button').textContent).toBe('saved');
		deliver(92);
		expect(view.find('button').textContent).toBe('save');

		view.update(Measured, { ...border, replace: true });
		expect(targets.has(original)).toBe(false);
		expect(output.textContent).toBe('unknown');
		const replacement = view.find('article');
		const resize = targets.get(replacement)!;
		resize(100);
		deliver(88);
		expect(output.textContent).toBe('100:15');

		view.update(Measured, { box: 'content-box', replace: true });
		expect(output.textContent).toBe('unknown');
		targets.get(replacement)!(4);
		resize(50);
		expect(output.textContent).toBe('0:11');
	} finally {
		view.unmount();
	}
	expect(targets.size).toBe(0);
});

it('disconnects hidden targets and waits for a fresh measurement on reveal', () => {
	const targets = observeSizes();
	const view = mount(Panel, border);
	try {
		for (const props of [{ hidden: true }, { pending: new Promise<void>(() => {}) }]) {
			targets.get(view.find('div'))!(120);
			expect(view.find('output').textContent).toBe('120:15');
			view.update(Panel, { ...border, ...props });
			expect(targets.size).toBe(0);
			view.update(Panel, border);
			expect(view.find('output').textContent).toBe('unknown');
		}
		targets.get(view.find('div'))!(60);
		expect(view.find('output').textContent).toBe('60:15');
	} finally {
		view.unmount();
	}
});

it('adopts the unmeasured server output and observes only after attachment', () => {
	const targets = observeSizes();
	const dom = loadServerFixture('packages/octane/src/dom/element-size.tsrx');
	const server = loadServerFixture('packages/octane/tests/_fixtures/element-size.tsrx', {
		runtimeModules: { 'octane/dom': dom },
	});
	const container = document.createElement('main');
	container.innerHTML = renderToString(server.Measured, border).html;
	const target = container.querySelector('div')!;
	expect(container.querySelector('output')?.textContent).toBe('unknown');
	expect(targets.size).toBe(0);
	const root = hydrateRoot(container, Measured, border);
	try {
		flushSync(() => {});
		expect(container.querySelector('div')).toBe(target);
		targets.get(target)!(32);
		expect(container.querySelector('output')?.textContent).toBe('32:15');
	} finally {
		root.unmount();
	}
});

it('stays unmeasured without ResizeObserver', () => {
	vi.stubGlobal('ResizeObserver', undefined);
	const view = mount(Measured, border);
	expect(view.find('output').textContent).toBe('unknown');
	view.unmount();
});

it('rejects coercible box options before the observer can run user code', () => {
	const toString = vi.fn();
	expect(() => mount(Measured, { box: { toString } } as any)).toThrow(TypeError);
	expect(toString).not.toHaveBeenCalled();
});
