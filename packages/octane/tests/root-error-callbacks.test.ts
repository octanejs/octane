// React 19 root option parity: createRoot/hydrateRoot accept onCaughtError and
// onUncaughtError (reporting callbacks; Octane passes only the error — there is
// no errorInfo/componentStack channel). Providing a callback changes REPORTING
// only:
//   - onCaughtError fires after a boundary (@try/@catch, <ErrorBoundary>)
//     claims an error from the render, passive-effect, or ref-attach channel.
//   - onUncaughtError replaces the default report for an error no boundary
//     claims (the flush rethrow for render errors, console.error for effect
//     channels). Recovery semantics are unchanged: an uncaught render error
//     still unmounts the failed root's tree.
// Roots created WITHOUT the options keep today's behavior byte-for-byte; the
// control tests below pin that.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderToString } from 'octane/server';
import { loadServerFixture } from './_server-fixture.js';
import {
	act,
	Activity,
	createRoot,
	createContext,
	createElement,
	ErrorBoundary,
	hydrateRoot,
	flushSync,
	startTransition,
} from '../src/index.js';
import {
	CaughtHost,
	UncaughtHost,
	FailingFallbackHost,
	type FailingFallbackApi,
	CaughtEffectHost,
	UncaughtEffectHost,
	MountThrower,
	RecordingMountThrower,
	ClickCounter,
	CleanupThrower,
	CleanupHost,
	CaughtCleanupHost,
	RefCleanupHost,
	ParentDrivenCaughtHost,
	LiteralCaughtParentError,
	DescriptorCaughtParentError,
	InlineCaughtParentError,
	PassthroughCaughtRoot,
	CaughtRenderFallback,
	LayoutResetCaughtHost,
	HiddenInlineCaughtHost,
	HidingCleanupHost,
	HidingCatchContentHost,
	WaitingCatchHost,
	RootWaitsForCatchHost,
	FailsBetweenSectionsHost,
	FailingCatchHost,
	FailingRefHost,
	FailingPartsHost,
	SuspenseReparkCaughtHost,
	InterruptedActivityCaughtHost,
	type ParentErrorProps,
	type HiddenCaughtActions,
	type ReparkCaughtActions,
	type HidingCleanupProps,
	type FailingPartsProps,
	triggerRenderThrow,
	triggerEffectThrow,
	triggerCleanupThrowerRemoval,
} from './_fixtures/root-error-callbacks.tsrx';
import { SignalCommitHost } from './_fixtures/failed-cleanup-signal.tsrx';

function visibleText(node: Node): string {
	if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
	if (node instanceof HTMLElement && (node.hidden || node.style.display === 'none')) return '';
	return [...node.childNodes].map(visibleText).join('');
}

function observeCaughtCommit(container: HTMLElement) {
	const fallbackRef = { current: null as HTMLSpanElement | null };
	let layoutDone = false;
	const observedCommit: Array<{
		content: string;
		refConnected: boolean;
		layoutDone: boolean;
	}> = [];
	const onFallbackLayout = vi.fn(() => {
		layoutDone = true;
	});
	const onCaughtError = vi.fn((_reported: unknown) => {
		observedCommit.push({
			content: visibleText(container),
			refConnected: fallbackRef.current?.isConnected === true,
			layoutDone,
		});
	});
	const onUncaughtError = vi.fn();
	return { fallbackRef, onFallbackLayout, onCaughtError, onUncaughtError, observedCommit };
}

