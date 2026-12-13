import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { setImmediate as nextHostTurn } from 'node:timers/promises';
import { act, createRoot, hydrateRoot, flushSync } from '../src/index.js';
import * as ServerRT from 'octane/server';
import * as ServerRTInternal from 'octane/internal/server';
import { prerender } from 'octane/static';
import { initializeHydrationEventCapture, interaction } from 'octane/hydration';
import { loadCompiledFixtureSource, loadServerFixture } from './_server-fixture.js';
import { collectPipeableStream, collectReadableStream } from './_server-stream.js';
import { rendererRangeClose } from '../src/stream-protocol.js';
// CLIENT-compiled fixture (registers click delegation at import).
import {
	Boundary,
	CatchOnlyInSuspense,
	DeferredAsyncLeaf,
	ErrorBoundaryInSuspense,
	DeferredStreamWithLiveSibling,
	DeferredStreamWithRetrySibling,
	DeferredStreamedSuspense,
	FactoryRejectionBoundary,
	IdBoundary,
	LateStyledBoundary,
	NestedDeferredStreamedHydrates,
	NestedStreamSeedScopes,
	ReplayedStreamBoundary,
	RootBoundary,
	Siblings,
	StyledBoundary,
} from './_fixtures/ssr-suspense.tsrx';
import { DeferredWithPermanentStaticStream } from './_fixtures/ssr-permanent-static-stream.tsrx';
import {
	BindingListFallbackBoundary,
	ListFallbackBoundary,
} from './_fixtures/ssr-stream-list-fallbacks.tsrx';
import { RawTemplateBoundary } from './conformance/_fixtures/fizz-streaming.tsrx';

// Streaming SSR — renderToPipeableStream / renderToReadableStream: shell with
// fallbacks + <template data-oct-b> sentinels, out-of-order hidden segments
// swapped in by the inline $OCTRC runtime, per-boundary hydration seeds.

const FIXTURE = join(process.cwd(), 'packages/octane/tests/_fixtures/ssr-suspense.tsrx');
const FIXTURE_ID = '/packages/octane/tests/_fixtures/ssr-suspense.tsrx';

function serverModule(): Record<string, any> {
	// Compile under the SAME root-relative id Vite hands the client transform: the
	// scoped-<style> class hash is filename-derived, so server/client markup
	// only matches (and hydration only adopts) when the ids agree.
	return loadCompiledFixtureSource(readFileSync(FIXTURE, 'utf8'), {
		id: FIXTURE_ID,
		mode: 'server',
	});
}
const server = serverModule();
const permanentStaticServer = loadServerFixture<{
	DeferredWithPermanentStaticStream: typeof DeferredWithPermanentStaticStream;
}>('packages/octane/tests/_fixtures/ssr-permanent-static-stream.tsrx');
const listFallbackServer = loadServerFixture<{
	ListFallbackBoundary: typeof ListFallbackBoundary;
	BindingListFallbackBoundary: typeof BindingListFallbackBoundary;
}>('packages/octane/tests/_fixtures/ssr-stream-list-fallbacks.tsrx');
const rawTemplateServer = loadServerFixture<{
	RawTemplateBoundary: typeof RawTemplateBoundary;
}>('packages/octane/tests/conformance/_fixtures/fizz-streaming.tsrx');

