import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync } from 'octane';
import { drainPassiveEffects } from 'octane/internal/client';
import { mount } from '../../../octane/tests/_helpers';
import { TransitionRafFixture } from '../_fixtures/transition-raf.tsrx';

describe('@octanejs/visx useTransition', () => {
	let view: ReturnType<typeof mount> | undefined;
	let frames: Map<number, FrameRequestCallback>;

	beforeEach(() => {
		let id = 0;
		frames = new Map();
		vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
			frames.set(++id, callback);
			return id;
		});
		vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((handle) => {
			frames.delete(handle);
		});
		view = mount(TransitionRafFixture, { items: ['a', 'b'] });
		drainPassiveEffects();
		frames.clear();
	});

	afterEach(() => {
		view?.unmount();
		view = undefined;
		vi.restoreAllMocks();
	});

	function show(...items: string[]) {
		flushSync(() => view!.update(TransitionRafFixture, { items }));
		flushSync(() => drainPassiveEffects());
		return rows();
	}

	function frame() {
		const pending = [...frames.values()];
		frames.clear();
		flushSync(() => pending.forEach((callback) => callback(0)));
		return rows();
	}

	function rows() {
		return view!.findAll('li').map((row) => row.textContent);
	}

	it('keeps a removed item in its leave style for one frame', () => {
		expect(show('a')).toEqual(['a:update', 'b:leave']);
		expect(frame()).toEqual(['a:update']);
	});

	it('keeps an item added before the frame that drops a removed one', () => {
		show('a');
		expect(show('a', 'c')).toEqual(['a:update', 'c:enter', 'b:leave']);
		expect(frame()).toEqual(['a:update', 'c:enter']);
	});

	it('keeps an item restored before the frame that would drop it', () => {
		show('a');
		expect(show('a', 'b')).toEqual(['a:update', 'b:update']);
		expect(frame()).toEqual(['a:update', 'b:update']);
	});

	it('cancels the leave frame on unmount', () => {
		show('a');
		const queued = [...frames.keys()];
		view!.unmount();
		view = undefined;
		drainPassiveEffects();
		// Octane's own scheduler queued the other frames.
		expect(queued.filter((handle) => !frames.has(handle))).toHaveLength(1);
	});
});
