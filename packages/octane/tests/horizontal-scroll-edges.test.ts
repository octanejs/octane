import { afterEach, expect, it, vi } from 'vitest';
import { flushSync, hydrateRoot } from 'octane';
import { renderToString } from 'octane/server';
import { Rail } from './_fixtures/horizontal-scroll-edges.tsrx';
import { mount } from './_helpers';
import { loadServerFixture } from './_server-fixture.js';

afterEach(() => vi.unstubAllGlobals());

it('cleans up on detach, ignores stale notifications and measures replacement targets', () => {
	const disconnect = vi.fn();
	let notify!: () => void;
	vi.stubGlobal(
		'ResizeObserver',
		class {
			constructor(update: () => void) {
				notify = update;
			}
			observe() {}
			disconnect = disconnect;
		},
	);
	const view = mount(Rail, { width: 100 });
	try {
		const reading = () => view.find('output').textContent;
		const viewport = view.find('div');
		const late = notify;
		expect(reading()).toBe('false:false');
		Object.defineProperty(viewport, 'scrollWidth', { value: 100 });
		flushSync(notify);
		expect(reading()).toBe('false:true');
		expect(notify).toBe(late);
		view.update(Rail, { width: 100, disabled: true });
		expect(reading()).toBe('unknown');
		expect(disconnect).toHaveBeenCalledTimes(1);
		flushSync(() => {
			late();
			viewport.dispatchEvent(new Event('scroll'));
		});
		expect(reading()).toBe('unknown');
		view.update(Rail, { width: 100, replace: true });
		expect(reading()).toBe('false:false');
		view.update(Rail, { width: 100 });
		expect(reading()).toBe('false:false');
	} finally {
		view.unmount();
	}
	expect(disconnect).toHaveBeenCalledTimes(3);
});

it('hydrates an unknown reading and follows scroll even without ResizeObserver', () => {
	vi.stubGlobal('ResizeObserver', undefined);
	const dom = loadServerFixture('packages/octane/src/dom/horizontal-scroll-edges.tsrx');
	const server = loadServerFixture('packages/octane/tests/_fixtures/horizontal-scroll-edges.tsrx', {
		runtimeModules: { 'octane/dom': dom },
	});
	const container = document.createElement('main');
	container.innerHTML = renderToString(server.Rail, { width: 102 }).html;
	const output = container.querySelector('output')!;
	const target = container.querySelector('div')!;
	expect(output.textContent).toBe('unknown');
	Object.defineProperty(target, 'scrollWidth', { value: 102 });
	Object.defineProperty(target, 'clientWidth', { value: 100 });
	const root = hydrateRoot(container, Rail, { width: 102 });
	try {
		flushSync(() => {});
		expect(output.textContent).toBe('false:true');
		// A second handler moves it back within the same commit.
		flushSync(() => {
			target.scrollLeft = 1;
			target.dispatchEvent(new Event('scroll'));
			target.scrollLeft = 0;
		});
		expect(output.textContent).toBe('false:true');
		target.scrollLeft = 1;
		flushSync(() => target.dispatchEvent(new Event('scroll')));
		expect(output.textContent).toBe('false:false');
	} finally {
		root.unmount();
	}
});