function deferred<T>() {
	let resolve!: (v: T) => void;
	let reject!: (e: any) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** Collects chunks; resolves when end() is called. */
function collector() {
	const chunks: string[] = [];
	let end!: () => void;
	const ended = new Promise<void>((res) => (end = res));
	return {
		chunks,
		ended,
		dest: {
			write: (c: string) => chunks.push(c),
			end: () => end(),
		},
	};
}

function protocolIds(html: string, attr = 'data-oct-b'): string[] {
	return [...html.matchAll(new RegExp(attr + '="([^"]+)"', 'g'))].map((match) => match[1]);
}

function swapCall(id: string): string {
	return '$OCTRC(' + JSON.stringify(id) + ')';
}

function errorCall(id: string): string {
	return '$OCTRX(' + JSON.stringify(id) + ')';
}

function staticErrorCall(id: string): string {
	return '$OCTRX(' + JSON.stringify(id) + ',1)';
}

/** Execute the stream's inline scripts the way a browser would (in order). */
function activate(container: HTMLElement, removeScripts = true): void {
	for (const s of Array.from(container.querySelectorAll('script'))) {
		if (s.getAttribute('type') === 'application/json') continue;
		// eslint-disable-next-line no-eval
		(0, eval)(s.textContent || '');
		if (removeScripts) s.remove();
	}
}

let container: HTMLElement;
beforeEach(() => {
	container = document.createElement('div');
	document.body.appendChild(container);
});
afterEach(() => {
	container.remove();
	delete (window as any).$OCTS;
	delete (window as any).$OCTRC;
	delete (window as any).$OCTRX;
});

describe('renderToPipeableStream — chunk protocol', () => {
	it.each([
		['pipeable', collectPipeableStream],
		['readable', collectReadableStream],
	] as const)(
		'hydrates the accepted render-phase content of a %s stream',
		async (_name, collect) => {
			const value = deferred<string>();
			const rendered = collect(server.ReplayedStreamBoundary, { promise: value.promise });
			value.resolve('ready');
			const result = await rendered;
			expect(result.errors).toEqual([]);
			container.innerHTML = result.html;
			activate(container);
			const button = container.querySelector<HTMLButtonElement>('[data-replayed-stream]')!;
			const shell = container.querySelector('p')!;
			expect(button.textContent).toBe('Accepted: ready');
			expect(button.id).not.toBe(shell.id);
			const contentId = button.id;
			const onClick = vi.fn();
			const onRecoverableError = vi.fn();
			const root = hydrateRoot(
				container,
				ReplayedStreamBoundary as any,
				{ promise: new Promise<string>(() => {}), onClick },
				{ onRecoverableError },
			);
			try {
				flushSync(() => {});
				expect(container.querySelector('[data-replayed-stream]')).toBe(button);
				expect(container.querySelector('p')).toBe(shell);
				expect(button.id).toBe(contentId);
				button.click();
				expect(onClick).toHaveBeenCalledWith('ready');
				expect(onRecoverableError).not.toHaveBeenCalled();
			} finally {
				root.unmount();
			}
		},
	);

	it('streams a deferred Hydrate child and later adopts its revealed DOM and seed', async () => {
		const serverValue = deferred<string>();
		const c = collector();
		const when = interaction({ events: 'click' });
		ServerRT.renderToPipeableStream(server.DeferredAsyncLeaf, {
			promise: serverValue.promise,
			when,
		}).pipe(c.dest);

		const shell = c.chunks[0];
		expect(shell).toContain('data-octane-hydrate-id');
		expect(shell).not.toContain('id="leaf"');

		serverValue.resolve('streamed deferred value');
		await c.ended;
		container.innerHTML = c.chunks.join('');
		activate(container);

		const serverLeaf = container.querySelector('#leaf');
		expect(serverLeaf?.textContent).toBe('streamed deferred value');
		const clientValue: any = new Promise<string>(() => {});
		const root = hydrateRoot(container, DeferredAsyncLeaf as any, {
			promise: clientValue,
			when,
		});
		flushSync(() => {});

		// Interaction opens the dormant boundary. The nested stream seed lets its
		// unresolved client promise adopt the revealed server result synchronously.
		serverLeaf!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
		await vi.waitFor(() => expect(clientValue.status).toBe('fulfilled'));
		expect(clientValue.value).toBe('streamed deferred value');
		expect(container.querySelector('#leaf')).toBe(serverLeaf);
		root.unmount();
	});

	it('waits for a pending streamed reveal before activating deferred hydration', async () => {
		const serverValue = deferred<string>();
		const clientValue: any = new Promise<string>(() => {});
		const onClick = vi.fn();
		const onHydrated = vi.fn();
		const when = interaction({ events: 'click' });
		const c = collector();
		ServerRT.renderToPipeableStream(server.DeferredStreamedSuspense, {
			promise: serverValue.promise,
			when,
		}).pipe(c.dest);

		container.innerHTML = c.chunks.join('');
		activate(container);
		const shellChunkCount = c.chunks.length;
		const fallback = container.querySelector('#deferred-stream-action') as HTMLButtonElement;
		expect(fallback.textContent).toBe('Loading streamed content');

		const root = hydrateRoot(container, DeferredStreamedSuspense as any, {
			promise: clientValue,
			when,
			onClick,
			onHydrated,
		});
		try {
			expect(() => fallback.click()).not.toThrow();
			await act(() => {});

			// Activation must stay dormant while the server still owns the pending
			// reveal. Claiming the fallback now strands the later server result.
			expect(container.querySelector('#deferred-stream-action')).toBe(fallback);
			expect(onHydrated).not.toHaveBeenCalled();
			expect(onClick).not.toHaveBeenCalled();

			serverValue.resolve('Streamed content');
			await c.ended;
			container.insertAdjacentHTML('beforeend', c.chunks.slice(shellChunkCount).join(''));
			activate(container);
			const revealed = container.querySelector('#deferred-stream-action') as HTMLButtonElement;
			expect(revealed.textContent).toBe('Streamed content');

			await vi.waitFor(async () => {
				await act(() => {});
				expect(onHydrated).toHaveBeenCalledOnce();
			});
			expect(container.querySelector('#deferred-stream-action')).toBe(revealed);
			expect(onClick).toHaveBeenCalledOnce();
			expect(onClick).toHaveBeenCalledWith('Streamed content');
		} finally {
			root.unmount();
		}
	});

	it('replays pre-root interaction after the pending stream reveals', async () => {
		const serverValue = deferred<string>();
		const clientValue: any = new Promise<string>(() => {});
		const onClick = vi.fn();
		const onHydrated = vi.fn();
		const when = interaction({ events: 'click' });
		const c = collector();
		ServerRT.renderToPipeableStream(server.DeferredStreamedSuspense, {
			promise: serverValue.promise,
			when,
		}).pipe(c.dest);

		container.innerHTML = c.chunks.join('');
		activate(container);
		const shellChunkCount = c.chunks.length;
		const fallback = container.querySelector('#deferred-stream-action') as HTMLButtonElement;
		initializeHydrationEventCapture(document);
		fallback.click();
		expect(onClick).not.toHaveBeenCalled();

		// The stream can replace the event target before hydrateRoot consumes the
		// queued intent. Replay must address the corresponding revealed element.
		serverValue.resolve('Pre-root streamed content');
		await c.ended;
		container.insertAdjacentHTML('beforeend', c.chunks.slice(shellChunkCount).join(''));
		activate(container);
		const revealed = container.querySelector('#deferred-stream-action') as HTMLButtonElement;
		expect(revealed.textContent).toBe('Pre-root streamed content');

		const root = hydrateRoot(container, DeferredStreamedSuspense as any, {
			promise: clientValue,
			when,
			onClick,
			onHydrated,
		});
		try {
			await vi.waitFor(async () => {
				await act(() => {});
				expect(onHydrated).toHaveBeenCalledOnce();
			});
			expect(container.querySelector('#deferred-stream-action')).toBe(revealed);
			expect(onClick).toHaveBeenCalledOnce();
			expect(onClick).toHaveBeenCalledWith('Pre-root streamed content');
		} finally {
			root.unmount();
		}
	});

	it('replays to a surviving sibling when a preceding stream changes element count', async () => {
		const serverValue = deferred<string>();
		const clientValue: any = new Promise<string>(() => {});
		const onClick = vi.fn();
		const onHydrated = vi.fn();
		const when = interaction({ events: 'click' });
		const c = collector();
		ServerRT.renderToPipeableStream(server.DeferredStreamWithLiveSibling, {
			promise: serverValue.promise,
			when,
		}).pipe(c.dest);

		container.innerHTML = c.chunks.join('');
		activate(container);
		const shellChunkCount = c.chunks.length;
		const sibling = container.querySelector('#stream-live-sibling') as HTMLButtonElement;
		const root = hydrateRoot(container, DeferredStreamWithLiveSibling as any, {
			promise: clientValue,
			when,
			onClick,
			onHydrated,
		});
		try {
			sibling.click();
			await act(() => {});
			expect(onClick).not.toHaveBeenCalled();
			expect(onHydrated).not.toHaveBeenCalled();

			serverValue.resolve('First streamed node');
			await c.ended;
			container.insertAdjacentHTML('beforeend', c.chunks.slice(shellChunkCount).join(''));
			activate(container);
			expect(container.querySelector('#streamed-first-value')?.textContent).toBe(
				'First streamed node',
			);
			expect(container.querySelector('#streamed-second-value')?.textContent).toBe(
				'Second streamed node',
			);

			await vi.waitFor(async () => {
				await act(() => {});
				expect(onHydrated).toHaveBeenCalledOnce();
			});
			expect(container.querySelector('#stream-live-sibling')).toBe(sibling);
			expect(onClick).toHaveBeenCalledOnce();
		} finally {
			root.unmount();
		}
	});

	it('does not make an outer Hydrate wait for a nested Hydrate stream reveal', async () => {
		const serverValue = deferred<string>();
		const clientValue: any = new Promise<string>(() => {});
		const onOuterClick = vi.fn();
		const onInnerClick = vi.fn();
		const onOuterHydrated = vi.fn();
		const onInnerHydrated = vi.fn();
		const outerWhen = interaction({ events: 'click' });
		const innerWhen = interaction({ events: 'click' });
		const c = collector();
		ServerRT.renderToPipeableStream(server.NestedDeferredStreamedHydrates, {
			promise: serverValue.promise,
			outerWhen,
			innerWhen,
		}).pipe(c.dest);

		container.innerHTML = c.chunks.join('');
		activate(container);
		const shellChunkCount = c.chunks.length;
		const outer = container.querySelector('#outer-deferred-stream-action') as HTMLButtonElement;
		const nestedFallback = container.querySelector(
			'#nested-deferred-stream-action',
		) as HTMLButtonElement;
		expect(nestedFallback.textContent).toBe('Loading nested stream');

		const root = hydrateRoot(container, NestedDeferredStreamedHydrates as any, {
			promise: clientValue,
			outerWhen,
			innerWhen,
			onOuterClick,
			onInnerClick,
			onOuterHydrated,
			onInnerHydrated,
		});
		try {
			outer.click();
			await vi.waitFor(async () => {
				await act(() => {});
				expect(onOuterHydrated).toHaveBeenCalledOnce();
			});

			// The pending record belongs to the independently dormant inner marker.
			// It must survive outer adoption and must not delay the outer replay.
			expect(container.querySelector('#outer-deferred-stream-action')).toBe(outer);
			expect(container.querySelector('#nested-deferred-stream-action')).toBe(nestedFallback);
			expect(onOuterClick).toHaveBeenCalledOnce();
			expect(onInnerHydrated).not.toHaveBeenCalled();
			expect(onInnerClick).not.toHaveBeenCalled();

			serverValue.resolve('Nested streamed content');
			await c.ended;
			container.insertAdjacentHTML('beforeend', c.chunks.slice(shellChunkCount).join(''));
			activate(container);
			const revealed = container.querySelector(
				'#nested-deferred-stream-action',
			) as HTMLButtonElement;
			expect(revealed.textContent).toBe('Nested streamed content');
			expect(onInnerHydrated).not.toHaveBeenCalled();

			revealed.click();
			await vi.waitFor(async () => {
				await act(() => {});
				expect(onInnerHydrated).toHaveBeenCalledOnce();
			});
			expect(container.querySelector('#nested-deferred-stream-action')).toBe(revealed);
			expect(onInnerClick).toHaveBeenCalledOnce();
			expect(onInnerClick).toHaveBeenCalledWith('Nested streamed content');
		} finally {
			root.unmount();
		}
	});

	it('does not make an outer Hydrate wait for a permanent-static stream reveal', async () => {
		const serverValue = deferred<string>();
		const onClick = vi.fn();
		const onHydrated = vi.fn();
		const when = interaction({ events: 'click' });
		const c = collector();
		ServerRT.renderToPipeableStream(permanentStaticServer.DeferredWithPermanentStaticStream, {
			promise: serverValue.promise,
			when,
		}).pipe(c.dest);

		container.innerHTML = c.chunks.join('');
		activate(container);
		const [staticBoundaryId] = protocolIds(c.chunks.join(''));
		const shellChunkCount = c.chunks.length;
		const staticFallback = container.querySelector(
			'#permanent-static-stream-value',
		) as HTMLSpanElement;
		const action = container.querySelector(
			'#deferred-permanent-static-action',
		) as HTMLButtonElement;
		const root = hydrateRoot(container, DeferredWithPermanentStaticStream as any, {
			promise: new Promise<string>(() => {}),
			when,
			onClick,
			onHydrated,
		});
		try {
			action.click();
			await vi.waitFor(async () => {
				await act(() => {});
				expect(onHydrated).toHaveBeenCalledOnce();
			});

			// The static subtree stays under the server stream's ownership while the
			// live sibling hydrates and replays independently.
			expect(container.querySelector('#deferred-permanent-static-action')).toBe(action);
			expect(container.querySelector('#permanent-static-stream-value')).toBe(staticFallback);
			expect(onClick).toHaveBeenCalledOnce();

			serverValue.resolve('Permanent static streamed content');
			await c.ended;
			const tail = c.chunks.slice(shellChunkCount).join('');
			expect(tail).not.toContain('data-oct-seed');
			container.insertAdjacentHTML('beforeend', tail);
			activate(container);
			expect((window as any).$OCTS?.[staticBoundaryId]).toBeUndefined();
			expect(container.querySelector('#permanent-static-stream-value')?.textContent).toBe(
				'Permanent static streamed content',
			);
		} finally {
			root.unmount();
		}
	});

	it('renders a catch-only fallback for a synchronous permanent-static error', async () => {
		const c = collector();
		const error = new Error('static shell boom');
		const onShellError = vi.fn();
		ServerRT.renderToPipeableStream(
			permanentStaticServer.PermanentStaticSyncCaught,
			{ error },
			{ onShellError },
		).pipe(c.dest);

		await c.ended;
		expect(onShellError).not.toHaveBeenCalled();
		container.innerHTML = c.chunks.join('');
		expect(container.querySelector('#permanent-static-sync-catch')?.textContent).toBe(
			'static shell boom',
		);
	});

	it('retains a permanent-static fallback when its pending stream rejects', async () => {
		const value = deferred<string>();
		const c = collector();
		const onError = vi.fn();
		const onAllReady = vi.fn();
		ServerRT.renderToPipeableStream(
			permanentStaticServer.PermanentStaticRejectedStream,
			{ promise: value.promise },
			{ onError, onAllReady },
		).pipe(c.dest);

		container.innerHTML = c.chunks.join('');
		activate(container);
		const shellChunkCount = c.chunks.length;
		const [id] = protocolIds(c.chunks.join(''));
		const fallback = container.querySelector('#permanent-static-rejected-fallback');
		value.reject(new Error('static stream boom'));
		await c.ended;
		const tail = c.chunks.slice(shellChunkCount).join('');
		expect(tail).toContain(staticErrorCall(id));
		expect(tail).not.toContain(errorCall(id));
		container.insertAdjacentHTML('beforeend', tail);
		activate(container);

		expect(container.querySelector('template[data-oct-b]')).toBeNull();
		expect(container.querySelector('#permanent-static-rejected-fallback')).toBe(fallback);
		expect(onError).toHaveBeenCalledWith(
			expect.objectContaining({ message: 'static stream boom' }),
		);
		expect(onAllReady).toHaveBeenCalledOnce();
	});

	it('reveals an authored error fallback when a permanent-static stream rejects', async () => {
		const value = deferred<string>();
		const c = collector();
		const onError = vi.fn();
		ServerRT.renderToPipeableStream(
			permanentStaticServer.PermanentStaticCaughtStream,
			{ promise: value.promise },
			{ onError },
		).pipe(c.dest);

		container.innerHTML = c.chunks.join('');
		activate(container);
		const shellChunkCount = c.chunks.length;
		expect(container.querySelector('#permanent-static-caught-fallback')?.textContent).toBe(
			'Caught fallback',
		);
		const error = new Error('caught static stream boom');
		value.reject(error);
		await c.ended;
		const tail = c.chunks.slice(shellChunkCount).join('');
		container.insertAdjacentHTML('beforeend', tail);
		activate(container);

		expect(container.querySelector('#permanent-static-caught-fallback')).toBeNull();
		expect(container.querySelector('#permanent-static-caught-error')?.textContent).toBe(
			'caught static stream boom',
		);
		expect(onError).not.toHaveBeenCalled();
	});

	it('retains a permanent-static fallback when the stream aborts', async () => {
		const value = deferred<string>();
		const c = collector();
		const onError = vi.fn();
		const onAllReady = vi.fn();
		const render = ServerRT.renderToPipeableStream(
			permanentStaticServer.PermanentStaticRejectedStream,
			{ promise: value.promise },
			{ onError, onAllReady },
		);
		render.pipe(c.dest);

		container.innerHTML = c.chunks.join('');
		activate(container);
		const shellChunkCount = c.chunks.length;
		const [id] = protocolIds(c.chunks.join(''));
		const fallback = container.querySelector('#permanent-static-rejected-fallback');
		render.abort(new Error('static stream aborted'));
		await c.ended;
		const tail = c.chunks.slice(shellChunkCount).join('');
		expect(tail).toContain(staticErrorCall(id));
		container.insertAdjacentHTML('beforeend', tail);
		activate(container);

		expect(container.querySelector('template[data-oct-b]')).toBeNull();
		expect(container.querySelector('#permanent-static-rejected-fallback')).toBe(fallback);
		expect(onError).toHaveBeenCalledWith(
			expect.objectContaining({ message: 'static stream aborted' }),
		);
		expect(onAllReady).toHaveBeenCalledOnce();
	});

	it.each([
		'act',
		'retry deadline',
		'retry deadline after sibling removal',
		'retry deadline after replacement',
	] as const)(
		'releases deferred activation when a pending stream degrades to client rendering (%s)',
		async (mode) => {
			const timed = mode !== 'act';
			const withSibling = mode === 'retry deadline after sibling removal';
			const withReplacement = mode === 'retry deadline after replacement';
			const recoveredValue = withReplacement ? 'Updated recovery' : 'Client recovery';
			if (timed) {
				vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
			}
			const advance = async (ms = 0): Promise<void> => {
				await vi.advanceTimersByTimeAsync(ms);
				// Keep paint/host work real while the retry clock stays fixed. An empty
				// act would obscure the distinction between a completed retry and commit.
				await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
				for (let turn = 0; turn < 4; turn++) await nextHostTurn();
			};
			let root: ReturnType<typeof hydrateRoot> | undefined;
			let recentFallbackRoot: ReturnType<typeof createRoot> | undefined;
			const recentFallbackContainer = document.createElement('div');
			try {
				const visibleActions = () =>
					Array.from(
						container.querySelectorAll<HTMLButtonElement>('#deferred-stream-action'),
					).filter((button) => {
						for (
							let ancestor: HTMLElement | null = button;
							ancestor !== null;
							ancestor = ancestor.parentElement
						) {
							if (ancestor.style.display === 'none' || ancestor.hidden) return false;
						}
						return true;
					});
				const started = performance.now();
				const deliveries: Array<{ event: string; time: number; value: string | null }> = [];
				const serverValue = deferred<string>();
				const clientValue = deferred<string>();
				const siblingValue = deferred<string>();
				const onClick = vi.fn((value: string) => {
					deliveries.push({ event: 'click', time: performance.now() - started, value });
				});
				const onHydrated = vi.fn(() => {
					deliveries.push({
						event: 'hydrated',
						time: performance.now() - started,
						value: visibleActions()[0]?.textContent ?? null,
					});
				});
				const onError = vi.fn();
				const when = interaction({ events: 'click' });
				const c = collector();
				const clientComponent = withSibling
					? DeferredStreamWithRetrySibling
					: DeferredStreamedSuspense;
				const render = ServerRT.renderToPipeableStream(
					withSibling ? server.DeferredStreamWithRetrySibling : server.DeferredStreamedSuspense,
					{ promise: serverValue.promise, siblingPromise: serverValue.promise, when },
					{ onError },
				);
				render.pipe(c.dest);

				container.innerHTML = c.chunks.join('');
				activate(container);
				const shellChunkCount = c.chunks.length;
				const fallback = container.querySelector('#deferred-stream-action') as HTMLButtonElement;
				const clientProps = {
					promise: clientValue.promise,
					siblingPromise: siblingValue.promise,
					when,
					onClick,
					onHydrated,
				};
				root = hydrateRoot(container, clientComponent as any, clientProps);
				if (timed) {
					// React 19.2.7 also throttles an aborted stream's client retry after
					// a recent fallback, even when a click requested hydration. A real
					// client fallback supplies the shared clock's observable starting point.
					document.body.appendChild(recentFallbackContainer);
					recentFallbackRoot = createRoot(recentFallbackContainer);
					recentFallbackRoot.render(Boundary, { promise: new Promise<string>(() => {}) });
					expect(recentFallbackContainer.querySelector('.loading')?.textContent).toBe('loading');
				}
				fallback.click();
				if (timed) await advance();
				else await act(() => {});
				expect(onHydrated).not.toHaveBeenCalled();

				render.abort(new Error('defer to client'));
				await c.ended;
				container.insertAdjacentHTML('beforeend', c.chunks.slice(shellChunkCount).join(''));
				activate(container);
				expect(container.querySelector('#deferred-stream-action')).toBe(fallback);
				expect(onError).toHaveBeenCalled();

				if (timed) {
					// Resolve before post-abort activation drains, as in the act case.
					// Ordinary hydration is not required to wait for unknown pending data.
					clientValue.resolve('Client recovery');
					siblingValue.resolve('Sibling recovery');
					await advance();
					const observeAfter = async (elapsed: number) => {
						await advance(elapsed);
						return {
							time: performance.now() - started,
							content: visibleActions().map((button) => button.textContent),
							hydrated: onHydrated.mock.calls.length,
							clicks: onClick.mock.calls.length,
						};
					};
					// Observe only connected, visible controls: a completed primary may
					// already exist hidden alongside the fallback while its commit waits.
					const beforeUpdate = await observeAfter(20);
					if (withSibling) {
						expect(container.querySelector('#stream-sibling-pending')?.textContent).toBe(
							'Loading sibling',
						);
						flushSync(() => {
							container.querySelector<HTMLButtonElement>('#remove-stream-sibling')!.click();
						});
						await advance();
						expect(container.querySelector('#stream-sibling-pending')).toBeNull();
					} else if (withReplacement) {
						flushSync(() => {
							root!.render(clientComponent as any, {
								...clientProps,
								promise: Promise.resolve('Updated recovery'),
							});
						});
						await advance();
					}
					// Superseding one completed retry does not make another staged
					// primary visible, or authorize replay into its loading control.
					expect(onHydrated).not.toHaveBeenCalled();
					expect(onClick).not.toHaveBeenCalled();
					expect([beforeUpdate, await observeAfter(79), await observeAfter(1)]).toEqual([
						{ time: 20, content: ['Loading streamed content'], hydrated: 0, clicks: 0 },
						{ time: 99, content: ['Loading streamed content'], hydrated: 0, clicks: 0 },
						{ time: 100, content: [recoveredValue], hydrated: 1, clicks: 1 },
					]);
					expect(deliveries).toEqual([
						{ event: 'hydrated', time: 100, value: recoveredValue },
						{ event: 'click', time: 100, value: recoveredValue },
					]);
				} else {
					await act(() => clientValue.resolve('Client recovery'));
					await vi.waitFor(async () => {
						await act(() => {});
						expect(onHydrated).toHaveBeenCalledOnce();
					});
				}
				expect(visibleActions().map((button) => button.textContent)).toEqual([recoveredValue]);
				expect(onHydrated).toHaveBeenCalledOnce();
				expect(onClick).toHaveBeenCalledOnce();
				expect(onClick).toHaveBeenCalledWith(recoveredValue);
			} finally {
				root?.unmount();
				recentFallbackRoot?.unmount();
				recentFallbackContainer.remove();
				if (timed) {
					await advance();
					vi.useRealTimers();
				}
			}
		},
	);

	it('flushes the shell with the fallback + template sentinel, then the segment', async () => {
		const d = deferred<string>();
		const c = collector();
		const events: string[] = [];
		const { pipe } = ServerRT.renderToPipeableStream(
			server.Boundary,
			{ promise: d.promise },
			{
				onShellReady: () => events.push('shell'),
				onAllReady: () => events.push('all'),
			},
		);
		pipe(c.dest);
		// The shell flushes synchronously: fallback + sentinel + swap runtime.
		expect(c.chunks).toHaveLength(1);
		const shell = c.chunks[0];
		const [id] = protocolIds(shell);
		expect(id).not.toBe('0');
		expect(id).toMatch(/^[a-zA-Z0-9_-]+$/);
		expect(shell).toContain('<template data-oct-b="' + id + '"></template>');
		expect(shell).toContain('loading');
		expect(shell).toContain('$OCTRC=');
		expect(shell).not.toContain('class="ok"');
		expect(events).toEqual(['shell']);

		d.resolve('streamed!');
		await c.ended;
		expect(events).toEqual(['shell', 'all']);
		container.innerHTML = c.chunks.join('');
		activate(container);
		expect(container.querySelector('.loading')).toBeNull();
		expect(container.querySelector('.ok')?.textContent).toBe('streamed!');
		// The boundary's use() value is available to hydration only after its
		// segment has been activated.
		expect((window as any).$OCTS[id]).toContain('streamed!');
		expect(shell).not.toContain('streamed!');
	});

	it('streams ordinary markup compactly while safely revealing and hydrating script-shaped raw HTML', async () => {
		const source =
			'<!--authored-comment-->' +
			'<span id="carrier-live" data-open="<!--<script>" ' +
			'data-close="</ScRiPt><ScRiPt data-pwn=carrier>">visible</span>' +
			'</template><button id="carrier-button">ready</button>';
		const serverValue = deferred<string>();
		const output = collector();
		ServerRT.renderToPipeableStream(rawTemplateServer.RawTemplateBoundary, {
			promise: serverValue.promise,
		}).pipe(output.dest);

		serverValue.resolve(source);
		await output.ended;
		const segment = output.chunks.slice(1).join('');

		// Ordinary HTML remains compact on the public response while script-shaped
		// user input cannot terminate the JSON carrier or enter double-escaped mode.
		expect(segment).toContain('<!--authored-comment-->');
		expect(segment).toContain('<span id=');
		expect(segment).toContain('</template><button id=');

		container.innerHTML = output.chunks.join('');
		const carrier = container.querySelector('[data-oct-s] > script[type="application/json"]');
		expect(carrier).not.toBeNull();
		expect(JSON.parse(carrier!.textContent!)).toContain(source);
		expect(container.querySelector('[data-pwn]')).toBeNull();

		activate(container);
		const content = container.querySelector('#raw-template-content') as HTMLDivElement;
		const live = container.querySelector('#carrier-live') as HTMLSpanElement;
		const button = container.querySelector('#carrier-button') as HTMLButtonElement;
		expect(live.textContent).toBe('visible');
		expect(live.getAttribute('data-open')).toBe('<!--<script>');
		expect(live.getAttribute('data-close')).toBe('</ScRiPt><ScRiPt data-pwn=carrier>');
		expect(button.textContent).toBe('ready');
		expect(container.querySelector('#raw-template-loading')).toBeNull();
		expect(container.querySelector('[data-pwn]')).toBeNull();

		const clientValue = new Promise<string>(() => {});
		const root = hydrateRoot(container, RawTemplateBoundary, { promise: clientValue });
		try {
			flushSync(() => {});
			expect(container.querySelector('#raw-template-content')).toBe(content);
			expect(container.querySelector('#carrier-live')).toBe(live);
			expect(container.querySelector('#carrier-button')).toBe(button);
			expect(container.querySelector('[data-pwn]')).toBeNull();
		} finally {
			root.unmount();
		}
	});

	it('ends a revealed fallback at the boundary close the client range parser finds', async () => {
		const d = deferred<string>();
		const c = collector();
		ServerRT.renderToPipeableStream(server.Boundary, { promise: d.promise }).pipe(c.dest);
		d.resolve('done');
		await c.ended;
		container.innerHTML = c.chunks[0];
		const runtimeScript = Array.from(container.querySelectorAll('script')).find((script) =>
			(script.textContent || '').includes('$OCTRC=function'),
		);
		// eslint-disable-next-line no-eval
		(0, eval)(runtimeScript!.textContent || '');

		// Each payload opens the fallback. When the client counts it as a range,
		// the first close belongs to it and `.after` is still fallback content;
		// otherwise that close ends the boundary and `.after` follows it. The
		// inline swap must draw the same line, or hydration adopts a different
		// boundary than the reveal produced.
		const payloads = [
			'f1',
			'[',
			'[2',
			'[f0',
			'[f1',
			'[f0;b;v;0',
			'[f1;b;v;0',
			'[b;v;root',
			'[b;v;0;t',
			'[b;v;0;v',
			'[b;v;0;s',
			'[b;v;0;o',
			'[b;v;0;0',
			'[b;v;0;12',
			'[b;v;0;-1',
			'[b;v;0;y',
			'[b;v;0;y0',
			'[b;v;0;y2',
			'[b;v;0;k;s:"a;b"',
			'[b;v;0;k;n:1',
			'[b;v;0;k;s:"\u2028"',
			'[1',
			'[02',
			'[f',
			'[f2',
			'[f0;',
			'[f0;b;v',
			'[f0;b;v;',
			'[f0;b;v;0;1',
			'[b;',
			'[b;v',
			'[b;v;0',
			'[b;v;0;',
			'[b;;0;t',
			'[b;v;;t',
			'[b;v;0;x',
			'[b;v;0;01',
			'[b;v;0;-2',
			'[b;v;0;y3',
			'[b;v;0;y01',
			'[b;v;0;k',
			'[b;v;0;k;s:',
			'[b;v;0;k;x:1',
			'[x',
			'[$:0',
			'[$?p',
			'[$!e3',
			'[$',
			'[if IE]><![endif]',
		];
		for (const payload of payloads) {
			container.innerHTML =
				'<!--[--><template data-oct-b="p"></template><!--' +
				payload +
				'--><i class="fallback">loading</i><!--]--><b class="after">after</b><!--]-->' +
				'<div hidden data-oct-s="p"><span class="ready">ready</span></div>';
			const clientClose = rendererRangeClose(container.firstChild);
			const afterInBoundary = clientClose === container.lastChild?.previousSibling;

			(window as any).$OCTRC('p');
			expect(container.querySelector('.fallback'), payload).toBeNull();
			expect(container.querySelector('.ready')?.textContent, payload).toBe('ready');
			expect(container.querySelector('.after') === null, payload).toBe(afterInBoundary);
		}
	});

	it.each([
		['list items', 'ListFallbackBoundary', ListFallbackBoundary, ['a', 'b']],
		['an @empty list', 'ListFallbackBoundary', ListFallbackBoundary, []],
		['a binding view list', 'BindingListFallbackBoundary', BindingListFallbackBoundary, ['a']],
		[
			'a binding view with several items',
			'BindingListFallbackBoundary',
			BindingListFallbackBoundary,
			['a', 'b', 'c'],
		],
	] as const)(
		'reveals and hydrates a streamed boundary whose fallback renders %s',
		async (_label, name, Client, items) => {
			const d = deferred<string>();
			const c = collector();
			ServerRT.renderToPipeableStream(listFallbackServer[name], {
				promise: d.promise,
				items,
			}).pipe(c.dest);
			expect(c.chunks[0]).toContain('list-fallback-tail');
			d.resolve('rows ready');
			await c.ended;

			container.innerHTML = c.chunks.join('');
			activate(container);
			expect(
				container.querySelector('.list-fallback-item, .list-fallback-empty, .list-fallback-tail'),
			).toBeNull();
			const ready = container.querySelector('.rows-ready');
			const after = container.querySelector('#list-fallback-after') as HTMLButtonElement;
			expect(ready?.textContent).toBe('rows ready');
			expect(container.querySelector('#list-fallback')!.textContent).toBe('rows ready0');

			const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
			const onRecoverableError = vi.fn();
			const root = hydrateRoot(
				container,
				Client as any,
				{ promise: new Promise<string>(() => {}), items },
				{ onRecoverableError },
			);
			try {
				flushSync(() => {});
				expect(container.querySelector('.rows-ready')).toBe(ready);
				expect(container.querySelector('#list-fallback-after')).toBe(after);
				expect(errorSpy).not.toHaveBeenCalled();
				expect(onRecoverableError).not.toHaveBeenCalled();
				flushSync(() => after.click());
				expect(container.querySelector('#list-fallback')!.textContent).toBe('rows ready1');
			} finally {
				root.unmount();
				errorSpy.mockRestore();
			}
			expect(container.querySelector('#list-fallback')).toBeNull();
		},
	);

	it.each([
		['list items', 'ListFallbackBoundary', ListFallbackBoundary],
		['a binding view list', 'BindingListFallbackBoundary', BindingListFallbackBoundary],
	] as const)(
		'keeps a still-pending shell whose fallback renders %s until its content streams in',
		async (_label, name, Client) => {
			const items = ['a', 'b'];
			const d = deferred<string>();
			const c = collector();
			ServerRT.renderToPipeableStream(listFallbackServer[name], { promise: d.promise, items }).pipe(
				c.dest,
			);
			container.innerHTML = c.chunks[0];
			activate(container);
			const after = container.querySelector('#list-fallback-after') as HTMLButtonElement;
			const fallbackItems = [...container.querySelectorAll('.list-fallback-item')];

			// As React leaves a pending dehydrated boundary, the server's fallback
			// stays until the segment arrives, and the sibling after it hydrates.
			const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
			const onRecoverableError = vi.fn();
			const client = deferred<string>();
			const root = hydrateRoot(
				container,
				Client as any,
				{ promise: client.promise, items },
				{ onRecoverableError },
			);
			try {
				flushSync(() => {});
				expect(container.querySelector('template[data-oct-b]')).not.toBeNull();
				expect([...container.querySelectorAll('.list-fallback-item')]).toEqual(fallbackItems);
				expect(container.querySelectorAll('.list-fallback-tail')).toHaveLength(1);
				expect(container.querySelector('#list-fallback-after')).toBe(after);
				flushSync(() => after.click());
				expect(after.textContent).toBe('1');

				// The client's own data does not replace the server's fallback.
				await act(() => client.resolve('client rows'));
				expect([...container.querySelectorAll('.list-fallback-item')]).toEqual(fallbackItems);

				d.resolve('server rows');
				await c.ended;
				container.insertAdjacentHTML('beforeend', c.chunks.slice(1).join(''));
				activate(container);
				const ready = container.querySelector('.rows-ready');
				await act(() => {});
				expect(container.querySelector('.rows-ready')).toBe(ready);
				expect(container.querySelector('#list-fallback')!.textContent).toBe('server rows1');
				expect(container.querySelector('#list-fallback-after')).toBe(after);
				expect(errorSpy).not.toHaveBeenCalled();
				expect(onRecoverableError).not.toHaveBeenCalled();
			} finally {
				root.unmount();
				errorSpy.mockRestore();
			}
		},
	);

	it('streams independent sibling boundaries as separate segments', async () => {
		const a = deferred<string>();
		const b = deferred<string>();
		const c = collector();
		const { pipe } = ServerRT.renderToPipeableStream(server.Siblings, {
			a: a.promise,
			b: b.promise,
		});
		pipe(c.dest);
		const [aId, bId] = protocolIds(c.chunks[0]);
		expect(aId).not.toBe(bId);

		a.resolve('alpha');
		b.resolve('beta');
		await c.ended;
		const tail = c.chunks.slice(1).join('');
		expect(tail).toContain('data-oct-s="' + aId + '"');
		expect(tail).toContain('data-oct-s="' + bId + '"');
		expect(tail).toContain('alpha');
		expect(tail).toContain('beta');
	});

	it('keeps a transient object @for key stable across streaming passes', async () => {
		const value = deferred<string>();
		const c = collector();
		ServerRT.renderToPipeableStream(server.TransientObjectKeyBoundary, {
			promise: value.promise,
		}).pipe(c.dest);
		expect(c.chunks[0]).toContain('transient-object-loading');
		value.resolve('object key ready');
		await c.ended;

		container.innerHTML = c.chunks.join('');
		activate(container);
		expect(container.querySelector('.transient-object-loading')).toBeNull();
		expect(container.querySelector('.transient-object-ready')?.textContent).toBe(
			'object key ready',
		);
	});

	it('keeps stable @for keys attached to their streamed boundaries after a reorder', async () => {
		const a = deferred<string>();
		const b = deferred<string>();
		const props = {
			items: [
				{ id: 'a', promise: a.promise },
				{ id: 'b', promise: b.promise },
			],
		};
		const c = collector();
		const onError = vi.fn();
		ServerRT.renderToPipeableStream(server.StableKeyReorderBoundary, props, {
			onError,
		}).pipe(c.dest);
		expect(c.chunks[0]).toContain('a:loading');
		expect(c.chunks[0]).toContain('b:loading');

		props.items.reverse();
		a.resolve('alpha');
		b.resolve('beta');
		await c.ended;
		expect(onError).not.toHaveBeenCalled();

		container.innerHTML = c.chunks.join('');
		activate(container);
		expect(
			Array.from(container.querySelectorAll('.stable-key-ready'), (node) => node.textContent),
		).toEqual(['a:alpha', 'b:beta']);
		expect(container.querySelector('.stable-key-loading')).toBeNull();
	});

	it('uses opaque render-scoped ids when two streams share one document', async () => {
		const a = deferred<string>();
		const b = deferred<string>();
		const first = collector();
		const second = collector();
		ServerRT.renderToPipeableStream(server.Boundary, { promise: a.promise }).pipe(first.dest);
		ServerRT.renderToPipeableStream(server.Boundary, { promise: b.promise }).pipe(second.dest);
		const [firstId] = protocolIds(first.chunks[0]);
		const [secondId] = protocolIds(second.chunks[0]);
		expect(firstId).not.toBe(secondId);

		// Interleave the segment order across two roots. A document-global numeric
		// id would swap both chunks into the first template and cross the seeds.
		b.resolve('second');
		a.resolve('first');
		await Promise.all([first.ended, second.ended]);
		container.innerHTML =
			'<section id="stream-a">' +
			first.chunks[0] +
			'</section><section id="stream-b">' +
			second.chunks[0] +
			'</section>' +
			second.chunks.slice(1).join('') +
			first.chunks.slice(1).join('');
		activate(container);

		const rootA = container.querySelector('#stream-a')!;
		const rootB = container.querySelector('#stream-b')!;
		expect(rootA.querySelector('.ok')!.textContent).toBe('first');
		expect(rootB.querySelector('.ok')!.textContent).toBe('second');
		expect((window as any).$OCTS[firstId]).toContain('first');
		expect((window as any).$OCTS[secondId]).toContain('second');

		const pending = new Promise<string>(() => {});
		const firstNode = rootA.querySelector('.ok');
		const secondNode = rootB.querySelector('.ok');
		const hydratedA = hydrateRoot(rootA, Boundary as any, { promise: pending });
		const hydratedB = hydrateRoot(rootB, Boundary as any, { promise: pending });
		flushSync(() => {});
		expect(rootA.querySelector('.ok')).toBe(firstNode);
		expect(rootB.querySelector('.ok')).toBe(secondNode);
		expect(rootA.querySelector('.ok')!.textContent).toBe('first');
		expect(rootB.querySelector('.ok')!.textContent).toBe('second');
		hydratedA.unmount();
		hydratedB.unmount();
	});

	it('isolates a nested buffered render from the outer stream registry', async () => {
		const data = deferred<string>();
		const nested: string[] = [];
		const prerenders: Array<Promise<{ html: string; css: string }>> = [];
		const Outer = () => {
			nested.push(ServerRT.renderToString(server.Boundary, { promise: data.promise }).html);
			nested.push(ServerRT.renderToStaticMarkup(server.Boundary, { promise: data.promise }).html);
			if (prerenders.length === 0) {
				prerenders.push(prerender(server.Boundary, { promise: data.promise }));
			}
			return ServerRT.createElement('main', null, 'outer-only');
		};
		const c = collector();
		const onError = vi.fn();
		ServerRT.renderToPipeableStream(Outer as any, undefined, { onError }).pipe(c.dest);
		await vi.waitFor(() => expect(prerenders).toHaveLength(1));
		data.resolve('nested-ready');
		const [, nestedResult] = await Promise.all([c.ended, prerenders[0]]);

		expect(nested).toHaveLength(2);
		for (const html of nested) {
			expect(html).toContain('loading');
			expect(html).not.toContain('data-oct-b');
		}
		expect(nestedResult.html).toContain('nested-ready');
		const container = document.createElement('div');
		container.innerHTML = c.chunks.join('');
		expect(container.querySelector('main')?.textContent).toBe('outer-only');
		expect(container.textContent).toBe('outer-only');
		expect(onError).not.toHaveBeenCalled();
	});

	it('streams a resolved boundary while its sibling is still pending', async () => {
		const a = deferred<string>();
		const b = deferred<string>();
		const { chunks, dest, ended } = collector();
		const render = ServerRT.renderToPipeableStream(server.Siblings, { a: a.promise, b: b.promise });
		render.pipe(dest);
		try {
			expect(chunks).toHaveLength(1);
			const [aId, bId] = protocolIds(chunks[0]);
			a.resolve('alpha');
			await vi.waitFor(() => expect(chunks).toHaveLength(2));
			expect(chunks[1]).toContain('data-oct-s="' + aId + '"');
			expect(chunks[1]).toContain('alpha');
			expect(chunks[1]).not.toContain('beta');

			b.resolve('beta');
			await ended;
			expect(chunks).toHaveLength(3);
			expect(chunks[2]).toContain('data-oct-s="' + bId + '"');
			expect(chunks[2]).toContain('beta');
		} finally {
			render.abort(new Error('test completed'));
		}
	});

	it.each(['pipeable', 'readable'] as const)(
		'keeps pending sibling values and errors live across %s stream reveals',
		async (kind) => {
			const early = deferred<string>();
			const middle = deferred<string>();
			const shared = deferred<string>();
			const rejected = deferred<string>();
			const values = [
				early.promise,
				shared.promise,
				middle.promise,
				shared.promise,
				rejected.promise,
			];
			const App = () =>
				ServerRT.createElement(
					'main',
					null,
					...values.map((promise, key) =>
						ServerRT.createElement(server.Boundary, { promise, key }),
					),
				);
			const chunks: string[] = [];
			const errors: unknown[] = [];
			let ended: Promise<unknown>;
			let stop: () => void;
			if (kind === 'pipeable') {
				const output = collector();
				const render = ServerRT.renderToPipeableStream(App, undefined, {
					onError: (error) => errors.push(error),
					timeoutMs: 1000,
				});
				render.pipe({
					write(chunk) {
						chunks.push(chunk);
					},
					end: output.dest.end,
				});
				ended = output.ended;
				stop = () => render.abort(new Error('test completed'));
			} else {
				const aborter = new AbortController();
				const stream = await ServerRT.renderToReadableStream(App, undefined, {
					onError: (error) => errors.push(error),
					timeoutMs: 1000,
					signal: aborter.signal,
				});
				ended = (async () => {
					const reader = stream.getReader();
					const decoder = new TextDecoder();
					for (;;) {
						const result = await reader.read();
						if (result.done) break;
						chunks.push(decoder.decode(result.value));
					}
					await stream.allReady;
				})();
				stop = () => aborter.abort(new Error('test completed'));
			}
			void ended.catch(() => {});
			try {
				early.resolve('first-ready');
				await vi.waitFor(() => expect(chunks.join('')).toContain('first-ready'));
				expect(chunks.join('')).not.toContain('last-ready');
				middle.resolve('middle-ready');
				await vi.waitFor(() => expect(chunks.join('')).toContain('middle-ready'));
				expect(chunks.join('')).not.toContain('last-ready');
				// Two occurrences share one source, while an independent sibling
				// rejects in the same event-loop turn. All three must record before
				// their eventual content/error instructions are sent to the consumer.
				shared.resolve('last-ready');
				const rejection = new Error('last-rejected');
				rejected.reject(rejection);
				await ended;
				container.innerHTML = chunks.join('');
				activate(container);
				expect(Array.from(container.querySelectorAll('.ok'), (node) => node.textContent)).toEqual([
					'first-ready',
					'last-ready',
					'middle-ready',
					'last-ready',
				]);
				expect(container.querySelector('.err')?.textContent).toBe('last-rejected');
				expect(container.querySelector('.loading')).toBeNull();
				expect(errors).toEqual([]);
			} finally {
				stop();
				await ended.catch(() => {});
			}
		},
	);

	it('keeps separate occurrence replay when shared pending data is replaced through props', async () => {
		const first = deferred<string>();
		const shared = deferred<string>();
		let selected = [shared.promise, shared.promise];
		const Leaf = ({ index }: { index: number }) =>
			ServerRT.createElement(
				'span',
				{ className: 'shared-occurrence' },
				ServerRT.use(selected[index], 'shared-value'),
			);
		const App = () =>
			ServerRT.createElement(
				'main',
				null,
				ServerRT.createElement(server.Boundary, { promise: first.promise }),
				...[0, 1].map((index) =>
					ServerRT.createElement(
						ServerRT.Suspense,
						{ key: index, fallback: 'waiting for shared data' },
						ServerRT.createElement(Leaf, { index }),
					),
				),
			);
		const output = collector();
		const onError = vi.fn();
		const render = ServerRT.renderToPipeableStream(App, undefined, { timeoutMs: 1000, onError });
		render.pipe(output.dest);
		try {
			first.resolve('first-reveal');
			await vi.waitFor(() => expect(output.chunks.join('')).toContain('first-reveal'));
			// Every original use occurrence owns its settled result, even when a
			// parent supplies fresh still-pending sources on the resolving pass.
			selected = [new Promise(() => {}), new Promise(() => {})];
			shared.resolve('original-shared-value');
			await output.ended;
			container.innerHTML = output.chunks.join('');
			activate(container);
			expect(
				Array.from(container.querySelectorAll('.shared-occurrence'), (node) => node.textContent),
			).toEqual(['original-shared-value', 'original-shared-value']);
			expect(container.textContent).not.toContain('waiting for shared data');
			expect(onError).not.toHaveBeenCalled();
		} finally {
			render.abort(new Error('test completed'));
		}
	});

	it('observes a replacement pending source at the same occurrence during later reveals', async () => {
		const first = deferred<string>();
		const second = deferred<string>();
		const old = deferred<string>();
		const replacement = deferred<string>();
		let selected = old.promise;
		const App = () =>
			ServerRT.createElement(
				'main',
				null,
				ServerRT.createElement(server.Boundary, { key: 'first', promise: first.promise }),
				ServerRT.createElement(server.Boundary, { key: 'second', promise: second.promise }),
				ServerRT.createElement(server.Boundary, { key: 'changing', promise: selected }),
			);
		const output = collector();
		const onError = vi.fn();
		const render = ServerRT.renderToPipeableStream(App, undefined, { timeoutMs: 1000, onError });
		render.pipe(output.dest);
		try {
			selected = replacement.promise;
			first.resolve('first-reveal');
			await vi.waitFor(() => expect(output.chunks.join('')).toContain('first-reveal'));
			second.resolve('second-reveal');
			await vi.waitFor(() => expect(output.chunks.join('')).toContain('second-reveal'));
			replacement.resolve('replacement-ready');
			await output.ended;
			container.innerHTML = output.chunks.join('');
			activate(container);
			expect(Array.from(container.querySelectorAll('.ok'), (node) => node.textContent)).toEqual([
				'first-reveal',
				'second-reveal',
				'replacement-ready',
			]);
			const html = output.chunks.join('');
			old.reject(new Error('obsolete source failed'));
			await nextHostTurn();
			expect(output.chunks.join('')).toBe(html);
			expect(onError).not.toHaveBeenCalled();
		} finally {
			render.abort(new Error('test completed'));
		}
	});

	it.each(['abort', 'timeout'] as const)(
		'isolates another request sharing pending data after a stream %s',
		async (termination) => {
			const shared = deferred<string>();
			const early = deferred<string>();
			const stopped = collector();
			const remaining = collector();
			const firstErrors = vi.fn();
			const secondErrors = vi.fn();
			const first = ServerRT.renderToPipeableStream(
				server.Siblings,
				{ a: early.promise, b: shared.promise },
				{ timeoutMs: termination === 'timeout' ? 100 : 1000, onError: firstErrors },
			);
			first.pipe(stopped.dest);
			const second = ServerRT.renderToPipeableStream(
				server.Boundary,
				{ promise: shared.promise },
				{ timeoutMs: 1000, onError: secondErrors },
			);
			second.pipe(remaining.dest);
			try {
				early.resolve('first-only');
				await vi.waitFor(() => expect(stopped.chunks.join('')).toContain('first-only'));
				if (termination === 'abort') first.abort(new Error('request ended'));
				await stopped.ended;
				const stoppedHtml = stopped.chunks.join('');
				shared.resolve('other-request-ready');
				await remaining.ended;
				await nextHostTurn();
				expect(stopped.chunks.join('')).toBe(stoppedHtml);
				expect(stoppedHtml).not.toContain('other-request-ready');
				container.innerHTML = remaining.chunks.join('');
				activate(container);
				expect(container.querySelector('.ok')?.textContent).toBe('other-request-ready');
				expect(firstErrors).toHaveBeenCalled();
				expect(secondErrors).not.toHaveBeenCalled();
			} finally {
				first.abort(new Error('test completed'));
				second.abort(new Error('test completed'));
			}
		},
	);

	it('coalesces resolutions landing in the same wave into one chunk/pass', async () => {
		let ra!: (v: string) => void;
		let rb!: (v: string) => void;
		const a = new Promise<string>((r) => (ra = r));
		const b = new Promise<string>((r) => (rb = r));
		// Both settle in the SAME event-loop turn → they must share one re-pass
		// and flush as one chunk, not cost a wave (and a full pass) each.
		setTimeout(() => {
			ra('alpha');
			rb('beta');
		}, 10);
		const c = collector();
		const { pipe } = ServerRT.renderToPipeableStream(server.Siblings, { a, b });
		pipe(c.dest);
		const [aId, bId] = protocolIds(c.chunks[0]);
		await c.ended;
		expect(c.chunks).toHaveLength(2); // shell + ONE coalesced segment chunk
		expect(c.chunks[1]).toContain('data-oct-s="' + aId + '"');
		expect(c.chunks[1]).toContain('data-oct-s="' + bId + '"');
		expect(c.chunks[1]).toContain('alpha');
		expect(c.chunks[1]).toContain('beta');
	});

	it('streams a nested boundary parent-first', async () => {
		const outer = deferred<string>();
		const inner = deferred<string>();
		const c = collector();
		const { pipe } = ServerRT.renderToPipeableStream(server.Nested, {
			outer: outer.promise,
			inner: inner.promise,
		});
		pipe(c.dest);
		const [outerId] = protocolIds(c.chunks[0]);
		expect(c.chunks[0]).toContain('outer…');

		outer.resolve('one');
		inner.resolve('two');
		await c.ended;
		const tail = c.chunks.slice(1).join('');
		const [emittedOuterId, innerId] = protocolIds(tail, 'data-oct-s');
		// The outer segment introduces the inner boundary, so its carrier must be
		// emitted first even though both promises resolved in the same wave.
		expect(emittedOuterId).toBe(outerId);
		expect(innerId).toBeTruthy();
		container.innerHTML = c.chunks.join('');
		activate(container);
		expect(container.querySelector('.both')?.textContent).toContain('one:two');
	});

	it('defers an inner segment until its outer segment introduces the template', async () => {
		const NestedInnerFirst = (props: any, scope: any) =>
			ServerRTInternal.ssrHtml(
				ServerRTInternal.ssrTry(
					scope,
					'outer-inner-first',
					() => {
						const inner = ServerRTInternal.ssrTry(
							scope,
							'inner-first',
							() =>
								ServerRTInternal.ssrBlock(
									'<span class="inner-value">' +
										ServerRT.use(props.inner, 'inner-value') +
										'</span>',
								),
							() => ServerRTInternal.ssrBlock('<span class="inner-pending">inner…</span>'),
						);
						const outer = ServerRT.use(props.outer, 'outer-value');
						return (
							inner + ServerRTInternal.ssrBlock('<span class="outer-value">' + outer + '</span>')
						);
					},
					() => ServerRTInternal.ssrBlock('<span class="outer-pending">outer…</span>'),
				),
			);
		const outer = deferred<string>();
		const inner = deferred<string>();
		const c = collector();
		const { pipe } = ServerRT.renderToPipeableStream(NestedInnerFirst as any, {
			outer: outer.promise,
			inner: inner.promise,
		});
		pipe(c.dest);
		const [outerId] = protocolIds(c.chunks[0]);

		inner.resolve('inside');
		await new Promise((resolve) => setTimeout(resolve, 20));
		// The inner content is ready, but its template exists only inside the outer
		// segment. Emitting it now would make `$OCTRC` a permanent no-op.
		expect(c.chunks).toHaveLength(1);

		outer.resolve('outside');
		await c.ended;
		const tail = c.chunks.slice(1).join('');
		const [emittedOuterId, innerId] = protocolIds(tail, 'data-oct-s');
		expect(emittedOuterId).toBe(outerId);
		expect(innerId).toBeTruthy();

		container.innerHTML = c.chunks.join('');
		activate(container);
		expect(container.querySelector('.inner-value')?.textContent).toBe('inside');
		expect(container.querySelector('.outer-value')?.textContent).toBe('outside');
	});

	it('reveals the error arm when the promise rejects', async () => {
		const d = deferred<string>();
		const c = collector();
		const onError = vi.fn();
		const { pipe } = ServerRT.renderToPipeableStream(
			server.Boundary,
			{ promise: d.promise },
			{ onError },
		);
		pipe(c.dest);
		container.innerHTML = c.chunks.join('');
		expect(container.querySelector('.loading')?.textContent).toBe('loading');
		const error = new Error('nope');
		d.reject(error);
		await c.ended;
		container.innerHTML = c.chunks.join('');
		activate(container);
		expect(container.querySelector('.loading')).toBeNull();
		expect(container.querySelector('.err')?.textContent).toBe('nope');
		expect(onError).not.toHaveBeenCalled();
	});

	it('abort landing during a wave coalesce cancels the pass and completes once', async () => {
		const d = deferred<string>();
		const c = collector();
		const onError = vi.fn();
		const events: string[] = [];
		const { pipe, abort } = ServerRT.renderToPipeableStream(
			server.Boundary,
			{ promise: d.promise },
			{ onError, onAllReady: () => events.push('all') },
		);
		pipe(c.dest);
		const [id] = protocolIds(c.chunks[0]);
		// Land the abort INSIDE the wave's coalesce window: resolve now (the
		// resolution wins the guarded race), then abort on the same macrotask
		// channel the coalesce yield uses. Our callback is queued BEFORE the
		// wave schedules its own yield (that happens a few microtasks from
		// now), so it runs first — after the race settled, before the wave
		// returns. The wave must still surface the abort instead of spending a
		// pass, flushing the segment, and firing allReady on a dead request.
		d.resolve('too late');
		const afterRaceSettles =
			typeof setImmediate === 'function' ? setImmediate : (fn: () => void) => setTimeout(fn, 0);
		afterRaceSettles(() => abort(new Error('gone')));
		await c.ended;
		const tail = c.chunks.slice(1).join('');
		expect(tail).not.toContain('data-oct-s=');
		expect(tail).not.toContain('too late');
		expect(tail).toContain(errorCall(id));
		// Per ReactDOMFizzServerNode-test.js:328, a post-shell abort is terminal
		// readiness even though its pending boundary degrades to client rendering.
		expect(events).toEqual(['all']);
		expect(onError).toHaveBeenCalled();
	});

	it('abort marks pending boundaries errored and ends the stream', async () => {
		const d = deferred<string>();
		const c = collector();
		const onError = vi.fn();
		const { pipe, abort } = ServerRT.renderToPipeableStream(
			server.Boundary,
			{ promise: d.promise },
			{ onError },
		);
		pipe(c.dest);
		const [id] = protocolIds(c.chunks[0]);
		abort(new Error('gone'));
		await c.ended;
		expect(c.chunks.join('')).toContain(errorCall(id));
		expect(onError).toHaveBeenCalled();
	});

	it('waits for Node drain before writing the next chunk or ending', async () => {
		const d = deferred<string>();
		const emitter = new EventEmitter();
		const chunks: string[] = [];
		let end!: () => void;
		const ended = new Promise<void>((resolve) => (end = resolve));
		let allReady = false;
		const destination = {
			write(chunk: string) {
				chunks.push(chunk);
				return chunks.length !== 1; // pressure the shell write
			},
			end,
			once: emitter.once.bind(emitter),
			off: emitter.off.bind(emitter),
		};
		ServerRT.renderToPipeableStream(
			server.Boundary,
			{ promise: d.promise },
			{ onAllReady: () => (allReady = true) },
		).pipe(destination);
		expect(chunks).toHaveLength(1);

		d.resolve('after-drain');
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(chunks).toHaveLength(1);
		expect(allReady).toBe(false);

		emitter.emit('drain');
		await ended;
		expect(chunks).toHaveLength(2);
		expect(chunks[1]).toContain('after-drain');
		expect(allReady).toBe(true);
	});

	it('reports late destination write and end failures after rendering completed', async () => {
		const Sync = () => '<p>ready</p>';
		const writeError = new Error('write failed');
		const onWriteError = vi.fn();
		ServerRT.renderToPipeableStream(Sync as any, undefined, { onError: onWriteError }).pipe({
			write() {
				throw writeError;
			},
			end: vi.fn(),
		});
		expect(onWriteError).toHaveBeenCalledTimes(1);
		expect(onWriteError).toHaveBeenCalledWith(writeError);

		const endError = new Error('end failed');
		const onEndError = vi.fn();
		ServerRT.renderToPipeableStream(Sync as any, undefined, { onError: onEndError }).pipe({
			write: () => true,
			end() {
				throw endError;
			},
		});
		expect(onEndError).toHaveBeenCalledTimes(1);
		expect(onEndError).toHaveBeenCalledWith(endError);
		await Promise.resolve();
	});

	it('abort breaks a Node drain wait and still queues degraded recovery', async () => {
		const d = deferred<string>();
		const emitter = new EventEmitter();
		const chunks: string[] = [];
		let end!: () => void;
		const ended = new Promise<void>((resolve) => (end = resolve));
		const onError = vi.fn();
		const render = ServerRT.renderToPipeableStream(
			server.Boundary,
			{ promise: d.promise },
			{ onError },
		);
		render.pipe({
			write(chunk: string) {
				chunks.push(chunk);
				return false;
			},
			end,
			once: emitter.once.bind(emitter),
			off: emitter.off.bind(emitter),
		});
		const [id] = protocolIds(chunks[0]);
		d.resolve('must-not-flush');
		await new Promise((resolve) => setTimeout(resolve, 20));
		render.abort(new Error('stop-under-pressure'));
		await ended;
		expect(chunks.join('')).not.toContain('must-not-flush');
		expect(chunks.join('')).toContain(errorCall(id));
		expect(onError).toHaveBeenCalled();
	});

	it('cancels rendering when a Node destination closes under pressure', async () => {
		const d = deferred<string>();
		const emitter = new EventEmitter();
		const chunks: string[] = [];
		const onError = vi.fn();
		const onAllReady = vi.fn();
		const end = vi.fn();
		ServerRT.renderToPipeableStream(
			server.Boundary,
			{ promise: d.promise },
			{ onError, onAllReady },
		).pipe({
			write(chunk: string) {
				chunks.push(chunk);
				return false;
			},
			end,
			once: emitter.once.bind(emitter),
			off: emitter.off.bind(emitter),
		});

		emitter.emit('close');
		await vi.waitFor(() => expect(onError).toHaveBeenCalled());
		d.resolve('must-not-render');
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(chunks).toHaveLength(1);
		expect(chunks.join('')).not.toContain('must-not-render');
		// Per ReactDOMFizzServerNode-test.js:641, an unexpectedly closed
		// destination cancels remaining work and completes renderer readiness.
		expect(onAllReady).toHaveBeenCalledOnce();
		expect(end).not.toHaveBeenCalled();
	});

	it('cancels rendering when a Node destination errors under pressure', async () => {
		const d = deferred<string>();
		const emitter = new EventEmitter();
		const chunks: string[] = [];
		const onError = vi.fn();
		ServerRT.renderToPipeableStream(server.Boundary, { promise: d.promise }, { onError }).pipe({
			write(chunk: string) {
				chunks.push(chunk);
				return false;
			},
			end: vi.fn(),
			once: emitter.once.bind(emitter),
			off: emitter.off.bind(emitter),
		});
		const reason = new Error('socket failed');
		emitter.emit('error', reason);
		await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(reason));
		d.resolve('must-not-render');
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(chunks).toHaveLength(1);
		expect(chunks.join('')).not.toContain('must-not-render');
	});

	it('puts the CSP nonce on shell, segment, seed, style, and degraded scripts', async () => {
		const nonce = 'stream-"nonce';
		const d = deferred<string>();
		const c = collector();
		ServerRT.renderToPipeableStream(server.StyledBoundary, { promise: d.promise }, { nonce }).pipe(
			c.dest,
		);
		d.resolve('nonce-ok');
		await c.ended;
		const tags = c.chunks.join('').match(/<(?:script|style)\b[^>]*>/g) ?? [];
		expect(tags.length).toBeGreaterThanOrEqual(4);
		for (const tag of tags) expect(tag).toContain('nonce="stream-&quot;nonce"');

		const pending = deferred<string>();
		const aborted = collector();
		const render = ServerRT.renderToPipeableStream(
			server.Boundary,
			{ promise: pending.promise },
			{ nonce },
		);
		render.pipe(aborted.dest);
		const [id] = protocolIds(aborted.chunks[0]);
		render.abort(new Error('stop'));
		await aborted.ended;
		const errorScript = aborted.chunks
			.join('')
			.match(new RegExp('<script[^>]*>' + errorCall(id).replace(/[()$]/g, '\\$&')))?.[0];
		expect(errorScript).toContain('nonce="stream-&quot;nonce"');
	});
});

