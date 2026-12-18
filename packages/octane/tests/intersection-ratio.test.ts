import { afterEach, expect, it, vi } from 'vitest';
import { flushSync, hydrateRoot } from 'octane';
import { renderToString } from 'octane/server';
import { Sample } from './_fixtures/intersection-ratio.tsrx';
import { mount } from './_helpers';
import { loadServerFixture } from './_server-fixture.js';

function observeRatios() {
	const targets = new Map<Element, (...ratios: number[]) => void>();
	vi.stubGlobal(
		'IntersectionObserver',
		class {
			target!: Element;
			constructor(
				readonly deliver: IntersectionObserverCallback,
				options: IntersectionObserverInit,
			) {
				expect(options.threshold).toEqual([0, 0.5, 1]);
			}
			observe(target: Element) {
				this.target = target;
				targets.set(target, (...ratios) => {
					const entries = ratios.map(
						(intersectionRatio) => ({ target, intersectionRatio }) as IntersectionObserverEntry,
					);
					flushSync(() => this.deliver(entries, this as unknown as IntersectionObserver));
				});
			}
			disconnect() {
				targets.delete(this.target);
			}
		},
	);
	return targets;
}

afterEach(() => vi.unstubAllGlobals());

it('keeps the initial thresholds and publishes only the latest ratio for the attached target', () => {
	const targets = observeRatios();
	const thresholds = [0, 0.5, 1];
	const view = mount(Sample, { thresholds });
	try {
		const output = view.find('output');
		const target = view.find('div');
		const deliver = targets.get(target)!;
		expect(output.textContent).toBe('unknown');
		deliver(1, 0);
		expect(output.textContent).toBe('0');
		view.update(Sample, { thresholds: [...thresholds] });
		expect(output.textContent).toBe('0');

		thresholds[1] = 0.25;
		view.update(Sample, { thresholds, disabled: true });
		expect(targets.size).toBe(0);
		expect(output.textContent).toBe('unknown');
		view.update(Sample, { thresholds });
		targets.get(target)!(0.75);
		deliver(1);
		expect(output.textContent).toBe('0.75');

		view.update(Sample, { thresholds, replace: true });
		expect(targets.has(target)).toBe(false);
		expect(output.textContent).toBe('unknown');
		targets.get(view.find('article'))!(1);
		expect(output.textContent).toBe('1');
	} finally {
		view.unmount();
	}
	expect(targets.size).toBe(0);
});

it('hydrates the unmeasured element and publishes its first ratio', () => {
	const targets = observeRatios();
	const dom = loadServerFixture('packages/octane/src/dom/intersection-ratio.tsrx');
	const server = loadServerFixture('packages/octane/tests/_fixtures/intersection-ratio.tsrx', {
		runtimeModules: { 'octane/dom': dom },
	});
	const props = { thresholds: [0, 0.5, 1] };
	const container = document.createElement('main');
	container.innerHTML = renderToString(server.Sample, props).html;
	const target = container.querySelector('div')!;
	expect(container.querySelector('output')?.textContent).toBe('unknown');
	expect(targets.size).toBe(0);
	const root = hydrateRoot(container, Sample, props);
	try {
		flushSync(() => {});
		expect(container.querySelector('div')).toBe(target);
		targets.get(target)!(1);
		expect(container.querySelector('output')?.textContent).toBe('1');
	} finally {
		root.unmount();
	}
});

it('stays unmeasured without IntersectionObserver', () => {
	vi.stubGlobal('IntersectionObserver', undefined);
	const view = mount(Sample, { thresholds: [0] });
	expect(view.find('output').textContent).toBe('unknown');
	view.unmount();
});

it('rejects options and invalid thresholds without coercing them', () => {
	const valueOf = vi.fn();
	for (const thresholds of [{}, [{ valueOf }], [NaN], [-0.1], [1.1]]) {
		expect(() => mount(Sample, { thresholds } as any)).toThrow(/useIntersectionRatio/);
	}
	expect(valueOf).not.toHaveBeenCalled();
});