describe('root error callbacks — onCaughtError / onUncaughtError', () => {
	let container: HTMLElement;
	let errSpy: ReturnType<typeof vi.spyOn>;
	beforeEach(() => {
		container = document.createElement('div');
		document.body.appendChild(container);
		errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	});
	afterEach(() => {
		container.remove();
		errSpy.mockRestore();
	});

	it('onCaughtError reports a direct root ErrorBoundary descriptor after its fallback commits', async () => {
		const failure = new Error('direct-root-boom');
		const reportedViews: Array<string | null> = [];
		const onCaughtError = vi.fn((_reported: unknown) => {
			reportedViews.push(container.textContent);
		});
		const onUncaughtError = vi.fn();
		const root = createRoot(container, { onCaughtError, onUncaughtError });
		try {
			await act(() => {
				root.render(
					createElement(ErrorBoundary, {
						fallback: 'caught',
						children: createElement(() => {
							throw failure;
						}),
					}),
				);
			});
			expect(container.textContent).toBe('caught');
			expect(onCaughtError).toHaveBeenCalledTimes(1);
			expect(onCaughtError.mock.calls[0][0]).toBe(failure);
			expect(reportedViews).toEqual(['caught']);
			expect(onUncaughtError).not.toHaveBeenCalled();
		} finally {
			root.unmount();
		}
	});

	describe.each([
		['literal ErrorBoundary', LiteralCaughtParentError],
		['createElement ErrorBoundary', DescriptorCaughtParentError],
		['inline @try/@catch', InlineCaughtParentError],
	] as const)('%s', (_name, boundary) => {
		it.each(['first mount', 'parent-owned state update'] as const)(
			'onCaughtError reports a %s error once after the fallback commits',
			async (entry) => {
				const error = new Error('parent-boom');
				const { fallbackRef, onFallbackLayout, onCaughtError, onUncaughtError, observedCommit } =
					observeCaughtCommit(container);
				const root = createRoot(container, { onCaughtError, onUncaughtError });
				try {
					await act(() => {
						root.render(ParentDrivenCaughtHost, {
							boundary,
							error,
							initiallyThrow: entry === 'first mount',
							fallbackRef,
							onFallbackLayout,
						});
					});
					if (entry === 'parent-owned state update') {
						expect(container.textContent).toBe('triggeroktail:ready');
						expect(onCaughtError).not.toHaveBeenCalled();
						await act(() => {
							container
								.querySelector<HTMLButtonElement>('[data-trigger="boundary-error"]')!
								.click();
						});
					}
					expect(container.textContent).toBe('triggercaught:parent-boomtail:failed');
					expect(onCaughtError).toHaveBeenCalledTimes(1);
					expect(onCaughtError.mock.calls[0][0]).toBe(error);
					// Reporting sees the completed fallback commit, including its ref
					// and layout effect, not a partially rendered parent replacement.
					expect(observedCommit).toEqual([
						{
							content: 'triggercaught:parent-boomtail:failed',
							refConnected: true,
							layoutDone: true,
						},
					]);
					expect(onUncaughtError).not.toHaveBeenCalled();
				} finally {
					root.unmount();
				}
			},
		);

		it('reports only the outer catch when an inner error fallback throws', async () => {
			const primaryError = new Error('primary-boom');
			const fallbackError = new Error('fallback-boom');
			const { fallbackRef, onFallbackLayout, onCaughtError, onUncaughtError, observedCommit } =
				observeCaughtCommit(container);
			const NestedBoundary = (props: ParentErrorProps) =>
				createElement(ErrorBoundary, {
					fallback: (error: unknown) =>
						createElement(CaughtRenderFallback, {
							error,
							fallbackRef: props.fallbackRef,
							onFallbackLayout: props.onFallbackLayout,
						}),
					children: createElement(boundary, { ...props, fallbackError }),
				});
			const root = createRoot(container, { onCaughtError, onUncaughtError });
			try {
				await act(() => {
					root.render(ParentDrivenCaughtHost, {
						boundary: NestedBoundary,
						error: primaryError,
						initiallyThrow: true,
						fallbackRef,
						onFallbackLayout,
					});
				});
				expect(container.textContent).toBe('triggercaught:fallback-boomtail:failed');
				expect(onCaughtError).toHaveBeenCalledTimes(1);
				expect(onCaughtError.mock.calls[0][0]).toBe(fallbackError);
				expect(observedCommit).toEqual([
					{
						content: 'triggercaught:fallback-boomtail:failed',
						refConnected: true,
						layoutDone: true,
					},
				]);
				expect(onUncaughtError).not.toHaveBeenCalled();
			} finally {
				root.unmount();
			}
		});
	});

	it('reports the committed error even when its fallback layout requests a reset', async () => {
		const error = new Error('reset-boom');
		const { fallbackRef, onFallbackLayout, onCaughtError, onUncaughtError, observedCommit } =
			observeCaughtCommit(container);
		const root = createRoot(container, { onCaughtError, onUncaughtError });
		try {
			await act(() => root.render(LayoutResetCaughtHost, { error, fallbackRef, onFallbackLayout }));
			expect(container.textContent).toBe('oktail:ready');
			expect(onCaughtError).toHaveBeenCalledTimes(1);
			expect(onCaughtError.mock.calls[0][0]).toBe(error);
			expect(observedCommit).toEqual([
				{ content: 'caught:reset-boomtail:failed', refConnected: true, layoutDone: true },
			]);
			expect(onUncaughtError).not.toHaveBeenCalled();
		} finally {
			root.unmount();
		}
	});

	it('does not report a caught initial render unmounted before its first commit', async () => {
		const onCaughtError = vi.fn();
		const onUncaughtError = vi.fn();
		const root = createRoot(container, { onCaughtError, onUncaughtError });
		await act(() => {
			root.render(ParentDrivenCaughtHost, {
				boundary: LiteralCaughtParentError,
				error: new Error('abandoned-boom'),
				initiallyThrow: true,
			});
			root.unmount();
		});
		expect(container.textContent).toBe('');
		expect(onCaughtError).not.toHaveBeenCalled();
		expect(onUncaughtError).not.toHaveBeenCalled();
	});

	it('does not report an inner catch abandoned by a later sibling error', async () => {
		const primaryError = new Error('primary-boom');
		const siblingError = new Error('sibling-boom');
		const { fallbackRef, onFallbackLayout, onCaughtError, onUncaughtError, observedCommit } =
			observeCaughtCommit(container);
		const root = createRoot(container, { onCaughtError, onUncaughtError });
		try {
			await act(() => {
				root.render(
					createElement(ErrorBoundary, {
						fallback: (error: unknown) =>
							createElement(CaughtRenderFallback, { error, fallbackRef, onFallbackLayout }),
						children: createElement(ParentDrivenCaughtHost, {
							boundary: LiteralCaughtParentError,
							error: primaryError,
							initiallyThrow: true,
							tailError: siblingError,
						}),
					}),
				);
			});
			expect(container.textContent).toBe('caught:sibling-boom');
			expect(onCaughtError).toHaveBeenCalledTimes(1);
			expect(onCaughtError.mock.calls[0][0]).toBe(siblingError);
			expect(observedCommit).toEqual([
				{ content: 'caught:sibling-boom', refConnected: true, layoutDone: true },
			]);
			expect(onUncaughtError).not.toHaveBeenCalled();
		} finally {
			root.unmount();
		}
	});

	it.each([
		['literal ErrorBoundary', LiteralCaughtParentError, 'LiteralCaughtParentError'],
		['passthrough @try', PassthroughCaughtRoot, 'PassthroughCaughtRoot'],
	] as const)(
		'onCaughtError reports a client %s hydration catch after its fallback commits',
		async (_kind, body, serverName) => {
			const server = loadServerFixture('packages/octane/tests/_fixtures/root-error-callbacks.tsrx');
			container.innerHTML = renderToString(server[serverName], { error: null }).html;
			expect(container.textContent).toBe('ok');
			const error = new Error('hydration-boom');
			const { fallbackRef, onFallbackLayout, onCaughtError, onUncaughtError, observedCommit } =
				observeCaughtCommit(container);
			let root: ReturnType<typeof hydrateRoot> | undefined;
			try {
				await act(() => {
					root = hydrateRoot(
						container,
						body,
						{ error, fallbackRef, onFallbackLayout },
						{ onCaughtError, onUncaughtError },
					);
				});
				expect(container.textContent).toBe('caught:hydration-boom');
				expect(onCaughtError).toHaveBeenCalledTimes(1);
				expect(onCaughtError.mock.calls[0][0]).toBe(error);
				expect(observedCommit).toEqual([
					{ content: 'caught:hydration-boom', refConnected: true, layoutDone: true },
				]);
				expect(onUncaughtError).not.toHaveBeenCalled();
			} finally {
				root?.unmount();
			}
		},
	);

	it('cancels hidden Activity catches and publishes live siblings once in order', async () => {
		const errors = Array.from({ length: 32 }, (_, index) => new Error(`activity-${index}`));
		const survivors = errors.filter((_, index) => index % 4 === 0);
		const onCaughtError = vi.fn();
		const onUncaughtError = vi.fn();
		const renderCaughtChildren = (current: readonly Error[]) =>
			current.map((error) =>
				createElement(DescriptorCaughtParentError, { key: error.message, error }),
			);
		const root = createRoot(container, { onCaughtError, onUncaughtError });
		try {
			await act(() => {
				root.render(
					createElement(Activity, { mode: 'hidden', children: renderCaughtChildren(errors) }),
				);
			});
			expect(onCaughtError).not.toHaveBeenCalled();

			await act(() => {
				root.render(
					createElement(Activity, { mode: 'hidden', children: renderCaughtChildren(survivors) }),
				);
			});
			expect(onCaughtError).not.toHaveBeenCalled();

			await act(() => {
				root.render(
					createElement(Activity, { mode: 'visible', children: renderCaughtChildren(survivors) }),
				);
			});
			expect(onCaughtError.mock.calls.map(([error]) => error)).toEqual(survivors);
			expect(onUncaughtError).not.toHaveBeenCalled();
		} finally {
			root.unmount();
		}
	});

	it('does not let stale cleanup cancel a later Suspense queue generation', async () => {
		const firstError = new Error('first-generation');
		const secondError = new Error('second-generation');
		let resolveInitial!: (value: string) => void;
		const initial = new Promise<string>((resolve) => {
			resolveInitial = resolve;
		});
		let resolvePending!: (value: string) => void;
		const pending = new Promise<string>((resolve) => {
			resolvePending = resolve;
		});
		const api: ReparkCaughtActions = { wait() {}, replace() {} };
		const onCaughtError = vi.fn();
		const onUncaughtError = vi.fn();
		let reparked = false;
		const onFallbackLayout = vi.fn(() => {
			if (reparked) return;
			reparked = true;
			// First hide the owner, then replace its catch while that new queue
			// generation is live and the first reveal action has not run yet.
			flushSync(() => api.wait());
			flushSync(() => api.replace());
		});
		const root = createRoot(container, { onCaughtError, onUncaughtError });
		try {
			await act(() => {
				root.render(SuspenseReparkCaughtHost, {
					api,
					firstError,
					secondError,
					initial,
					pending,
					onFallbackLayout,
				});
			});
			expect(visibleText(container)).toBe('outer loading');
			expect(onCaughtError).not.toHaveBeenCalled();

			// The first reveal deletes its queue, then its layout effect replaces
			// the caught subtree and suspends the same owner again before reports run.
			await act(() => resolveInitial('initial ready'));
			expect(visibleText(container)).toBe('outer loading');
			expect(onCaughtError).not.toHaveBeenCalled();

			await act(() => resolvePending('second ready'));
			expect(visibleText(container)).toBe('caught:second-generation|second ready');
			expect(onCaughtError.mock.calls.map(([error]) => error)).toEqual([secondError]);
			expect(onUncaughtError).not.toHaveBeenCalled();
		} finally {
			root.unmount();
		}
	});

	it.each([
		['reveal', 'same update'],
		['replacement', 'same update'],
		['unmount', 'same update'],
		['reveal', 'already hidden'],
		['replacement', 'already hidden'],
		['unmount', 'already hidden'],
	] as const)(
		'keeps a catch unreported under a suspended sibling before %s (%s)',
		async (outcome, timing) => {
			const error = new Error('hidden-boom');
			let resolveSibling!: (value: string) => void;
			const pending = new Promise<string>((resolve) => {
				resolveSibling = resolve;
			});
			const api: HiddenCaughtActions = { fail() {}, wait() {} };
			const { fallbackRef, onFallbackLayout, onCaughtError, onUncaughtError, observedCommit } =
				observeCaughtCommit(container);
			const root = createRoot(container, { onCaughtError, onUncaughtError });
			try {
				await act(() => {
					root.render(HiddenInlineCaughtHost, {
						api,
						error,
						initial: Promise.resolve('sibling initial'),
						pending,
						fallbackRef,
						onFallbackLayout,
					});
				});
				expect(visibleText(container)).toBe('ok|sibling initial');
				if (timing === 'already hidden') {
					await act(() => api.wait());
					expect(visibleText(container)).toBe('outer loading');
					await act(() => api.fail());
				} else {
					await act(() => {
						api.fail();
						api.wait();
					});
				}
				expect(visibleText(container)).toBe('outer loading');
				expect(onCaughtError).not.toHaveBeenCalled();
				expect(fallbackRef.current).toBeNull();
				expect(onFallbackLayout).not.toHaveBeenCalled();
				if (outcome === 'replacement') {
					await act(() => root.render(createElement('span', null, 'replacement')));
				} else if (outcome === 'unmount') {
					await act(() => root.unmount());
				}
				await act(() => resolveSibling('sibling ready'));
				if (outcome === 'reveal') {
					expect(visibleText(container)).toBe('caught:hidden-boom|sibling ready');
					expect(onCaughtError).toHaveBeenCalledTimes(1);
					expect(onCaughtError.mock.calls[0][0]).toBe(error);
					expect(observedCommit).toEqual([
						{
							content: 'caught:hidden-boom|sibling ready',
							refConnected: true,
							layoutDone: true,
						},
					]);
				} else {
					expect(visibleText(container)).toBe(outcome === 'replacement' ? 'replacement' : '');
					expect(onCaughtError).not.toHaveBeenCalled();
					expect(onFallbackLayout).not.toHaveBeenCalled();
				}
				expect(onUncaughtError).not.toHaveBeenCalled();
			} finally {
				root.unmount();
			}
		},
	);

	it.each(['reveal', 'replacement', 'unmount'] as const)(
		'keeps an Activity catch unreported while hidden before %s',
		async (outcome) => {
			const error = new Error('activity-boom');
			const { fallbackRef, onFallbackLayout, onCaughtError, onUncaughtError, observedCommit } =
				observeCaughtCommit(container);
			const renderCaughtChild = () =>
				createElement(DescriptorCaughtParentError, {
					error,
					fallbackRef,
					onFallbackLayout,
				});
			const root = createRoot(container, { onCaughtError, onUncaughtError });
			try {
				await act(() => {
					root.render(createElement(Activity, { mode: 'hidden', children: renderCaughtChild() }));
				});
				// Activity prerenders the fallback, but its visible commit has not
				// happened: neither refs, layout effects, nor reports may publish.
				expect(container.querySelector('[data-error-fallback]')).not.toBeNull();
				expect(visibleText(container)).toBe('');
				expect(onCaughtError).not.toHaveBeenCalled();
				expect(fallbackRef.current).toBeNull();
				expect(onFallbackLayout).not.toHaveBeenCalled();
				if (outcome === 'reveal') {
					await act(() => {
						root.render(
							createElement(Activity, { mode: 'visible', children: renderCaughtChild() }),
						);
					});
					expect(visibleText(container)).toBe('caught:activity-boom');
					expect(onCaughtError).toHaveBeenCalledTimes(1);
					expect(onCaughtError.mock.calls[0][0]).toBe(error);
					expect(observedCommit).toEqual([
						{ content: 'caught:activity-boom', refConnected: true, layoutDone: true },
					]);
				} else {
					if (outcome === 'replacement') {
						const replacement = createElement('span', null, 'replacement');
						await act(() => {
							root.render(createElement(Activity, { mode: 'hidden', children: replacement }));
						});
						// The Activity survives; replacing its hidden caught subtree must
						// cancel that subtree's report before the Activity later reveals.
						await act(() => {
							root.render(createElement(Activity, { mode: 'visible', children: replacement }));
						});
					} else {
						await act(() => root.unmount());
					}
					expect(visibleText(container)).toBe(outcome === 'replacement' ? 'replacement' : '');
					expect(onCaughtError).not.toHaveBeenCalled();
					expect(onFallbackLayout).not.toHaveBeenCalled();
				}
				expect(onUncaughtError).not.toHaveBeenCalled();
			} finally {
				root.unmount();
			}
		},
	);

	it.each([
		['inside', 'synchronous'],
		['inside', 'suspending'],
		['outside', 'synchronous'],
		['outside', 'suspending'],
	] as const)(
		'reports a hidden Activity catch once after an interrupted reveal with a sibling %s Activity (%s initial render)',
		async (placement, initialRender) => {
			const error = new Error('activity-interrupted');
			let resolveSibling!: (value: string) => void;
			const pending = new Promise<string>((resolve) => {
				resolveSibling = resolve;
			});
			const { fallbackRef, onFallbackLayout, onCaughtError, onUncaughtError, observedCommit } =
				observeCaughtCommit(container);
			const props = {
				error,
				fallbackRef,
				onFallbackLayout,
				siblingOutside: placement === 'outside',
			};
			const root = createRoot(container, { onCaughtError, onUncaughtError });
			try {
				// The hidden catch may finish synchronously or survive an initial
				// pending sibling; neither path publishes before a visible commit.
				await act(() => {
					root.render(InterruptedActivityCaughtHost, {
						...props,
						mode: 'hidden',
						promise: initialRender === 'suspending' ? Promise.resolve('initial') : null,
					});
				});
				expect(visibleText(container)).toBe(placement === 'inside' ? 'shell|' : 'shell||initial');
				expect(container.querySelector('[data-error-fallback]')).not.toBeNull();
				expect(fallbackRef.current).toBeNull();
				expect(onFallbackLayout).not.toHaveBeenCalled();
				expect(onCaughtError).not.toHaveBeenCalled();

				// The catch already exists in the hidden Activity. Showing it does
				// not commit that catch while its later sibling is still suspended.
				await act(() => {
					root.render(InterruptedActivityCaughtHost, {
						...props,
						mode: 'visible',
						promise: pending,
					});
				});
				expect(visibleText(container)).toBe('outer loading');
				expect(fallbackRef.current).toBeNull();
				expect(onFallbackLayout).not.toHaveBeenCalled();
				expect(onCaughtError).not.toHaveBeenCalled();

				await act(() => resolveSibling('ready'));
				expect(visibleText(container)).toBe('shell|caught:activity-interrupted|ready');
				expect(fallbackRef.current?.isConnected).toBe(true);
				expect(onFallbackLayout).toHaveBeenCalledTimes(1);
				expect(onCaughtError).toHaveBeenCalledTimes(1);
				expect(onCaughtError.mock.calls[0][0]).toBe(error);
				expect(observedCommit).toEqual([
					{
						content: 'shell|caught:activity-interrupted|ready',
						refConnected: true,
						layoutDone: true,
					},
				]);

				await act(() => {
					root.render(InterruptedActivityCaughtHost, {
						...props,
						mode: 'visible',
						promise: pending,
					});
				});
				expect(visibleText(container)).toBe('shell|caught:activity-interrupted|ready');
				expect(fallbackRef.current?.isConnected).toBe(true);
				expect(onCaughtError).toHaveBeenCalledTimes(1);
				expect(onUncaughtError).not.toHaveBeenCalled();
			} finally {
				await act(() => root.unmount());
			}
			expect(container.textContent).toBe('');
			expect(fallbackRef.current).toBeNull();
		},
	);

	it('onCaughtError fires once when a boundary claims a render error', async () => {
		const onCaughtError = vi.fn();
		const root = createRoot(container, { onCaughtError });
		await act(() => root.render(CaughtHost, {}));
		expect(container.textContent).toBe('ok');
		await act(() => triggerRenderThrow());
		expect(container.textContent).toBe('caught:render-boom');
		expect(onCaughtError).toHaveBeenCalledTimes(1);
		expect((onCaughtError.mock.calls[0][0] as Error).message).toBe('render-boom');
		root.unmount();
	});

	it('onCaughtError fires when a boundary claims a passive-effect error', async () => {
		const onCaughtError = vi.fn();
		const root = createRoot(container, { onCaughtError });
		await act(() => root.render(CaughtEffectHost, {}));
		expect(container.textContent).toBe('eok');
		await act(() => triggerEffectThrow());
		expect(container.textContent).toBe('effect-caught');
		expect(onCaughtError).toHaveBeenCalledTimes(1);
		expect((onCaughtError.mock.calls[0][0] as Error).message).toBe('effect-boom');
		root.unmount();
	});

	describe('when a fallback throws and an outer boundary shows its error', () => {
		const first = new Error('first');
		const second = new Error('second');
		const throws = (error: Error) => () => error;
		const failingApi = (): FailingFallbackApi => ({ failContent() {}, failFallback() {} });

		it.each([
			['a render', 'render', flushSync],
			['a transition', 'render', startTransition],
			['a layout effect', 'layout', flushSync],
		] as const)(
			'reports the error that shows once, after %s failed',
			async (_, channel, update) => {
				for (const [fail, shown] of [
					[[throws(first)], first],
					[[throws(first), throws(second)], second],
					[[(error: unknown) => error], expect.objectContaining({ message: 'content' })],
				] as const) {
					const api = failingApi();
					const onCaughtError = vi.fn();
					const root = createRoot(container, { onCaughtError });
					await act(() => root.render(FailingFallbackHost, { api, fail: [...fail] }));
					await act(() => update(() => api.failContent(channel)));
					expect(container.textContent).toBe(
						`caught:${shown === first ? 'first' : shown === second ? 'second' : 'content'}`,
					);
					expect(onCaughtError.mock.calls).toEqual([[shown]]);
					root.unmount();
				}
			},
		);

		it('reports both errors in order when the fallback fails later', async () => {
			const api = failingApi();
			const onCaughtError = vi.fn();
			const root = createRoot(container, { onCaughtError });
			await act(() =>
				root.render(FailingFallbackHost, { api, fail: [undefined!, throws(second)] }),
			);
			await act(() => api.failContent('render'));
			expect(container.textContent).toBe('caught:content');
			await act(() => api.failFallback(first));
			expect(container.textContent).toBe('caught:second');
			expect(onCaughtError.mock.calls.map(([error]) => (error as Error).message)).toEqual([
				'content',
				'second',
			]);
			root.unmount();
		});

		it('reports it once the outer fallback has its data, not when it starts to wait', async () => {
			const api = failingApi();
			const reported: unknown[] = [];
			let load!: (text: string) => void;
			const text = new Promise<string>((resolve) => (load = resolve));
			const root = createRoot(container, { onCaughtError: (error) => reported.push(error) });
			await act(() => root.render(FailingFallbackHost, { api, fail: [throws(first)], text }));
			await act(() => api.failContent('render'));
			expect(container.textContent).toBe('ok');
			expect(reported).not.toContain(first);
			await act(() => load(', loaded'));
			expect(container.textContent).toBe('caught:first, loaded');
			expect(reported.filter((error) => error === first)).toHaveLength(1);
			root.unmount();
		});

		it('reports it to the root it belongs to', async () => {
			const apis = [failingApi(), failingApi()];
			const reports = [vi.fn(), vi.fn()];
			const roots = reports.map((onCaughtError) =>
				createRoot(container.appendChild(document.createElement('div')), { onCaughtError }),
			);
			await act(() =>
				roots.forEach((root, i) =>
					root.render(FailingFallbackHost, { api: apis[i], fail: [throws(first)] }),
				),
			);
			await act(() => apis[1].failContent('render'));
			expect(container.textContent).toBe('okcaught:first');
			expect(reports.map((report) => report.mock.calls)).toEqual([[], [[first]]]);
			roots.forEach((root) => root.unmount());
		});
	});

	it('onCaughtError does NOT fire for an uncaught error', async () => {
		const onCaughtError = vi.fn();
		const root = createRoot(container, { onCaughtError });
		await act(() => root.render(UncaughtHost, {}));
		expect(() => flushSync(() => triggerRenderThrow())).toThrow('render-boom');
		expect(onCaughtError).not.toHaveBeenCalled();
	});

	it('onUncaughtError consumes an unclaimed render error; the tree still unmounts', async () => {
		const onUncaughtError = vi.fn();
		const root = createRoot(container, { onUncaughtError });
		await act(() => root.render(UncaughtHost, {}));
		expect(container.textContent).toBe('ok');
		expect(() => flushSync(() => triggerRenderThrow())).not.toThrow();
		expect(onUncaughtError).toHaveBeenCalledTimes(1);
		expect((onUncaughtError.mock.calls[0][0] as Error).message).toBe('render-boom');
		// React 19 contract retained: known-broken UI never stays on screen.
		expect(container.textContent).toBe('');
	});

	it('onUncaughtError does NOT fire for a boundary-claimed error', async () => {
		const onUncaughtError = vi.fn();
		const root = createRoot(container, { onUncaughtError });
		await act(() => root.render(CaughtHost, {}));
		await act(() => triggerRenderThrow());
		expect(container.textContent).toBe('caught:render-boom');
		expect(onUncaughtError).not.toHaveBeenCalled();
		root.unmount();
	});

	it('onUncaughtError replaces console.error for an unclaimed passive-effect error', async () => {
		const onUncaughtError = vi.fn();
		const root = createRoot(container, { onUncaughtError });
		await act(() => root.render(UncaughtEffectHost, {}));
		errSpy.mockClear();
		await act(() => triggerEffectThrow());
		expect(onUncaughtError).toHaveBeenCalledTimes(1);
		expect((onUncaughtError.mock.calls[0][0] as Error).message).toBe('effect-boom');
		expect(errSpy).not.toHaveBeenCalled();
		root.unmount();
	});

	it('a throwing callback is reported and does not corrupt recovery', async () => {
		const onUncaughtError = vi.fn(() => {
			throw new Error('handler-boom');
		});
		const root = createRoot(container, { onUncaughtError });
		await act(() => root.render(UncaughtHost, {}));
		expect(() => flushSync(() => triggerRenderThrow())).not.toThrow();
		expect(onUncaughtError).toHaveBeenCalledTimes(1);
		// The callback's own throw is reported through console.error, not rethrown.
		expect(errSpy).toHaveBeenCalled();
		expect(container.textContent).toBe('');
	});

	it('onUncaughtError consumes a SYNCHRONOUS first-mount error (first render() mounts sync)', () => {
		const onUncaughtError = vi.fn();
		const root = createRoot(container, { onUncaughtError });
		expect(() => root.render(MountThrower, {})).not.toThrow();
		expect(onUncaughtError).toHaveBeenCalledTimes(1);
		expect((onUncaughtError.mock.calls[0][0] as Error).message).toBe('mount-boom');
		// The failed tree was discarded and the root stays reusable.
		expect(container.textContent).toBe('');
		expect(() => flushSync(() => root.render(CaughtHost, {}))).not.toThrow();
		expect(container.textContent).toBe('ok');
		root.unmount();
	});

	it('preserves an ordinary thrown object whose then getter throws', () => {
		const reason = {
			message: 'opaque render failure',
			get then(): never {
				throw new Error('then accessor is not readable');
			},
		};
		const onUncaughtError = vi.fn();
		const root = createRoot(container, { onUncaughtError });
		try {
			root.render(() => {
				throw reason;
			});
			expect(onUncaughtError).toHaveBeenCalledTimes(1);
			// Compare identity without asking assertion formatting to inspect the
			// intentionally opaque value's properties.
			expect(onUncaughtError.mock.calls[0][0] === reason).toBe(true);
			expect(container.textContent).toBe('');
		} finally {
			root.unmount();
		}
	});

	it('control: a synchronous first-mount error without the option still throws', () => {
		const root = createRoot(container);
		expect(() => root.render(MountThrower, {})).toThrow('mount-boom');
		expect(container.textContent).toBe('');
	});

	it('onUncaughtError consumes a hydration render error (unowned root)', async () => {
		container.innerHTML = '<!--3--><div>server</div>';
		// The server DOM has left when the report arrives, as React clears the
		// container before it reports.
		const onUncaughtError = vi.fn((_error: unknown) => container.innerHTML);
		let root!: ReturnType<typeof hydrateRoot>;
		expect(() => {
			root = hydrateRoot(container, MountThrower, {}, { onUncaughtError });
		}).not.toThrow();
		expect(onUncaughtError).toHaveBeenCalledTimes(1);
		expect(onUncaughtError.mock.results[0].value).toBe('');
		expect((onUncaughtError.mock.calls[0][0] as Error).message).toBe('mount-boom');
		// The failed adoption was discarded; the returned root stays usable.
		expect(container.textContent).toBe('');
		await act(() => root.render(ClickCounter, {}));
		expect(container.textContent).toBe('n:0');
		// The recovered root keeps the container's event delegation — a click on
		// freshly rendered content must still reach its handler.
		await act(() => {
			(container.querySelector('#counter') as HTMLElement).click();
		});
		expect(container.textContent).toBe('n:1');
		root.unmount();
	});

	// The client render that replaces a failed hydration writes nothing while it
	// renders, and the server DOM leaves only once that render has closed: a root
	// that onUncaughtError renders commits at once.
	it('discards the server DOM after a failed fallback render closes', () => {
		container.innerHTML = '<!--3--><main>server</main>';
		const observer = new MutationObserver(() => {});
		observer.observe(container, { subtree: true, childList: true, characterData: true });
		const seen: number[] = [];
		const record = () => seen.push(observer.takeRecords().length);
		const other = document.createElement('div');
		document.body.append(other);
		const otherRoot = createRoot(other);
		let rendered: string | null = null;
		const onUncaughtError = vi.fn(() => {
			otherRoot.render(ClickCounter, {});
			rendered = other.textContent;
		});
		const root = hydrateRoot(container, RecordingMountThrower, { record }, { onUncaughtError });
		observer.disconnect();
		expect(seen).toEqual([0]);
		expect(onUncaughtError).toHaveBeenCalledTimes(1);
		expect(rendered).toBe('n:0');
		expect(container.innerHTML).toBe('');
		root.unmount();
		otherRoot.unmount();
		other.remove();
	});

	it('a consumed sync-mount error keeps event delegation on the recovered root', async () => {
		const onUncaughtError = vi.fn();
		const root = createRoot(container, { onUncaughtError });
		expect(() => root.render(MountThrower, {})).not.toThrow();
		expect(onUncaughtError).toHaveBeenCalledTimes(1);
		await act(() => root.render(ClickCounter, {}));
		await act(() => {
			(container.querySelector('#counter') as HTMLElement).click();
		});
		expect(container.textContent).toBe('n:1');
		root.unmount();
	});

	it('control: a hydration render error without the option still throws', () => {
		container.innerHTML = '<!--3--><div>server</div>';
		expect(() => hydrateRoot(container, MountThrower, {})).toThrow('mount-boom');
	});

	it('onUncaughtError consumes a passive-cleanup throw during root unmount', async () => {
		const onUncaughtError = vi.fn();
		const root = createRoot(container, { onUncaughtError });
		await act(() => root.render(CleanupHost, {}));
		errSpy.mockClear();
		await act(() => root.unmount());
		expect(onUncaughtError).toHaveBeenCalledTimes(1);
		expect((onUncaughtError.mock.calls[0][0] as Error).message).toBe('cleanup-boom');
		expect(errSpy).not.toHaveBeenCalled();
	});

	it('onCaughtError fires when a boundary claims a deletion-phase cleanup throw', async () => {
		const onCaughtError = vi.fn();
		const root = createRoot(container, { onCaughtError });
		await act(() => root.render(CaughtCleanupHost, {}));
		expect(container.querySelector('#ct')).not.toBeNull();
		await act(() => triggerCleanupThrowerRemoval());
		// The deletion's enclosing boundary claimed the error (existing routing)…
		expect(container.textContent).toBe('cleanup-caught');
		// …and the root's reporting callback observed the claim.
		expect(onCaughtError).toHaveBeenCalledTimes(1);
		expect((onCaughtError.mock.calls[0][0] as Error).message).toBe('cleanup-boom');
		root.unmount();
	});

	it.each(['mount', 'unmount'] as const)(
		'attaches the ref and runs the layout effect of the @catch content when a ref throws on %s in flushSync',
		async (on) => {
			const error = new Error('ref-boom');
			const api = { toggle() {} };
			const { fallbackRef, onFallbackLayout, onCaughtError, onUncaughtError } =
				observeCaughtCommit(container);
			const root = createRoot(container, { onCaughtError, onUncaughtError });
			try {
				await act(() =>
					root.render(FailingRefHost, { api, on, error, fallbackRef, onFallbackLayout }),
				);
				// Without act(), which would commit once more.
				flushSync(() => api.toggle());
				expect(visibleText(container)).toBe('caught:ref-boom');
				expect(fallbackRef.current?.isConnected).toBe(true);
				expect(onFallbackLayout).toHaveBeenCalledTimes(1);
				expect(onCaughtError.mock.calls).toEqual([[error]]);
				expect(onUncaughtError).not.toHaveBeenCalled();
			} finally {
				root.unmount();
			}
		},
	);

	describe('errors of refs and layout effects in one commit', () => {
		function showParts(
			parts: FailingPartsProps['parts'],
			inner: FailingPartsProps['inner'],
			onLayout: (root: ReturnType<typeof createRoot>) => void = () => {},
		) {
			const onCaughtError = vi.fn();
			const onUncaughtError = vi.fn();
			const root = createRoot(container, { onCaughtError, onUncaughtError });
			const api = { show() {} };
			flushSync(() =>
				root.render(FailingPartsHost, { api, parts, inner, onLayout: () => onLayout(root) }),
			);
			flushSync(() => api.show());
			expect(onUncaughtError).not.toHaveBeenCalled();
			return { root, caught: onCaughtError.mock.calls.map(([error]) => error.message) };
		}

		it.each(['ref', 'layout'] as const)(
			'only reports the error of a %s when a layout effect removes the root',
			(phase) => {
				const inner = { phase, error: new Error('a') };
				const { caught } = showParts([], inner, (root) => root.unmount());
				expect(container.innerHTML).toBe('');
				expect(caught).toEqual(['a']);
			},
		);

		it.each(['ref', 'layout'] as const)(
			'keeps the error that removed an inner @try when its %s fails too',
			(phase) => {
				const inner = { phase, error: new Error('b') };
				const { root, caught } = showParts([{ phase, error: new Error('a') }], inner);
				expect(visibleText(container)).toBe('outer caught:a');
				expect(caught).toEqual(['a', 'b']);
				root.unmount();
			},
		);

		it('logs the error of an inner @try that has left if there is no onCaughtError', () => {
			const root = createRoot(container);
			const api = { show() {} };
			const error = new Error('b');
			const parts: FailingPartsProps['parts'] = [{ phase: 'layout', error: new Error('a') }];
			const inner = { phase: 'layout', error } as const;
			flushSync(() => root.render(FailingPartsHost, { api, parts, inner, onLayout() {} }));
			flushSync(() => api.show());
			expect(visibleText(container)).toBe('outer caught:a');
			expect(errSpy.mock.calls).toEqual([[error]]);
			root.unmount();
		});

		it('shows the error of a ref and reports the one of a layout effect', () => {
			const parts: FailingPartsProps['parts'] = [
				{ phase: 'layout', error: new Error('a') },
				{ phase: 'ref', error: new Error('b') },
			];
			const { root, caught } = showParts(parts, null);
			expect(visibleText(container)).toBe('outer caught:b');
			expect(caught).toEqual(['a', 'b']);
			root.unmount();
		});
	});

	describe.each([
		['suspense', 'layout'],
		['suspense', 'ref'],
		['activity', 'layout'],
		['activity', 'passive'],
	] as const)('a cleanup that fails when content gets hidden (%s, %s)', (by, phase) => {
		function mountHidingCleanup(
			caught: boolean,
			waits: boolean,
			inCatch = false,
			ownPending = false,
			callbacks = true,
			more: Pick<HidingCleanupProps, 'second' | 'loadingError'> = {},
		) {
			const data = Promise.withResolvers<string>();
			const details = Promise.withResolvers<string>();
			const api: HidingCleanupProps['api'] = { hide() {}, show() {}, fail() {} };
			const onCaughtError = vi.fn();
			const onUncaughtError = vi.fn();
			const root = createRoot(
				container,
				callbacks ? { onCaughtError, onUncaughtError } : undefined,
			);
			const error = new Error('hide-boom');
			const otherRef = vi.fn((element: Element | null) => void element);
			const catchRef = vi.fn((element: Element | null) => void element);
			const render = () =>
				root.render(inCatch ? HidingCatchContentHost : HidingCleanupHost, {
					api,
					by,
					phase,
					error,
					caught,
					data: data.promise,
					details: waits ? details.promise : null,
					inCatch,
					otherRef,
					catchRef,
					ownPending,
					...more,
				});
			const hide = () => act(() => flushSync(() => api.hide()));
			const reveal = () =>
				act(() => (by === 'activity' ? flushSync(() => api.show()) : data.resolve('data|')));
			return {
				root,
				render,
				api,
				error,
				details,
				otherRef,
				catchRef,
				hide,
				reveal,
				onCaughtError,
				onUncaughtError,
			};
		}
		const hiddenText = by === 'activity' ? 'beside|' : 'beside|outer loading';
		const shown = by === 'activity' ? 'beside|' : 'beside|data|';

		const ownPending = [
			['without', false],
			['with', true],
		] as const;

		it.each(ownPending)(
			'shows it in its @catch %s an own @pending and reports it once',
			async (_, own) => {
				const page = mountHidingCleanup(true, false, false, own);
				try {
					await act(page.render);
					expect(visibleText(container)).toBe('beside|content');
					expect(page.otherRef.mock.calls).toEqual([[expect.any(Element)]]);
					page.otherRef.mockClear();
					await page.hide();
					expect(visibleText(container)).toBe(hiddenText);
					await page.reveal();
					expect(page.otherRef.mock.calls).toEqual([[null]]);
					expect(visibleText(container)).toBe(shown + 'caught:hide-boom');
					expect(page.onCaughtError.mock.calls.map(([error]) => error)).toEqual([page.error]);
					expect(page.onUncaughtError).not.toHaveBeenCalled();
				} finally {
					page.root.unmount();
				}
			},
		);

		it.each(ownPending)(
			'shows it in the same @catch %s an own @pending when it belongs to the @catch content',
			async (_, own) => {
				const page = mountHidingCleanup(true, false, true, own);
				try {
					await act(page.render);
					expect(visibleText(container)).toBe('beside|caught:render-boomcontent');
					page.onCaughtError.mockClear();
					page.otherRef.mockClear();
					await page.hide();
					await page.reveal();
					// The old one detaches once, and the one in the new content attaches.
					expect(page.otherRef.mock.calls).toEqual([[null], [expect.any(Element)]]);
					expect(visibleText(container)).toBe(shown + 'caught:hide-boomcontent');
					expect(page.onCaughtError.mock.calls.map(([error]) => error)).toEqual([page.error]);
					expect(page.onUncaughtError).not.toHaveBeenCalled();
				} finally {
					page.root.unmount();
				}
			},
		);

		it('attaches a ref of the @catch content once, when it shows', async () => {
			const page = mountHidingCleanup(true, false);
			try {
				await act(page.render);
				await page.hide();
				// An effect keeps running behind a @pending. Its cleanup fails after this error.
				await act(() => flushSync(() => page.api.fail()));
				expect(visibleText(container)).toBe(hiddenText);
				expect(page.catchRef).not.toHaveBeenCalled();
				await page.reveal();
				expect(visibleText(container)).toBe(shown + 'caught:hide-boom');
				expect(page.catchRef.mock.calls).toEqual([[expect.any(Element)]]);
			} finally {
				page.root.unmount();
			}
		});

		it('settles while the @catch content loads data', async () => {
			const page = mountHidingCleanup(true, true);
			try {
				await act(page.render);
				await page.hide();
				expect(visibleText(container)).toBe(hiddenText);
				await act(() => page.details.resolve('|details'));
				expect(visibleText(container)).toBe(hiddenText);
				await page.reveal();
				expect(visibleText(container)).toBe(shown + 'caught:hide-boom|details');
				expect(page.onCaughtError.mock.calls.map(([error]) => error)).toEqual([page.error]);
				expect(page.onUncaughtError).not.toHaveBeenCalled();
			} finally {
				page.root.unmount();
			}
		});

		it('logs it if there is no onCaughtError, because the hidden @catch may never show', async () => {
			const page = mountHidingCleanup(true, false, false, false, false);
			try {
				await act(page.render);
				errSpy.mockClear();
				await page.hide();
				expect(errSpy.mock.calls).toEqual([[page.error]]);
				await page.reveal();
				expect(visibleText(container)).toBe(shown + 'caught:hide-boom');
				expect(errSpy).toHaveBeenCalledTimes(1);
			} finally {
				page.root.unmount();
			}
		});

		it('logs each of two errors once if there is no onCaughtError', async () => {
			const second = new Error('second-boom');
			const page = mountHidingCleanup(true, false, false, false, false, { second });
			try {
				await act(page.render);
				errSpy.mockClear();
				await page.hide();
				expect(errSpy.mock.calls).toEqual([[page.error], [second]]);
				await page.reveal();
				expect(visibleText(container)).toBe(shown + 'caught:second-boom');
				expect(errSpy).toHaveBeenCalledTimes(2);
			} finally {
				page.root.unmount();
			}
		});

		if (by === 'suspense')
			it.each([false, true])(
				'logs the error that the one of a @pending cleanup replaces if there is no onCaughtError (the @catch waits: %s)',
				async (waits) => {
					const loadingError = new Error('loading-boom');
					const page = mountHidingCleanup(true, waits, false, true, false, { loadingError });
					try {
						await act(page.render);
						errSpy.mockClear();
						await page.hide();
						expect(visibleText(container)).toBe(waits ? hiddenText : 'beside|caught:loading-boom');
						// The hidden one may never show, so it's logged as well.
						expect(errSpy.mock.calls).toEqual(
							waits ? [[page.error], [loadingError]] : [[page.error]],
						);
					} finally {
						page.root.unmount();
					}
				},
			);

		it('keeps the page and logs the error without a @catch', async () => {
			const page = mountHidingCleanup(false, false);
			try {
				await act(page.render);
				errSpy.mockClear();
				await page.hide();
				expect(visibleText(container)).toBe(hiddenText);
				expect(errSpy.mock.calls).toEqual([[page.error]]);
				expect(page.onCaughtError).not.toHaveBeenCalled();
				expect(page.onUncaughtError).not.toHaveBeenCalled();
			} finally {
				page.root.unmount();
			}
		});
	});

	// A layout or ref cleanup ran for good. A report that waits for the @catch to show would be
	// lost here, and so would the first error that it replaces. The effects stay until the failed
	// content goes, as in React, so a passive cleanup fails then, and the outer @catch shows it.
	it.each(['passive', 'layout', 'ref'] as const)(
		'reports the error of a %s cleanup although its waiting @catch never shows',
		async (phase) => {
			const error = new Error('cleanup-boom');
			const late = phase === 'passive';
			const errors = late ? [[error]] : [[new Error('render-boom')], [error]];
			const api = { fail() {}, remove() {} };
			const onCaughtError = vi.fn();
			const onUncaughtError = vi.fn();
			const root = createRoot(container, { onCaughtError, onUncaughtError });
			try {
				const details = new Promise<string>(() => {});
				await act(() => root.render(WaitingCatchHost, { api, phase, error, details }));
				expect(visibleText(container)).toBe('content|ready');
				await act(() => flushSync(() => api.fail()));
				expect(visibleText(container)).toBe('outer loading');
				expect(onCaughtError.mock.calls).toEqual(late ? [] : errors);
				await act(() => api.remove());
				expect(visibleText(container)).toBe(late ? 'outer caught:cleanup-boom' : 'removed');
				expect(onCaughtError.mock.calls).toEqual(errors);
				expect(onUncaughtError).not.toHaveBeenCalled();
			} finally {
				root.unmount();
			}
		},
	);

	it('reports the error of a passive cleanup if the root goes while its @catch waits', async () => {
		const error = new Error('cleanup-boom');
		const api = { fail() {}, remove() {} };
		const onCaughtError = vi.fn();
		const onUncaughtError = vi.fn();
		const root = createRoot(container, { onCaughtError, onUncaughtError });
		const details = new Promise<string>(() => {});
		await act(() => root.render(WaitingCatchHost, { api, phase: 'passive', error, details }));
		await act(() => flushSync(() => api.fail()));
		expect(visibleText(container)).toBe('outer loading');
		await act(() => root.unmount());
		expect(onCaughtError.mock.calls).toEqual([[error]]);
		expect(onUncaughtError).not.toHaveBeenCalled();
	});

	it.each([
		['passive', false],
		['layout', false],
		['ref', false],
		['passive', true],
	] as const)(
		'reports the error of the part too if a %s cleanup replaces its waiting @catch (behind other content that loads: %s)',
		async (phase, loads) => {
			const error = new Error('cleanup-boom');
			const api = { fail() {}, remove() {}, hide() {} };
			const onCaughtError = vi.fn();
			const onUncaughtError = vi.fn();
			const root = createRoot(container, { onCaughtError, onUncaughtError });
			const data = Promise.withResolvers<string>();
			const details = Promise.withResolvers<string>();
			try {
				await act(() =>
					root.render(WaitingCatchHost, {
						api,
						phase,
						error,
						data: data.promise,
						details: details.promise,
					}),
				);
				if (loads) await act(() => flushSync(() => api.hide()));
				await act(() => flushSync(() => api.fail()));
				expect(visibleText(container)).toBe('outer loading');
				await act(() => data.resolve('data|'));
				await act(() => details.resolve('details'));
				expect(visibleText(container)).toBe(loads ? 'data|details' : 'details');
				const messages = onCaughtError.mock.calls.map(([caught]) => caught.message).sort();
				expect(messages).toEqual(['cleanup-boom', 'render-boom']);
				expect(onUncaughtError).not.toHaveBeenCalled();
			} finally {
				root.unmount();
			}
		},
	);

	// The page stays as it was until the @catch has its data, as in React. The @catch then shows the
	// error of the cleanup, so the one it replaces is logged.
	it('logs the first error once if the root waits for the @catch and there is no onCaughtError', async () => {
		const error = new Error('cleanup-boom');
		const api = { fail() {}, remove() {}, hide() {} };
		const data = Promise.withResolvers<string>();
		const details = Promise.withResolvers<string>();
		const root = createRoot(container);
		try {
			await act(() =>
				root.render(RootWaitsForCatchHost, {
					api,
					phase: 'passive',
					error,
					data: data.promise,
					details: details.promise,
				}),
			);
			await act(() => flushSync(() => api.hide()));
			expect(visibleText(container)).toBe('parts loading');
			await act(async () => startTransition(() => api.fail()));
			expect(visibleText(container)).toBe('parts loading');
			await act(() => data.resolve('data'));
			expect(visibleText(container)).toBe('content|ready|data');
			await act(() => details.resolve('details'));
			expect(visibleText(container)).toBe('details');
			expect(errSpy.mock.calls).toEqual([[new Error('render-boom')]]);
		} finally {
			root.unmount();
		}
	});

	describe('a cleanup that fails in a commit with other updates', () => {
		const runs = {
			update: (change: () => void) => change(),
			flushSync: (change: () => void) => flushSync(change),
			transition: (change: () => void) => startTransition(change),
		};

		async function mountBetweenSections(
			ownPending: boolean,
			details: Record<string, Promise<string> | undefined>,
			restError?: Error,
			lateError?: Error,
			area?: () => Promise<string>[],
		) {
			const api = { fail() {}, remove() {}, before(_: number) {}, after(_: number) {} };
			const onCommit = vi.fn();
			const onCaughtError = vi.fn();
			const onUncaughtError = vi.fn();
			const error = new Error('cleanup-boom');
			const root = createRoot(container, { onCaughtError, onUncaughtError });
			await act(() =>
				root.render(FailsBetweenSectionsHost, {
					api,
					error,
					restError,
					lateError,
					ownPending,
					details,
					area,
					onCommit,
				}),
			);
			onCommit.mockClear();
			const between = () => visibleText(container.querySelector('div')!);
			const sections = () =>
				[...container.querySelectorAll('section')].map((section) => [
					section.querySelector('b')!.textContent,
					section.querySelectorAll('li').length,
					section.querySelector('input')!.value,
					section.querySelector('i') !== null,
				]);
			/** Both sections have the update, with their refs and effects, and take the next one. */
			async function expectBothSections() {
				expect(sections()).toEqual(Array(2).fill(['1', 1, '1', true]));
				expect(onCommit.mock.calls.map(([entry]) => entry).sort()).toEqual(
					['after', 'before'].flatMap((side) => [
						side + ' effect 1',
						side + ' layout 1',
						side + ' ref',
					]),
				);
				await act(() => {
					api.before(2);
					api.after(2);
				});
				expect(sections()).toEqual(Array(2).fill(['2', 2, '2', false]));
			}
			return { root, api, between, expectBothSections, onCaughtError, onUncaughtError };
		}

		const cases = (['update', 'flushSync', 'transition'] as const).flatMap((by) =>
			[false, true].flatMap((ownPending) =>
				[false, true].flatMap((firstWaits) =>
					[false, true].map((secondWaits) => ({ by, ownPending, firstWaits, secondWaits })),
				),
			),
		);

		it.each(
			(['update', 'flushSync', 'transition'] as const).flatMap((by) => [
				{ by, change: 'remove', errors: ['cleanup-boom'] } as const,
				{ by, change: 'fail', errors: ['render-boom', 'cleanup-boom'] } as const,
			]),
		)('calls onCaughtError once all updates are on the page (by $by, $change)', async (c) => {
			const page = await mountBetweenSections(false, {});
			try {
				const calls: string[][] = [];
				page.onCaughtError.mockImplementation((error) =>
					calls.push([error.message, container.innerHTML]),
				);
				await act(() =>
					runs[c.by](() => {
						page.api.before(1);
						page.api[c.change]();
						page.api.after(1);
					}),
				);
				expect(page.between()).toBe('cleanup-boom at once');
				expect(calls).toEqual(c.errors.map((message) => [message, container.innerHTML]));
			} finally {
				page.root.unmount();
			}
		});

		it.each(cases)(
			'keeps the message and the updates (by $by, own @pending $ownPending, first message waits $firstWaits, second one waits $secondWaits)',
			async ({ by, ownPending, firstWaits, secondWaits }) => {
				const first = Promise.withResolvers<string>();
				const page = await mountBetweenSections(ownPending, {
					'render-boom': firstWaits ? first.promise : undefined,
					'cleanup-boom': secondWaits ? new Promise<string>(() => {}) : undefined,
				});
				try {
					expect(page.between()).toBe('content|ready');
					await act(() =>
						runs[by](() => {
							page.api.before(1);
							page.api.fail();
							page.api.after(1);
						}),
					);
					await act(() => first.resolve('details'));
					const message = secondWaits
						? 'render-boom ' + (firstWaits ? 'details' : 'at once')
						: 'cleanup-boom at once';
					expect(page.between()).toBe(message);
					await page.expectBothSections();
					expect(page.between()).toBe(message);
					const reported = page.onCaughtError.mock.calls.map(([caught]) => caught.message);
					expect(reported.sort()).toEqual(['cleanup-boom', 'render-boom']);
					expect(page.onUncaughtError).not.toHaveBeenCalled();
				} finally {
					page.root.unmount();
				}
			},
		);

		it.each(['update', 'flushSync', 'transition'] as const)(
			'keeps the updates when it only removes the content (by %s)',
			async (by) => {
				const page = await mountBetweenSections(false, {
					'cleanup-boom': new Promise<string>(() => {}),
				});
				try {
					await act(() =>
						runs[by](() => {
							page.api.before(1);
							page.api.remove();
							page.api.after(1);
						}),
					);
					expect(page.between()).toBe('removed');
					await page.expectBothSections();
					const reported = page.onCaughtError.mock.calls.map(([caught]) => caught.message);
					expect(reported).toEqual(['cleanup-boom']);
				} finally {
					page.root.unmount();
				}
			},
		);

		// The @catch of the first cleanup commits inside the commit that updates the sections.
		it.each(['update', 'flushSync', 'transition'] as const)(
			'keeps them if the @catch removes content whose cleanup fails too (by %s)',
			async (by) => {
				const page = await mountBetweenSections(
					false,
					{ 'rest-boom': new Promise(() => {}) },
					new Error('rest-boom'),
				);
				try {
					await act(() =>
						runs[by](() => {
							page.api.before(1);
							page.api.remove();
							page.api.after(1);
						}),
					);
					expect(page.between()).toBe('cleanup-boom at once');
					await page.expectBothSections();
				} finally {
					page.root.unmount();
				}
			},
		);

		it.each(
			(['update', 'flushSync', 'transition'] as const).flatMap((by) => [
				{ by, fails: 'one cleanup', twice: false, content: 'removed' },
				{ by, fails: 'a second cleanup', twice: true, content: 'failed' },
			]),
		)(
			'attaches refs and updates events too if the page reads a signal ($fails fails, by $by)',
			async ({ by, twice, content }) => {
				const api = { set(_: number) {}, seen: () => -1 };
				const onRef = vi.fn();
				const root = createRoot(container, { onCaughtError: () => {} });
				try {
					const details = new Promise<string>(() => {});
					await act(() => root.render(SignalCommitHost, { api, onRef, twice, details }));
					await act(() => runs[by](() => api.set(1)));
					expect(container.textContent).toBe('labelpartevent' + content);
					expect(onRef.mock.calls).toEqual([['+0'], ['-0'], ['+1']]);
					expect(api.seen()).toBe(1);
				} finally {
					root.unmount();
				}
			},
		);

		// The root waits for the @catch, so the page shows what was there until then.
		it.each(
			(['update', 'flushSync', 'transition'] as const).flatMap((by) => [
				{ by, change: 'remove', until: 'removed' } as const,
				{ by, change: 'fail', until: 'render-boom at once' } as const,
			]),
		)(
			'shows the message of a cleanup once its data is there (by $by, $change)',
			async ({ by, change, until }) => {
				const details = Promise.withResolvers<string>();
				const page = await mountBetweenSections(false, { 'cleanup-boom': details.promise });
				try {
					await act(() =>
						runs[by](() => {
							page.api.before(1);
							page.api[change]();
							page.api.after(1);
						}),
					);
					expect(page.between()).toBe(until);
					await act(() => details.resolve('details'));
					expect(page.between()).toBe('cleanup-boom details');
					await page.expectBothSections();
					expect(page.between()).toBe('cleanup-boom details');
					const reported = page.onCaughtError.mock.calls.map(([caught]) => caught.message);
					expect(reported).toEqual(
						change === 'fail' ? ['render-boom', 'cleanup-boom'] : ['cleanup-boom'],
					);
					expect(page.onUncaughtError).not.toHaveBeenCalled();
				} finally {
					page.root.unmount();
				}
			},
		);

		it.each(['first', 'second'])(
			'shows the message of the last cleanup if the data of the %s one is there first',
			async (order) => {
				const first = Promise.withResolvers<string>();
				const second = Promise.withResolvers<string>();
				const page = await mountBetweenSections(
					false,
					{ 'cleanup-boom': first.promise, 'late-boom': second.promise },
					undefined,
					new Error('late-boom'),
				);
				try {
					await act(() => page.api.remove());
					expect(page.between()).toBe('removed');
					const data = order === 'first' ? [first, second] : [second, first];
					await act(() => data[0].resolve('details'));
					await act(() => data[1].resolve('details'));
					expect(page.between()).toBe('late-boom details');
				} finally {
					page.root.unmount();
				}
			},
		);

		it('shows the message of a cleanup if its data comes in two steps', async () => {
			const first = Promise.withResolvers<string>();
			const second = Promise.withResolvers<string>();
			const page = await mountBetweenSections(false, {
				'cleanup-boom': first.promise,
				first: second.promise,
			});
			try {
				await act(() => page.api.remove());
				await act(() => first.resolve('first'));
				expect(page.between()).toBe('removed');
				await act(() => second.resolve('second'));
				expect(page.between()).toBe('cleanup-boom first second');
			} finally {
				page.root.unmount();
			}
		});

		it.each([
			['waits for a new request in use()', 2],
			['throws the promise of a new request', 11],
		])('gives up if the @catch %s in every render', async (way, most) => {
			const requests: PromiseWithResolvers<string>[] = [];
			const page = await mountBetweenSections(false, {
				get 'cleanup-boom'() {
					const { promise } = (requests[requests.length] = Promise.withResolvers<string>());
					if (way.startsWith('throws')) throw promise;
					return promise;
				},
			});
			try {
				await act(() => {
					page.api.before(1);
					page.api.remove();
					page.api.after(1);
				});
				let answered = 0;
				while (answered < requests.length && answered < 100) {
					const { resolve } = requests[answered++];
					await act(() => resolve('details'));
				}
				expect(answered).toBe(most);
				expect(page.between()).toBe('removed');
				await page.expectBothSections();
				expect(page.onCaughtError).toHaveBeenCalledTimes(1);
			} finally {
				page.root.unmount();
			}
		});

		// A thrown promise doesn't tell whether the @catch gets any further.
		it.each([
			[10, 'cleanup-boom at once'],
			[11, 'removed'],
		])(
			'waits for ten promises that the @catch throws in a row, not more (%i)',
			async (count, shown) => {
				const requests = Array.from({ length: count }, () => Promise.withResolvers<void>());
				let answered = 0;
				const page = await mountBetweenSections(false, {
					get 'cleanup-boom'() {
						if (answered < count) throw requests[answered].promise;
						return undefined;
					},
				});
				try {
					await act(() => page.api.remove());
					for (const { resolve } of requests) {
						expect(page.between()).toBe('removed');
						answered++;
						await act(() => resolve());
					}
					expect(page.between()).toBe(shown);
				} finally {
					page.root.unmount();
				}
			},
		);

		it('waits for the next promise of a @catch in which another area loads', async () => {
			const requests = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			const ofArea = Promise.withResolvers<string>();
			let answered = 0;
			const page = await mountBetweenSections(
				false,
				{
					get 'cleanup-boom'() {
						if (answered < 2) throw requests[answered].promise;
						return undefined;
					},
				},
				undefined,
				undefined,
				() => [ofArea.promise],
			);
			try {
				await act(() => page.api.remove());
				for (const { resolve } of requests) {
					expect(page.between()).toBe('removed');
					answered++;
					await act(() => resolve());
				}
				expect(page.between()).toBe('loadingcleanup-boom at once');
				await act(() => ofArea.resolve('area'));
				expect(page.between()).toBe('areacleanup-boom at once');
			} finally {
				page.root.unmount();
			}
		});

		it('waits for the next step of a @catch in which another area needs less than before', async () => {
			const first = Promise.withResolvers<string>();
			const second = Promise.withResolvers<string>();
			const ofArea = Promise.withResolvers<string>();
			const ready = ['a', 'b', 'c'].map((value) =>
				Object.assign(Promise.resolve(value), { status: 'fulfilled', value }),
			);
			let steps = 0;
			const page = await mountBetweenSections(
				false,
				{ 'cleanup-boom': first.promise, first: second.promise },
				undefined,
				undefined,
				() => (steps === 0 ? [...ready, ofArea.promise] : [ofArea.promise]),
			);
			try {
				await act(() => page.api.remove());
				steps++;
				await act(() => first.resolve('first'));
				expect(page.between()).toBe('removed');
				await act(() => second.resolve('second'));
				expect(page.between()).toBe('loadingcleanup-boom first second');
			} finally {
				page.root.unmount();
			}
		});

		it('shows no message of a cleanup after a reset', async () => {
			const details = Promise.withResolvers<string>();
			const page = await mountBetweenSections(false, { 'cleanup-boom': details.promise });
			try {
				await act(() => page.api.remove());
				await act(() => page.api.reset!());
				await act(() => details.resolve('details'));
				expect(page.between()).toBe('removed');
				expect(page.onCaughtError).toHaveBeenCalledTimes(1);
			} finally {
				page.root.unmount();
			}
		});

		// The cleanup fails as the update commits, so after both calls.
		it.each([
			['before', ['reset', 'remove']],
			['after', ['remove', 'reset']],
		] as const)(
			'shows it if the reset comes %s the change in the same update',
			async (_, calls) => {
				const details = Promise.withResolvers<string>();
				const page = await mountBetweenSections(false, { 'cleanup-boom': details.promise });
				try {
					await act(() => page.api.fail());
					expect(page.between()).toBe('render-boom at once');
					await act(() => page.api.reset!());
					await act(() => calls.forEach((call) => page.api[call]!()));
					expect(page.between()).toBe('removed');
					await act(() => details.resolve('details'));
					expect(page.between()).toBe('cleanup-boom details');
				} finally {
					page.root.unmount();
				}
			},
		);

		it('shows no message of a cleanup after the root has left', async () => {
			const details = Promise.withResolvers<string>();
			const page = await mountBetweenSections(false, { 'cleanup-boom': details.promise });
			await act(() => page.api.remove());
			page.root.unmount();
			await act(() => details.resolve('details'));
			expect(container.textContent).toBe('');
			expect(page.onCaughtError).toHaveBeenCalledTimes(1);
		});
	});

	it.each(['passive', 'layout', 'ref'] as const)(
		'does not render a failed @catch again for the error of a %s cleanup',
		async (phase) => {
			const api = { fail() {}, remove() {} };
			const error = new Error('cleanup-boom');
			const onCatchRender = vi.fn();
			const onUncaughtError = vi.fn();
			const root = createRoot(container, { onUncaughtError });
			try {
				await act(() => root.render(FailingCatchHost, { api, phase, error, onCatchRender }));
				expect(visibleText(container)).toBe('beside|content|ready');
				await act(() => flushSync(() => api.fail()));
				expect(onCatchRender).toHaveBeenCalledTimes(1);
				expect(onUncaughtError.mock.calls).toEqual([[error]]);
			} finally {
				root.unmount();
			}
		},
	);

	it('onUncaughtError consumes a ref-cleanup throw during root unmount', async () => {
		const onUncaughtError = vi.fn();
		const root = createRoot(container, { onUncaughtError });
		await act(() => root.render(RefCleanupHost, {}));
		errSpy.mockClear();
		await act(() => root.unmount());
		expect(onUncaughtError).toHaveBeenCalledTimes(1);
		expect((onUncaughtError.mock.calls[0][0] as Error).message).toBe('ref-boom');
		expect(errSpy).not.toHaveBeenCalled();
	});

	it('onUncaughtError consumes a cleanup throw from a Provider children-dialect flip', async () => {
		// A Provider whose `children` prop flips between a value (element) and a
		// function tears the outgoing dialect down MID-RENDER through its own
		// teardown bracket — that path must thread the owner exactly like a
		// normal unmount.
		const onUncaughtError = vi.fn();
		const root = createRoot(container, { onUncaughtError });
		const Ctx = createContext(0);
		const App = (props: any) =>
			createElement(Ctx as any, {
				value: 1,
				children: props.fn ? () => null : createElement(CleanupThrower as any, {}),
			});
		await act(() => root.render(App as any, { fn: false }));
		expect(container.textContent).toBe('ct');
		errSpy.mockClear();
		await act(() => root.render(App as any, { fn: true }));
		expect(onUncaughtError).toHaveBeenCalledTimes(1);
		expect((onUncaughtError.mock.calls[0][0] as Error).message).toBe('cleanup-boom');
		expect(errSpy).not.toHaveBeenCalled();
		root.unmount();
	});

	it('control: teardown throws without the options keep console.error', async () => {
		const root = createRoot(container);
		await act(() => root.render(CleanupHost, {}));
		errSpy.mockClear();
		await act(() => root.unmount());
		expect(errSpy).toHaveBeenCalled();
		expect((errSpy.mock.calls[0][0] as Error).message).toBe('cleanup-boom');
	});

	// ── Controls: roots WITHOUT the options keep the existing contract ──────────

	it('control: without onUncaughtError the flush rethrows and the tree unmounts', async () => {
		const root = createRoot(container);
		await act(() => root.render(UncaughtHost, {}));
		expect(() => flushSync(() => triggerRenderThrow())).toThrow('render-boom');
		expect(container.textContent).toBe('');
	});

	it('control: without onUncaughtError an unclaimed effect error console.errors', async () => {
		const root = createRoot(container);
		await act(() => root.render(UncaughtEffectHost, {}));
		errSpy.mockClear();
		await act(() => triggerEffectThrow());
		expect(errSpy).toHaveBeenCalled();
		expect((errSpy.mock.calls[0][0] as Error).message).toBe('effect-boom');
		root.unmount();
	});
});