describe('renderToReadableStream', () => {
	async function settlesWithin<T>(value: Promise<T>): Promise<T> {
		let timer: ReturnType<typeof setTimeout>;
		try {
			return await Promise.race([
				value,
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => reject(new Error('render did not settle')), 1000);
				}),
			]);
		} finally {
			clearTimeout(timer!);
		}
	}

	it('rejects when onShellReady throws before the stream promise settles', async () => {
		const callbackError = new Error('shell callback failed');
		const onError = vi.fn();
		await expect(
			settlesWithin(
				ServerRT.renderToReadableStream(() => 'shell', undefined, {
					onShellReady() {
						throw callbackError;
					},
					onError,
				}),
			),
		).rejects.toBe(callbackError);
		expect(onError).toHaveBeenCalledWith(callbackError);
	});

	it('rejects when onError throws before the stream promise settles', async () => {
		const callbackError = new Error('error callback failed');
		const Broken = () => {
			throw new Error('render failed');
		};
		await expect(
			settlesWithin(
				ServerRT.renderToReadableStream(Broken, undefined, {
					onError() {
						throw callbackError;
					},
				}),
			),
		).rejects.toBe(callbackError);
	});

	it('rejects when onShellError throws before the stream promise settles', async () => {
		const callbackError = new Error('shell-error callback failed');
		await expect(
			settlesWithin(
				ServerRT.renderToReadableStream(
					() => {
						throw new Error('render failed');
					},
					undefined,
					{
						onShellError() {
							throw callbackError;
						},
					},
				),
			),
		).rejects.toBe(callbackError);
	});

	it('rejects allReady and closes output when onAllReady throws', async () => {
		const callbackError = new Error('completion callback failed');
		const onError = vi.fn();
		const stream = await ServerRT.renderToReadableStream(() => 'shell', undefined, {
			onAllReady() {
				throw callbackError;
			},
			onError,
		});
		const output = new Response(stream).text();
		await expect(settlesWithin(stream.allReady)).rejects.toBe(callbackError);
		expect(await output).toBe('<!--3-->shell');
		expect(onError).toHaveBeenCalledWith(callbackError);
	});

	it('rejects allReady after a recoverable boundary error if onError throws', async () => {
		const value = deferred<string>();
		const callbackError = new Error('recoverable-error callback failed');
		const stream = await ServerRT.renderToReadableStream(
			permanentStaticServer.PermanentStaticRejectedStream,
			{ promise: value.promise },
			{
				onError() {
					throw callbackError;
				},
			},
		);
		const output = new Response(stream).text();
		value.reject(new Error('boundary failed'));
		await expect(settlesWithin(stream.allReady)).rejects.toBe(callbackError);
		const html = await output;
		expect(html).toContain('permanent-static-rejected-fallback');
		const [id] = protocolIds(html);
		expect(html).toContain(staticErrorCall(id));
	});

	it('rejects allReady and finalizes injection when onError throws after abort', async () => {
		const value = deferred<string>();
		let unsubscribed = false;
		let renderCompleteCalls = 0;
		const injection: ServerRT.StreamInjectionSource = {
			take: () => '',
			subscribe: () => () => {
				unsubscribed = true;
			},
			done: new Promise<void>(() => {}),
			renderComplete() {
				renderCompleteCalls++;
			},
		};
		const callbackError = new Error('error callback failed');
		const stream = await ServerRT.renderToReadableStream(
			server.Boundary,
			{ promise: value.promise },
			{
				injection,
				onError() {
					throw callbackError;
				},
			},
		);
		await stream.cancel(new Error('consumer left'));
		await expect(settlesWithin(stream.allReady)).rejects.toBe(callbackError);
		expect(renderCompleteCalls).toBe(1);
		expect(unsubscribed).toBe(true);
	});

	it('resolves at shell-ready; allReady settles after the last segment', async () => {
		const d = deferred<string>();
		const stream = await ServerRT.renderToReadableStream(server.Boundary, {
			promise: d.promise,
		});
		let settled = false;
		stream.allReady.then(() => (settled = true));
		await Promise.resolve();
		expect(settled).toBe(false); // shell ready, boundary still pending

		const responseText = new Response(stream).text();
		d.resolve('web!');
		await stream.allReady;
		const text = await responseText;
		expect(text).toContain('web!');
		const [id] = protocolIds(text);
		expect(text).toContain(swapCall(id));
	});

	it('holds boundary output until the consumer pulls', async () => {
		const d = deferred<string>();
		const stream = await ServerRT.renderToReadableStream(server.Boundary, {
			promise: d.promise,
		});
		let settled = false;
		stream.allReady.then(() => (settled = true));
		d.resolve('pulled');
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(settled).toBe(false);

		const reader = stream.getReader();
		const shell = await reader.read();
		expect(new TextDecoder().decode(shell.value)).toContain('loading');
		await stream.allReady;
		const segment = await reader.read();
		expect(new TextDecoder().decode(segment.value)).toContain('pulled');
		expect((await reader.read()).done).toBe(true);
	});

	it('consumer cancellation aborts pending rendering and rejects allReady', async () => {
		const d = deferred<string>();
		const onError = vi.fn();
		const onAllReady = vi.fn();
		const stream = await ServerRT.renderToReadableStream(
			server.Boundary,
			{ promise: d.promise },
			{ onError, onAllReady },
		);
		const reason = new Error('reader left');
		await stream.cancel(reason);
		await expect(stream.allReady).rejects.toBe(reason);
		expect(onError).toHaveBeenCalledWith(reason);
		expect(onAllReady).not.toHaveBeenCalled();
		d.resolve('must-not-render');
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(onAllReady).not.toHaveBeenCalled();
	});

	it('external abort rejects allReady even when output is pull-blocked', async () => {
		const d = deferred<string>();
		const aborter = new AbortController();
		const stream = await ServerRT.renderToReadableStream(
			server.Boundary,
			{ promise: d.promise },
			{ signal: aborter.signal },
		);
		d.resolve('must-not-flush');
		await new Promise((resolve) => setTimeout(resolve, 20));
		const reason = new Error('request-left');
		aborter.abort(reason);
		await expect(stream.allReady).rejects.toBe(reason);

		const text = await new Response(stream).text();
		const [id] = protocolIds(text);
		expect(text).not.toContain('must-not-flush');
		expect(text).toContain(errorCall(id));
	});
});

