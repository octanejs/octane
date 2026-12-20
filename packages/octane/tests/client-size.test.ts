import { afterEach, expect, it, vi } from 'vitest';
import { flushSync, hydrateRoot } from 'octane';
import { renderToString } from 'octane/server';
import { ClientArea } from './_fixtures/client-size.tsrx';
import { mount } from './_helpers';
import { loadServerFixture } from './_server-fixture.js';

afterEach(() => vi.unstubAllGlobals());

it('keeps zero dimensions, takes the committed size and ignores detached observers', () => {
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
	const view = mount(ClientArea, {});
	try {
		const reading = () => view.find('output').textContent;
		const late = notify;
		expect(reading()).toBe('0:0');
		let width = 80;
		Object.defineProperty(view.find('div'), 'clientWidth', { get: () => width });
		flushSync(notify);
		expect(reading()).toBe('80:0');
		expect(notify).toBe(late);
		flushSync(() => {
			width = 120;
			notify();
			width = 80;
		});
		expect(reading()).toBe('80:0');
		view.update(ClientArea, { disabled: true });
		expect(reading()).toBe('unknown');
		expect(disconnect).toHaveBeenCalledTimes(1);
		view.update(ClientArea, {});
		expect(reading()).toBe('80:0');
		width = 120;
		flushSync(late);
		expect(reading()).toBe('80:0');
		flushSync(notify);
		expect(reading()).toBe('120:0');
		view.update(ClientArea, { replace: true });
		expect(reading()).toBe('0:0');
	} finally {
		view.unmount();
	}
	expect(disconnect).toHaveBeenCalledTimes(3);
});

it('hydrates an unknown server size and measures at commit without ResizeObserver', () => {
	vi.stubGlobal('ResizeObserver', undefined);
	const dom = loadServerFixture('packages/octane/src/dom/client-size.tsrx');
	const server = loadServerFixture('packages/octane/tests/_fixtures/client-size.tsrx', {
		runtimeModules: { 'octane/dom': dom },
	});
	const container = document.createElement('main');
	container.innerHTML = renderToString(server.ClientArea, {}).html;
	const target = container.querySelector('div')!;
	expect(container.querySelector('output')!.textContent).toBe('unknown');
	Object.defineProperty(target, 'clientHeight', { value: 60 });
	const root = hydrateRoot(container, ClientArea, {});
	try {
		flushSync(() => {});
		expect(container.querySelector('div')).toBe(target);
		expect(container.querySelector('output')!.textContent).toBe('0:60');
	} finally {
		root.unmount();
	}
});
