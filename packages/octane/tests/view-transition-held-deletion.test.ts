import { afterEach, beforeEach, expect, it } from 'vitest';
import { act, createRoot, startTransition, type Root } from '../src/index.js';
import type { WritableSignal } from 'octane/signals';
import {
	installViewTransitionMocks,
	type ViewTransitionMocks,
} from './conformance/_helpers/view-transition-mocks';
import { PublishedReaderApp } from './_fixtures/view-transition-held-deletion.tsrx';

let mocks: ViewTransitionMocks;
let root: Root;
let container: HTMLDivElement;
let errors: unknown[];

beforeEach(() => {
	mocks = installViewTransitionMocks();
	container = document.createElement('div');
	document.body.append(container);
	errors = [];
	root = createRoot(container, { onUncaughtError: (error) => errors.push(error) });
});

afterEach(() => {
	root.unmount();
	container.remove();
	mocks.restore();
});

// A queued render of a component the interrupted ViewTransition commit deletes ran on the retired
// block and read its disposed useSignal$ scope (ScopeDisposedError).
it('skips a queued render of a component deleted when entering its root render lands a held commit', async () => {
	const events: string[] = [];
	let value$!: WritableSignal<number>;
	const expose$ = (signal: WritableSignal<number>) => (value$ = signal);
	await act(() => root.render(PublishedReaderApp, { page: true, expose$, events }));
	events.length = 0;
	// The native update never runs: the commit stays held while the transition prepares.
	(document as any).startViewTransition = () => {
		const pending = new Promise<void>(() => {});
		return { ready: pending, updateCallbackDone: pending, finished: pending, skipTransition() {} };
	};
	startTransition(() => {
		value$.set(1);
		root.render(PublishedReaderApp, { page: false, expose$, events });
	});
	await new Promise((resolve) => setTimeout(resolve, 40));
	expect(errors).toEqual([]);
	expect(events).toEqual(['render:1', 'unmount']);
	expect(container.textContent).toBe('');
});