// A host that streams the render inside a template it owns writes its `<head>`
// before it reads the first render chunk, so `headChannel: 'separate'` must hand
// the shell's hoisted metadata over BEFORE the shell is written. Without that
// ordering the metadata could only ever follow the host's `<head>`.
describe('streaming, hoisted head channel', () => {
	const HEAD_SHELL = `
		export function Page(props: { slug: string }) @{
			<>
				<title>{'Post: ' + props.slug}</title>
				<meta name="description" content="shell description" />
				<main>shell body</main>
			</>
		}
	`;

	const headServer = loadCompiledFixtureSource<{ Page: (props: { slug: string }) => unknown }>(
		HEAD_SHELL,
		{ id: '/packages/octane/tests/_fixtures/stream-head.tsrx', mode: 'server' },
	);

	it('rides the shell by default', async () => {
		const stream = await ServerRT.renderToReadableStream(headServer.Page, { slug: 'a' });
		const text = await new Response(stream).text();
		expect(text).toContain('<title>Post: a</title>');
		expect(text).toContain('name="description"');
	});

	it('hands the shell head over before the shell is written, and withholds it', async () => {
		const order: string[] = [];
		let head = '';
		const stream = await ServerRT.renderToReadableStream(
			headServer.Page,
			{ slug: 'a' },
			{
				headChannel: 'separate',
				onHeadReady(value) {
					order.push('head');
					head = value;
				},
				onShellReady() {
					order.push('shell');
				},
			},
		);
		// The handover precedes shell-ready, which is what resolves this promise -
		// so the metadata is already in hand for a prefix written ahead of the body.
		expect(order).toEqual(['head', 'shell']);
		expect(head).toContain('<title>Post: a</title>');
		expect(head).toContain('name="description"');

		const text = await new Response(stream).text();
		expect(text).not.toContain('<title');
		expect(text).not.toContain('name="description"');
		expect(text).toContain('<main>shell body</main>');
	});

	it('does not call onHeadReady under the default fold', async () => {
		const onHeadReady = vi.fn();
		const stream = await ServerRT.renderToReadableStream(
			headServer.Page,
			{ slug: 'a' },
			{ onHeadReady },
		);
		await new Response(stream).text();
		expect(onHeadReady).not.toHaveBeenCalled();
	});
});

