import { afterEach, expect, it, vi } from 'vitest';
import { Button, Sample } from './_fixtures/first-intersection-post.tsrx';
import { mount } from './_helpers';

function setup() {
	const post = vi.fn(() => Promise.reject(new Error('offline')));
	vi.stubGlobal('fetch', post);
	const observers: Observer[] = [];
	class Observer {
		element!: Element;
		disconnect = vi.fn();
		constructor(
			readonly deliver: (entries: unknown[]) => void,
			options: IntersectionObserverInit,
		) {
			expect(options).toEqual({ threshold: 0.5 });
			observers.push(this);
		}
		observe(element: Element) {
			this.element = element;
		}
		entry(ratio = 0.5, width = 10, isIntersecting = true) {
			return {
				target: this.element,
				isIntersecting,
				intersectionRatio: ratio,
				intersectionRect: { width, height: 10 },
			};
		}
		sample() {
			this.deliver([this.entry()]);
		}
	}
	vi.stubGlobal('IntersectionObserver', Observer);
	return { post, observers };
}

afterEach(() => vi.unstubAllGlobals());

it('attempts a singleton POST at the first qualifying sample with the latest committed text', () => {
	const { post, observers } = setup();
	const view = mount(Sample, { pair: true });
	try {
		const [first, peer] = observers;
		first!.deliver([first!.entry(0.49), first!.entry(1, 0), first!.entry(1, 10, false)]);
		expect(post).not.toHaveBeenCalled();
		view.update(Sample, { pair: true, path: '/other', ratio: 1, body: 'changed' });
		expect(observers).toHaveLength(2);
		first!.deliver([first!.entry(), first!.entry(0)]);
		expect(post).toHaveBeenCalledExactlyOnceWith(window.location.origin + '/output', {
			body: 'changed',
			method: 'POST',
			mode: 'same-origin',
			credentials: 'omit',
			redirect: 'error',
			referrerPolicy: 'no-referrer',
			keepalive: true,
		});
		first!.sample();
		peer!.sample();
		expect(post).toHaveBeenCalledOnce();
		expect(first!.disconnect).toHaveBeenCalledOnce();
		expect(peer!.disconnect).toHaveBeenCalledOnce();
	} finally {
		view.unmount();
	}
});

it('ignores stale deliveries on a recycled element and resets deduplication on a fresh mount', () => {
	const { post, observers } = setup();
	const view = mount(Sample, {});
	try {
		view.update(Sample, { item: 'next' });
		expect(observers[0]!.element).toBe(observers[1]!.element);
		observers[0]!.sample();
		expect(post).not.toHaveBeenCalled();
		observers[1]!.sample();
		view.update(Sample, {});
		observers[2]!.sample();
		view.update(Sample, { item: 'next' });
		expect(observers).toHaveLength(3);
		expect(post).toHaveBeenCalledTimes(2);
	} finally {
		view.unmount();
	}
	const next = mount(Sample, {});
	try {
		observers[3]!.sample();
		expect(post).toHaveBeenCalledTimes(3);
	} finally {
		next.unmount();
	}
});

it('drops oversized UTF-8 bodies and samples delivered after detach', () => {
	const { post, observers } = setup();
	const view = mount(Sample, { body: '€'.repeat(1366) });
	observers[0]!.sample();
	view.update(Sample, { item: 'next' });
	view.unmount();
	observers[1]!.sample();
	expect(post).not.toHaveBeenCalled();
});

it('rejects unsafe paths, fabricated scopes, callbacks and coercible values', () => {
	const { post, observers } = setup();
	const spy = vi.fn();
	const object = { toString: spy, toJSON: spy };
	for (const props of [
		...['//host', '/a/../b', '/a?b', '/a#b', '/a%2fb', '/a\\b', '/'].map((path) => ({ path })),
		{ path: object },
		{ ratio: 0 },
		{ ratio: 1.1 },
		{ ratio: NaN },
		{ scope: object },
		{ item: object },
		{ body: object },
		{ body: spy },
	])
		expect(() => mount(Sample, props as any)).toThrow();
	expect(spy).not.toHaveBeenCalled();
	expect(observers).toHaveLength(0);
	expect(post).not.toHaveBeenCalled();
});

it('a retained token cannot send another key’s committed text', () => {
	const { post, observers } = setup();
	const view = mount(Sample, { retain: true });
	try {
		view.update(Sample, { retain: true, item: 'other', body: 'updated' });
		observers[1]!.sample();
		expect(post).not.toHaveBeenCalled();
		observers[2]!.sample();
		expect(post).toHaveBeenCalledOnce();
	} finally {
		view.unmount();
	}
});

it('does not send if viewport observation is unavailable', () => {
	const { post } = setup();
	vi.stubGlobal('IntersectionObserver', undefined);
	const view = mount(Sample, {});
	view.unmount();
	expect(post).not.toHaveBeenCalled();
});

it('keeps an authored click handler out of hook dispatch and intersection delivery', () => {
	const { post, observers } = setup();
	const onClick = vi.fn();
	const mutations = new MutationObserver(() => {});
	const view = mount(Button, { onClick, body: 'first' });
	try {
		view.update(Button, { onClick, body: 'latest' });
		expect(onClick).not.toHaveBeenCalled();
		expect(post).not.toHaveBeenCalled();
		mutations.observe(document, {
			subtree: true,
			attributes: true,
			childList: true,
			characterData: true,
		});
		observers[0]!.sample();
		expect(mutations.takeRecords()).toHaveLength(0);
		expect(post).toHaveBeenCalledExactlyOnceWith(
			window.location.origin + '/output',
			expect.objectContaining({ body: 'latest' }),
		);
		expect(onClick).not.toHaveBeenCalled();
		view.click('button');
		expect(onClick).toHaveBeenCalledOnce();
	} finally {
		mutations.disconnect();
		view.unmount();
	}
});
