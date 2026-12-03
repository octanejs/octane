import { describe, expect, it, vi } from 'vitest';
import { createRoot, flushSync, useEffect } from 'octane';
import { clone, drainPassiveEffects, template } from 'octane/internal/client';

describe('lazy client initialization', () => {
	it('parses a template on its first clone and reuses that parsed template', () => {
		const createElement = vi.spyOn(document, 'createElement');

		try {
			const token = template('<section data-lazy-template="ready"><span></span></section>');
			const templateCreations = () =>
				createElement.mock.calls.filter(([tagName]) => tagName === 'template');

			expect(templateCreations()).toHaveLength(0);

			const first = clone(token);
			const second = clone(token);

			expect(templateCreations()).toHaveLength(1);
			expect(first).not.toBe(second);
			expect(first.outerHTML).toBe('<section data-lazy-template="ready"><span></span></section>');
			expect(second.outerHTML).toBe(first.outerHTML);
		} finally {
			createElement.mockRestore();
		}
	});

	// The channel carries the post-paint task after an animation frame. A host
	// that draws no frames drains passive work on its timer instead and never
	// opens a port, which in Node would keep the process alive.
	it('creates one post-paint channel only when a frame delivers passive work', () => {
		let constructions = 0;
		const frames: FrameRequestCallback[] = [];
		class TestMessageChannel {
			port1: { onmessage: ((event?: unknown) => void) | null } = { onmessage: null };
			port2 = {
				postMessage: () => this.port1.onmessage?.(),
			};
			constructor() {
				constructions++;
			}
		}

		vi.stubGlobal('MessageChannel', TestMessageChannel);
		vi.stubGlobal('requestAnimationFrame', undefined);

		const container = document.createElement('div');
		document.body.appendChild(container);
		const root = createRoot(container);
		const effectSlot = Symbol('lazy-client-initialization:passive');
		function WithoutPassiveEffect() {
			return null;
		}
		function WithPassiveEffect() {
			useEffect(() => {}, [], effectSlot);
			return null;
		}

		try {
			root.render(WithoutPassiveEffect);
			flushSync(() => {});
			expect(constructions).toBe(0);

			// No frames: the passive work drains without a channel.
			root.render(WithPassiveEffect);
			flushSync(() => {});
			drainPassiveEffects();
			expect(constructions).toBe(0);

			vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
				frames.push(callback);
				return frames.length;
			});
			root.render(WithoutPassiveEffect);
			flushSync(() => {});
			root.render(WithPassiveEffect);
			flushSync(() => {});
			expect(constructions).toBe(0);
			frames.shift()!(performance.now());
			expect(constructions).toBe(1);

			root.render(WithoutPassiveEffect);
			flushSync(() => {});
			root.render(WithPassiveEffect);
			flushSync(() => {});
			frames.shift()!(performance.now());
			expect(constructions).toBe(1);
		} finally {
			root.unmount();
			drainPassiveEffects();
			for (const frame of frames) frame(performance.now());
			container.remove();
			vi.unstubAllGlobals();
		}
	});
});