describe('streamed page → swap runtime → hydration (end to end)', () => {
	it('hydrates completed boundary useId values in its opaque stream namespace', async () => {
		const d = deferred<string>();
		const c = collector();
		const { pipe } = ServerRT.renderToPipeableStream(
			server.IdBoundary,
			{ promise: d.promise },
			{ identifierPrefix: 'page-' },
		);
		pipe(c.dest);
		const [id] = protocolIds(c.chunks[0]);
		d.resolve('ready');
		await c.ended;

		container.innerHTML = c.chunks.join('');
		activate(container);
		const rootId = ':page-in-0:';
		const boundaryId = ':page-b' + id + '-in-0:';
		expect(container.querySelector('#id-box')!.getAttribute('data-root-id')).toBe(rootId);
		expect(container.querySelector('.id-ok')!.getAttribute('data-boundary-id')).toBe(boundaryId);

		const seen: Array<[string, string]> = [];
		const content = container.querySelector('.id-ok');
		const clientPending = new Promise<string>(() => {});
		const root = hydrateRoot(
			container,
			IdBoundary as any,
			{
				promise: clientPending,
				onId: (arm: string, value: string) => seen.push([arm, value]),
			},
			{ identifierPrefix: 'page-' },
		);
		flushSync(() => {});
		expect(container.querySelector('.id-ok')).toBe(content);
		expect(seen).toContainEqual(['root', rootId]);
		expect(seen).toContainEqual(['content', boundaryId]);
		root.unmount();
	});

	it('hydrates a pending shell with the template boundary useId namespace', async () => {
		const d = deferred<string>();
		const c = collector();
		const render = ServerRT.renderToPipeableStream(
			server.IdBoundary,
			{ promise: d.promise },
			{ identifierPrefix: 'page-' },
		);
		render.pipe(c.dest);
		const [id] = protocolIds(c.chunks[0]);
		container.innerHTML = c.chunks[0];
		activate(container);

		const rootId = ':page-in-0:';
		const boundaryId = ':page-b' + id + '-in-0:';
		expect(container.querySelector('#id-box')!.getAttribute('data-root-id')).toBe(rootId);
		expect(container.querySelector('.id-loading')!.getAttribute('data-boundary-id')).toBe(
			boundaryId,
		);

		const seen: Array<[string, string]> = [];
		const clientPending = deferred<string>();
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const root = hydrateRoot(
			container,
			IdBoundary as any,
			{
				promise: clientPending.promise,
				onId: (arm: string, value: string) => seen.push([arm, value]),
			},
			{ identifierPrefix: 'page-' },
		);
		try {
			flushSync(() => {});
			// As React leaves a pending dehydrated boundary, the server's fallback
			// stays until the content streams in, and the client renders no arm.
			expect(seen).toEqual([['root', rootId]]);
			expect(container.querySelectorAll('.id-loading')).toHaveLength(1);
			expect(container.querySelector('template[data-oct-b]')).not.toBeNull();

			// An update that reaches it renders it on the client, in the namespace
			// the server reserved for the boundary.
			const replacement = deferred<string>();
			flushSync(() => {
				root.render(IdBoundary as any, {
					promise: replacement.promise,
					onId: (arm: string, value: string) => seen.push([arm, value]),
				});
			});
			expect(seen).toContainEqual(['pending', boundaryId]);
			expect(container.querySelector('template[data-oct-b]')).toBeNull();
			await act(() => replacement.resolve('client-ready'));
			expect(container.querySelectorAll('.id-ok')).toHaveLength(1);
			expect(container.querySelector('.id-ok')?.textContent).toBe('client-ready');
			expect(container.querySelector('.id-loading')).toBeNull();
			expect(container.querySelector('template[data-oct-b]')).toBeNull();
			expect(seen.some(([arm]) => arm === 'content')).toBe(true);

			// If the server finishes after the client rendered the boundary, its
			// obsolete carrier is discarded rather than leaking hidden DOM.
			d.resolve('server-late');
			await c.ended;
			container.insertAdjacentHTML('beforeend', c.chunks.slice(1).join(''));
			activate(container);
			expect(container.querySelector('[data-oct-s]')).toBeNull();
			expect(container.querySelector('.id-ok')?.textContent).toBe('client-ready');

			clientPending.resolve('obsolete-client-result');
			await Promise.resolve();
			flushSync(() => {});
			expect(container.querySelector('.id-ok')?.textContent).toBe('client-ready');
		} finally {
			errSpy.mockRestore();
			root.unmount();
			render.abort(new Error('test complete'));
			await c.ended;
		}
	});

	it('keeps a root-level pending shell until its content streams in, then hydrates it', async () => {
		const d = deferred<string>();
		const c = collector();
		const render = ServerRT.renderToPipeableStream(server.RootBoundary, { promise: d.promise });
		render.pipe(c.dest);
		container.innerHTML = c.chunks[0];
		activate(container);
		const loading = container.querySelector('.root-loading');
		expect(container.querySelector('template[data-oct-b]')).not.toBeNull();

		// The boundary is the root's whole output. The root must not discard the
		// fallback the boundary keeps as stale server DOM, nor render it again.
		const client = deferred<string>();
		const root = hydrateRoot(container, RootBoundary as any, { promise: client.promise });
		try {
			flushSync(() => {});
			expect(container.querySelector('template[data-oct-b]')).not.toBeNull();
			expect(container.querySelector('.root-loading')).toBe(loading);

			await act(() => client.resolve('client-ready'));
			expect(container.querySelector('.root-loading')).toBe(loading);

			d.resolve('server-ready');
			await c.ended;
			container.insertAdjacentHTML('beforeend', c.chunks.slice(1).join(''));
			activate(container);
			const ok = container.querySelector('.root-ok')!;
			await act(() => {});
			expect(container.querySelector('.root-loading')).toBeNull();
			expect(container.querySelector('.root-ok')).toBe(ok);
			expect(ok.textContent).toBe('server-ready');
		} finally {
			root.unmount();
			render.abort(new Error('test complete'));
			await c.ended;
		}
	});

	it('renders one client catch arm for a streamed factory rejection the client repeats', async () => {
		const rendered = collectPipeableStream(server.FactoryRejectionBoundary, {
			scenario: 'weather-failure',
		});
		const result = await rendered;
		expect(result.errors).toEqual([]);
		container.innerHTML = result.html;
		activate(container);
		expect(container.querySelector('.factory-pending')).toBeNull();
		expect(container.querySelector('.factory-error h2')?.textContent).toBe(
			'The local weather desk did not answer.',
		);

		// The client retries from its own data; its rejection reaches the client catch.
		const onRecoverableError = vi.fn();
		const onCaughtError = vi.fn();
		let root!: ReturnType<typeof hydrateRoot>;
		await act(async () => {
			root = hydrateRoot(
				container,
				FactoryRejectionBoundary as any,
				{ scenario: 'weather-failure' },
				{ onRecoverableError, onCaughtError },
			);
		});
		try {
			await vi.waitFor(async () => {
				await act(async () => {});
				expect(container.querySelectorAll('.factory-error')).toHaveLength(1);
			});
			expect(container.querySelector('.factory-pending')).toBeNull();
			expect(onCaughtError).toHaveBeenCalledTimes(1);
			expect(onRecoverableError).not.toHaveBeenCalled();

			await act(async () => {
				(container.querySelector('.factory-error button') as HTMLButtonElement).click();
			});
			await vi.waitFor(async () => {
				await act(async () => {});
				expect(container.querySelector('.factory-ok')?.textContent).toBe(
					'Clear mornings, cool after dusk.',
				);
			});
			expect(container.querySelector('.factory-error')).toBeNull();
		} finally {
			root.unmount();
		}
	});

	it('retries a streamed server-caught error from client data', async () => {
		const d = deferred<string>();
		const c = collector();
		const { pipe } = ServerRT.renderToPipeableStream(
			server.IdBoundary,
			{ promise: d.promise },
			{ identifierPrefix: 'page-' },
		);
		pipe(c.dest);
		d.reject({ name: 'PlainFailure', message: 'server-no' });
		await c.ended;

		container.innerHTML = c.chunks.join('');
		activate(container);
		const rootBox = container.querySelector('#id-box');
		expect(container.querySelector('.id-loading')).toBeNull();
		expect(container.querySelector('.id-error')?.textContent).toBe('server-no');

		const seen: Array<[string, string]> = [];
		const onRecoverableError = vi.fn();
		const client = deferred<string>();
		let root!: ReturnType<typeof hydrateRoot>;
		await act(async () => {
			root = hydrateRoot(
				container,
				IdBoundary as any,
				{
					promise: client.promise,
					onId: (arm: string, value: string) => seen.push([arm, value]),
				},
				{ identifierPrefix: 'page-', onRecoverableError },
			);
		});
		try {
			expect(container.querySelector('#id-box')).toBe(rootBox);
			expect(seen).toContainEqual(['root', ':page-in-0:']);
			expect(container.querySelectorAll('.id-loading')).toHaveLength(1);
			expect(onRecoverableError).not.toHaveBeenCalled();

			await act(async () => client.resolve('client-ready'));
			await vi.waitFor(async () => {
				await act(async () => {});
				expect(container.querySelector('.id-ok')?.textContent).toBe('client-ready');
			});
			expect(container.querySelector('.id-loading, .id-error')).toBeNull();
			expect(onRecoverableError).not.toHaveBeenCalled();
		} finally {
			root.unmount();
		}
	});

	it('swaps the segment into place, scopes its seeds, and hydrates byte-for-byte', async () => {
		const d = deferred<string>();
		const c = collector();
		const { pipe } = ServerRT.renderToPipeableStream(server.Boundary, { promise: d.promise });
		pipe(c.dest);
		const [id] = protocolIds(c.chunks[0]);
		d.resolve('streamed!');
		await c.ended;

		// Build the browser-equivalent DOM: parse the full stream, run its scripts.
		container.innerHTML = c.chunks.join('');
		activate(container);
		// Post-swap: fallback gone, content live, seed comment + stash in place.
		expect(container.querySelector('.loading')).toBeNull();
		expect(container.querySelector('.ok')!.textContent).toBe('streamed!');
		expect(container.querySelector('[data-oct-s]')).toBeNull();
		expect((window as any).$OCTS[id]).toContain('streamed!');

		// Hydrate with a client-side pending promise: the scoped seed must satisfy
		// the boundary's use() (no re-suspend, no rebuild, no mismatch warning).
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const okSpan = container.querySelector('.ok');
		const clientPending = new Promise<string>(() => {});
		const root = hydrateRoot(container, Boundary as any, { promise: clientPending });
		flushSync(() => {});
		expect(container.querySelector('.ok')).toBe(okSpan); // adopted, not rebuilt
		expect(container.querySelector('.ok')!.textContent).toBe('streamed!');
		expect(errSpy).not.toHaveBeenCalled();
		errSpy.mockRestore();
		root.unmount();
	});

	it('hydrates streams with both shell-leading and late revealed scoped styles', async () => {
		// The shell flushes scoped styles BEFORE the body markup (so painted
		// fallbacks are styled) — the container's first children are <style>
		// tags, and hydrateRoot must skip them when positioning the cursor.
		const d = deferred<string>();
		const c = collector();
		const { pipe } = ServerRT.renderToPipeableStream(server.StyledBoundary, {
			promise: d.promise,
		});
		pipe(c.dest);
		d.resolve('styled!');
		await c.ended;
		expect(c.chunks[0].startsWith('<style data-octane=')).toBe(true);

		container.innerHTML = c.chunks.join('');
		// Real browsers retain executed inline scripts. Leave them in place so
		// hydrateRoot proves it ignores only renderer-owned protocol sidecars.
		activate(container, false);
		expect(container.firstElementChild!.tagName).toBe('STYLE');
		expect(container.querySelector('.ok')!.textContent).toBe('styled!');

		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const okSpan = container.querySelector('.ok');
		const clientPending = new Promise<string>(() => {});
		const root = hydrateRoot(container, StyledBoundary as any, { promise: clientPending });
		flushSync(() => {});
		expect(container.querySelector('.ok')).toBe(okSpan); // adopted, not rebuilt
		expect(errSpy).not.toHaveBeenCalled();
		errSpy.mockRestore();
		root.unmount();

		container.replaceChildren();
		const late = deferred<string>();
		const lateCollector = collector();
		ServerRT.renderToPipeableStream(server.LateStyledBoundary, {
			promise: late.promise,
		}).pipe(lateCollector.dest);
		expect(lateCollector.chunks[0]).not.toContain('rgb(4, 5, 6)');
		late.resolve('late styled!');
		await lateCollector.ended;

		container.innerHTML = lateCollector.chunks.join('');
		activate(container, false);
		const lateContent = container.querySelector('.late-content');
		const lateStyle = Array.from(container.querySelectorAll('style')).find((style) =>
			style.textContent?.includes('rgb(4, 5, 6)'),
		);
		expect(lateContent?.textContent).toBe('late styled!');
		expect(lateStyle).toBeDefined();

		const lateErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const lateClientPending = new Promise<string>(() => {});
		const lateRoot = hydrateRoot(container, LateStyledBoundary as any, {
			promise: lateClientPending,
		});
		flushSync(() => {});
		expect(container.querySelector('.late-content')).toBe(lateContent);
		expect(Array.from(container.querySelectorAll('style'))).toContain(lateStyle);
		expect(lateStyle!.textContent).toContain('rgb(4, 5, 6)');
		expect(lateErrorSpy).not.toHaveBeenCalled();
		lateErrorSpy.mockRestore();
		lateRoot.unmount();
	});

	it('hydrates two streamed sibling boundaries, each from its own seed scope', async () => {
		const a = deferred<string>();
		const b = deferred<string>();
		const c = collector();
		const { pipe } = ServerRT.renderToPipeableStream(server.Siblings, {
			a: a.promise,
			b: b.promise,
		});
		pipe(c.dest);
		// Resolve in REVERSE order so segments stream out-of-order vs tree order.
		b.resolve('beta');
		await new Promise((r) => setTimeout(r, 0));
		a.resolve('alpha');
		await c.ended;

		container.innerHTML = c.chunks.join('');
		activate(container);
		expect(container.querySelector('.a')!.textContent).toBe('alpha');
		expect(container.querySelector('.b')!.textContent).toBe('beta');

		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const pending = new Promise<string>(() => {});
		const root = hydrateRoot(container, Siblings as any, { a: pending, b: pending });
		flushSync(() => {});
		expect(container.querySelector('.a')!.textContent).toBe('alpha');
		expect(container.querySelector('.b')!.textContent).toBe('beta');
		expect(errSpy).not.toHaveBeenCalled();
		errSpy.mockRestore();
		root.unmount();
	});

	it('gives a pending nested stream boundary an empty seed scope', async () => {
		const outer = deferred<string>();
		const inner = deferred<string>();
		const later = deferred<string>();
		const c = collector();
		const render = ServerRT.renderToPipeableStream(server.NestedStreamSeedScopes, {
			outer: outer.promise,
			inner: inner.promise,
			later: later.promise,
		});
		render.pipe(c.dest);
		outer.resolve('outer-ready');
		later.resolve('later-ready');
		await vi.waitFor(() => expect(c.chunks.length).toBeGreaterThan(1));

		container.innerHTML = c.chunks.join('');
		activate(container);
		const outerNode = container.querySelector('.outer-seed');
		const pendingNode = container.querySelector('.inner-seed-pending');
		const laterNode = container.querySelector('.later-seed');
		expect(outerNode!.textContent).toBe('outer-ready');
		expect(pendingNode!.textContent).toBe('inner pending');
		expect(laterNode!.textContent).toBe('later-ready');

		const clientOuter: any = new Promise<string>(() => {});
		const clientInner: any = new Promise<string>(() => {});
		const clientLater: any = new Promise<string>(() => {});
		// This regression observes seed ownership on the thenables.
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const root = hydrateRoot(container, NestedStreamSeedScopes as any, {
			outer: clientOuter,
			inner: clientInner,
			later: clientLater,
		});
		flushSync(() => {});

		expect(clientOuter.status).toBe('fulfilled');
		expect(clientOuter.value).toBe('outer-ready');
		// The inner boundary keeps its fallback until its content streams in, and
		// owns none of the outer segment's seeds: the `later-ready` seed reaches
		// the sibling after it.
		expect(clientInner.status).not.toBe('fulfilled');
		expect(clientInner.value).toBeUndefined();
		expect(container.querySelector('.inner-seed-pending')).toBe(pendingNode);
		expect(clientLater.status).toBe('fulfilled');
		expect(clientLater.value).toBe('later-ready');
		expect(container.querySelector('.later-seed')).toBe(laterNode);
		errorSpy.mockRestore();
		root.unmount();
		render.abort(new Error('test complete'));
		await c.ended;
	});
});

// A catch-only boundary handles errors but leaves suspension to its ancestor.
describe('server error boundaries distinguish errors from suspension', () => {
	// The lowered JSX ErrorBoundary is the same kind of boundary.
	const BOUNDARIES = [
		['@try with @catch', 'CatchOnlyInSuspense', CatchOnlyInSuspense],
		['<ErrorBoundary>', 'ErrorBoundaryInSuspense', ErrorBoundaryInSuspense],
	] as const;

	/** Stream a fixture, then settle its read once the shell is out. */
	async function streamCatchOnly(
		fixture: string,
		settle: (read: ReturnType<typeof deferred<string>>) => void,
	) {
		const read = deferred<string>();
		const c = collector();
		const onError = vi.fn();
		const onAllReady = vi.fn();
		ServerRT.renderToPipeableStream(
			server[fixture],
			{ promise: read.promise },
			{ onError, onAllReady },
		).pipe(c.dest);
		const shell = c.chunks.join('');
		settle(read);
		await c.ended;
		return { shell, html: c.chunks.join(''), onError, onAllReady };
	}

	it.each([
		[
			'renderToString',
			(error: Error, onError: (error: unknown) => void) =>
				ServerRT.renderToString(
					server.CatchOnlyInSuspense,
					{ promise: new Promise<string>(() => {}), error },
					{ onError },
				).html,
		],
		[
			'prerender',
			async (error: Error, onError: (error: unknown) => void) => {
				const value = deferred<string>();
				const result = prerender(
					server.CatchOnlyInSuspense,
					{ promise: value.promise },
					{ onError },
				);
				value.reject(error);
				return (await result).html;
			},
		],
	])('%s renders the inner error fallback', async (_renderer, render) => {
		const error = new Error('catch-only boom');
		const onError = vi.fn();
		container.innerHTML = await render(error, onError);
		expect(container.querySelector('.catch-only-error')?.textContent).toBe('caught');
		expect(container.querySelector('.catch-only-loading')).toBeNull();
		expect(onError).not.toHaveBeenCalled();
	});

	it.each(BOUNDARIES)(
		'renderToString ships the Suspense fallback for a suspension in %s',
		(_kind, fixture) => {
			const onError = vi.fn();
			container.innerHTML = ServerRT.renderToString(
				server[fixture],
				{ promise: new Promise<string>(() => {}) },
				{ onError },
			).html;
			expect(container.querySelector('.catch-only-loading')).not.toBeNull();
			expect(container.querySelector('.catch-only-section')).toBeNull();
			expect(onError).not.toHaveBeenCalled();
		},
	);

	it('streams the error fallback for an error thrown before anything suspends', async () => {
		const error = new Error('catch-only boom');
		const result = await collectPipeableStream(server.CatchOnlyInSuspense, {
			promise: new Promise<string>(() => {}),
			error,
		});
		expect(result.errors).toEqual([]);
		container.innerHTML = result.html;
		activate(container);
		expect(container.querySelector('.catch-only-error')?.textContent).toBe('caught');
		expect(container.querySelector('.catch-only-loading')).toBeNull();
	});

	it.each(BOUNDARIES)(
		'streams the Suspense fallback while %s suspends, then content that hydration adopts',
		async (_kind, fixture, Component) => {
			const { shell, html } = await streamCatchOnly(fixture, (read) => read.resolve('streamed'));
			container.innerHTML = shell;
			expect(container.querySelector('.catch-only-loading')).not.toBeNull();
			expect(container.querySelector('.catch-only-section')).toBeNull();
			// Only the Suspense boundary streams; the catch-only one has no sentinel.
			expect(container.querySelectorAll('template[data-oct-b]')).toHaveLength(1);

			container.innerHTML = html;
			activate(container);
			const section = container.querySelector('.catch-only-section')!;
			const value = container.querySelector('.catch-only-ok')!;
			expect(value.textContent).toBe('streamed');
			expect(container.querySelector('template[data-oct-b]')).toBeNull();

			const onRecoverableError = vi.fn();
			let root!: ReturnType<typeof hydrateRoot>;
			await act(async () => {
				root = hydrateRoot(
					container,
					Component as any,
					{ promise: Promise.resolve('streamed') },
					{ onRecoverableError },
				);
			});
			try {
				await vi.waitFor(async () => {
					await act(async () => {});
					expect(container.querySelector('.catch-only-ok')).toBe(value);
				});
				expect(container.querySelector('.catch-only-section')).toBe(section);
				expect(container.querySelector('.catch-only-loading')).toBeNull();
				expect(onRecoverableError).not.toHaveBeenCalled();
			} finally {
				root.unmount();
			}
		},
	);

	it.each(BOUNDARIES)(
		'reveals the error fallback when the read %s suspended on rejects',
		async (_kind, fixture) => {
			const error = new Error('catch-only boom');
			const { html, onError, onAllReady } = await streamCatchOnly(fixture, (read) =>
				read.reject(error),
			);
			expect(onError).not.toHaveBeenCalled();
			expect(onAllReady).toHaveBeenCalledOnce();
			expect(html).not.toContain('catch-only boom');
			container.innerHTML = html;
			activate(container);
			expect(container.querySelector('.catch-only-error')?.textContent).toBe('caught');
			expect(container.querySelector('.catch-only-loading')).toBeNull();
		},
	);

	it.each(BOUNDARIES)(
		'hydration preserves the surrounding content when %s takes a repeated error',
		async (_kind, fixture, Component) => {
			const { html } = await streamCatchOnly(fixture, (read) =>
				read.reject(new Error('catch-only boom')),
			);
			container.innerHTML = html;
			activate(container);
			const serverFallback = container.querySelector('.catch-only-error');
			expect(serverFallback?.textContent).toBe('caught');
			const section = container.querySelector('.catch-only-section');
			const client = Promise.reject(new Error('client boom'));
			client.catch(() => {});
			const onRecoverableError = vi.fn();
			let root!: ReturnType<typeof hydrateRoot>;
			await act(async () => {
				root = hydrateRoot(
					container,
					Component as any,
					{ promise: client },
					{ onRecoverableError },
				);
			});
			try {
				await vi.waitFor(async () => {
					await act(async () => {});
					expect(container.querySelector('.catch-only-error')?.textContent).toBe('caught');
				});
				expect(container.querySelector('.catch-only-section')).toBe(section);
				expect(container.querySelector('.catch-only-loading')).toBeNull();
				expect(onRecoverableError).not.toHaveBeenCalled();
			} finally {
				root.unmount();
			}
		},
	);

	it('holds the shell while it suspends with no Suspense boundary above it', async () => {
		const value = deferred<string>();
		let shellReady = false;
		const rendered = ServerRT.renderToReadableStream(server.CatchOnlyOutsideSuspense, {
			promise: value.promise,
		}).then((stream) => {
			shellReady = true;
			return stream;
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(shellReady).toBe(false);
		value.resolve('shell-value');
		const text = await new Response(await rendered).text();
		expect(text).toContain('shell-value');
		expect(text).not.toContain('data-oct-b');
	});

	it('renders the error fallback when a shell-blocking read rejects', async () => {
		const value = deferred<string>();
		const onError = vi.fn();
		const onShellError = vi.fn();
		const rendered = ServerRT.renderToReadableStream(
			server.CatchOnlyOutsideSuspense,
			{ promise: value.promise },
			{ onError, onShellError },
		);
		const error = new Error('catch-only boom');
		value.reject(error);
		container.innerHTML = await new Response(await rendered).text();
		expect(container.querySelector('.catch-only-error')?.textContent).toBe('caught');
		expect(onShellError).not.toHaveBeenCalled();
		expect(onError).not.toHaveBeenCalled();
	});

	it('detects document roots wrapped in a root Suspense or catch-guard boundary and folds styles into head', async () => {
		const mod = loadCompiledFixtureSource(
			`
			import { use } from 'octane';
			function StyledBody() @{
				<p class="styled">
					{'hello'}
					<style>
						.styled { color: teal; }
					</style>
				</p>
			}
			function PendingLeaf(props) @{
				const v = use(props.p);
				<span>{v as string}</span>
			}
			export function RootDoc() @{
				@try {
					<html>
						<head><title>doc</title></head>
						<body><StyledBody /></body>
					</html>
				} @pending {
					<p>loading</p>
				}
			}
			export function CatchGuardDoc(props) @{
				@try {
					<html>
						<head><title>doc</title></head>
						<body>
							<StyledBody />
							@try {
								<PendingLeaf p={props.p} />
							} @pending {
								<em>wait</em>
							}
						</body>
					</html>
				} @catch {
					<p>err</p>
				}
			}
		`,
			{
				id: 'streaming-suspense-doc-root.tsrx',
				mode: 'server',
				compileOptions: { hmr: false, dev: false },
			},
		);
		const stream = await ServerRT.renderToReadableStream(mod['RootDoc'], {});
		const html = await new Response(stream).text();
		expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
		const headEnd = html.indexOf('</head>');
		const styleStart = html.indexOf('<style data-octane=');
		expect(styleStart).toBeGreaterThan(-1);
		expect(styleStart).toBeLessThan(headEnd);

		const d = deferred<string>();
		const guardedStream = await ServerRT.renderToReadableStream(mod['CatchGuardDoc'], {
			p: d.promise,
		});
		const guardedHtmlPromise = new Response(guardedStream).text();
		await new Promise((r) => setTimeout(r, 5));
		d.resolve('resolved-body');
		const guardedHtml = await guardedHtmlPromise;
		expect(guardedHtml.startsWith('<!DOCTYPE html>')).toBe(true);
		const gHeadEnd = guardedHtml.indexOf('</head>');
		const gStyleStart = guardedHtml.indexOf('<style data-octane=');
		expect(gStyleStart).toBeGreaterThan(-1);
		expect(gStyleStart).toBeLessThan(gHeadEnd);
		expect(guardedHtml).toContain('resolved-body');

		// A still-pending root Suspense boundary whose fallback renders <html> must NOT
		// be classified as a document root (its temporary fallback is replaced on resolve).
		const pendingDocMod = loadCompiledFixtureSource(
			`
			import { use } from 'octane';
			function SlowBody(props) @{
				const v = use(props.p);
				<div>{v as string}</div>
			}
			export function PendingFallbackDoc(props) @{
				@try {
					<SlowBody p={props.p} />
				} @pending {
					<html><head><title>fallback</title></head><body>loading</body></html>
				}
			}
		`,
			{
				id: 'streaming-pending-fallback-doc.tsrx',
				mode: 'server',
				compileOptions: { hmr: false, dev: false },
			},
		);
		const pendingD = deferred<string>();
		const pendingStream = await ServerRT.renderToReadableStream(
			pendingDocMod['PendingFallbackDoc'],
			{ p: pendingD.promise },
		);
		const pendingHtmlPromise = new Response(pendingStream).text();
		await new Promise((r) => setTimeout(r, 5));
		pendingD.resolve('settled-div');
		const pendingHtml = await pendingHtmlPromise;
		expect(pendingHtml.startsWith('<!DOCTYPE html>')).toBe(false);
		expect(pendingHtml).toContain('settled-div');

		// An authored root @catch arm that renders <html> must still be classified as
		// a document root (emitting <!DOCTYPE html> and folding styles into <head>),
		// for both plain boundary markers ([$!c…) and binding-view catch arms (;y2).
		const caughtDocMod = loadCompiledFixtureSource(
			`
			import { useState } from 'octane';
			function Boom() @{
				throw new Error('boom');
				<div />
			}
			function ErrBody() @{
				<p class="err-doc">
					{'caught-error'}
					<style>
						.err-doc { color: red; }
					</style>
				</p>
			}
			export function CaughtDoc() @{
				const [label] = useState('err');
				@try {
					<Boom />
				} @catch {
					<html><head><title>{label as string}</title></head><body><ErrBody /></body></html>
				}
			}
			export function BindingCaughtDoc() @{
				@try {
					<Boom />
				} @catch {
					<html><head><title>err</title></head><body><ErrBody /></body></html>
				}
			}
		`,
			{
				id: 'streaming-caught-doc.tsrx',
				mode: 'server',
				compileOptions: { hmr: false, dev: false },
			},
		);
		for (const name of ['CaughtDoc', 'BindingCaughtDoc'] as const) {
			const caughtStream = await ServerRT.renderToReadableStream(caughtDocMod[name], {});
			const caughtHtml = await new Response(caughtStream).text();
			expect(caughtHtml.startsWith('<!DOCTYPE html>'), name).toBe(true);
			const cHeadEnd = caughtHtml.indexOf('</head>');
			const cStyleStart = caughtHtml.indexOf('<style data-octane=');
			expect(cStyleStart, name).toBeGreaterThan(-1);
			expect(cStyleStart, name).toBeLessThan(cHeadEnd);
			expect(caughtHtml, name).toContain('caught-error');
		}
	});

	it('resolves multi-wave leaf and nested boundaries cleanly while discarding post-shell body', async () => {
		const mod = loadCompiledFixtureSource(
			`
			import { use } from 'octane';
			function Leaf(props) @{
				const v = use(props.p);
				<span class={props.cls}>{v as string}</span>
			}
			function Outer(props) @{
				const v = use(props.outerP);
				<div class="outer-wrap">
					<span class="outer-val">{v as string}</span>
					@try {
						<Leaf p={props.innerP} cls="inner-val" />
					} @pending {
						<span class="inner-fb">inner-wait</span>
					}
				</div>
			}
			export function App(props) @{
				<main>
					@try {
						<Leaf p={props.leafP} cls="leaf-val" />
					} @pending {
						<span class="leaf-fb">leaf-wait</span>
					}
					@try {
						<Outer outerP={props.outerP} innerP={props.innerP} />
					} @pending {
						<span class="outer-fb">outer-wait</span>
					}
				</main>
			}
		`,
			{
				id: 'streaming-multi-wave-skip.tsrx',
				mode: 'server',
				compileOptions: { hmr: false, dev: false },
			},
		);
		const leaf = deferred<string>();
		const outer = deferred<string>();
		const inner = deferred<string>();
		const stream = await ServerRT.renderToReadableStream(mod['App'], {
			leafP: leaf.promise,
			outerP: outer.promise,
			innerP: inner.promise,
		});
		const htmlPromise = new Response(stream).text();
		await new Promise((r) => setTimeout(r, 5));
		leaf.resolve('wave1-leaf');
		await new Promise((r) => setTimeout(r, 10));
		outer.resolve('wave2-outer');
		await new Promise((r) => setTimeout(r, 10));
		inner.resolve('wave3-inner');
		const html = await htmlPromise;
		expect(html).toContain('wave1-leaf');
		expect(html).toContain('wave2-outer');
		expect(html).toContain('wave3-inner');
	});
});
