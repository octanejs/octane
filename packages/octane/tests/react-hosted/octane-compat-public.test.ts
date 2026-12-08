/**
 * Phase 1 — the public `octane/react` client shell, exercised exactly as a
 * consumer would: `import { OctaneCompat } from 'octane/react'` with plain
 * React elements as children (no test-only branding or controller hooks; the
 * Phase 0 spike suites keep the protocol-level introspection).
 *
 * Contract under test: one-component authoring shape, transported-child
 * consumption with dev validation, layout-phase publish with the §10
 * unchanged-parent-rerender bail, ref pass-through, useId stability, root
 * suspension/error escape to real React boundaries, StrictMode/hide/unmount
 * discrimination, and exact-once teardown via `reportError` fault routing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { flushSync as reactFlushSync } from 'react-dom';
import { OctaneCompat } from 'octane/react';
import { flushSync as octaneFlushSync } from '../../src/index.js';
import { act as octaneAct, createLog, flushEffects, mount } from '../_helpers.js';
import { h, mountReactHost, reactAct, SpikeErrorBoundary } from './_react-host.js';
import {
	ActivityIsland,
	ArrayRefIsland,
	BadgeIsland,
	CleanupThrowIsland,
	GreetingIsland,
	HiddenContextIsland,
	HiddenLabelIsland,
	InsertionEffectIsland,
	LocallyGuardedIsland,
	NotifyIsland,
	RefIsland,
	RenderLogIsland,
	PendingFaultIsland,
	QueuedRefIsland,
	RetainedStyleIsland,
	StatefulSuspendingIsland,
	SuspendingEffectIsland,
	SuspendingIsland,
	ThrowingIsland,
	UseIdIsland,
	VisibilityProbeIsland,
} from './_fixtures/islands.tsrx';

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((done, fail) => {
		resolve = done;
		reject = fail;
	});
	return { promise, resolve, reject };
}

describe('octane/react — mount, update, unmount', () => {
	it('hosts a compiled island with live Octane state and events', async () => {
		const log = createLog();
		const mounted = await mountReactHost(
			h(
				'main',
				null,
				h(OctaneCompat, null, h(GreetingIsland as any, { name: 'world', log: log.push })),
			),
		);
		const host = mounted.host();
		expect(host.parentElement?.tagName).toBe('MAIN');
		expect(host.querySelector('.greeting')?.textContent).toBe('Hello world');
		expect(log.drain()).toEqual(['island-layout:world']);

		const button = host.querySelector('.count') as HTMLElement;
		await reactAct(async () => button.click());
		expect(button.textContent).toBe('count:1');

		await mounted.unmount();
		expect(log.drain()).toEqual(['island-cleanup:world']);
		expect(document.querySelector('[data-octane-compat]')).toBeNull();
	});

	// #2305: like ReactCompat's host, the island host adds no layout box, so the
	// island's root element is the parent's flex or grid item.
	it('styles the host display: contents across renders', async () => {
		function App(props: { name: string }) {
			return h(OctaneCompat, null, h(GreetingIsland as any, { name: props.name }));
		}
		const mounted = await mountReactHost(h(App, { name: 'a' }));
		try {
			const host = mounted.host();
			expect(host.style.display).toBe('contents');
			await mounted.render(h(App, { name: 'b' }));
			expect(mounted.host()).toBe(host);
			expect(host.style.display).toBe('contents');
		} finally {
			await mounted.unmount();
		}
	});

	it('publishes committed prop changes and preserves island state', async () => {
		function App(props: { name: string }) {
			return h(OctaneCompat, null, h(GreetingIsland as any, { name: props.name }));
		}
		const mounted = await mountReactHost(h(App, { name: 'one' }));
		const button = mounted.host().querySelector('.count') as HTMLElement;
		await reactAct(async () => button.click());
		expect(button.textContent).toBe('count:1');

		await mounted.render(h(App, { name: 'two' }));
		expect(mounted.host().querySelector('.greeting')?.textContent).toBe('Hello two');
		// Same island identity: the counter's Octane state survived the update.
		expect(mounted.host().querySelector('.count')?.textContent).toBe('count:1');
		await mounted.unmount();
	});

	it('skips the Octane update when a parent re-render changes nothing (§10 republish policy)', async () => {
		const log = createLog();
		let rerenderParent!: () => void;
		function App() {
			const [, bump] = React.useReducer((count: number) => count + 1, 0);
			rerenderParent = bump;
			// The transported element is recreated on every parent render, but its
			// type and shallow props are unchanged — the controller must bail
			// instead of synchronously re-rendering N islands per parent update.
			return h(OctaneCompat, null, h(RenderLogIsland as any, { label: 'fixed', log: log.push }));
		}
		const mounted = await mountReactHost(h(App));
		expect(log.drain()).toEqual(['render:fixed']);

		await reactAct(async () => rerenderParent());
		await reactAct(async () => rerenderParent());
		expect(log.drain()).toEqual([]);
		expect(mounted.host().querySelector('.render-log')?.textContent).toBe('label:fixed');

		await mounted.unmount();
	});

	it('treats the transported child key as island identity', async () => {
		// The transport is { type, props, key } (§3/§10): a key-only change must
		// replace the island (fresh state), not bail as an unchanged re-render —
		// matching what React key semantics promise the author.
		const log = createLog();
		function App(props: { islandKey: string }) {
			return h(
				OctaneCompat,
				null,
				h(GreetingIsland as any, { key: props.islandKey, name: 'keyed', log: log.push }),
			);
		}
		const mounted = await mountReactHost(h(App, { islandKey: 'a' }));
		const button = () => mounted.host().querySelector('.count') as HTMLElement;
		await reactAct(async () => button().click());
		expect(button().textContent).toBe('count:1');
		log.clear();

		// Key change, identical type + props: remount with fresh state.
		await mounted.render(h(App, { islandKey: 'b' }));
		expect(button().textContent).toBe('count:0');
		expect(log.drain()).toEqual(['island-cleanup:keyed', 'island-layout:keyed']);

		// Stable key: parent re-renders still bail (state preserved).
		await reactAct(async () => button().click());
		await mounted.render(h(App, { islandKey: 'b' }));
		expect(button().textContent).toBe('count:1');
		expect(log.drain()).toEqual([]);

		await mounted.unmount();
	});

	it('remounts the island when the transported child type changes', async () => {
		const log = createLog();
		const mounted = await mountReactHost(
			h(OctaneCompat, null, h(GreetingIsland as any, { name: 'swap', log: log.push })),
		);
		log.clear();
		await mounted.render(h(OctaneCompat, null, h(BadgeIsland as any, { label: 'fresh' })));
		expect(mounted.host().querySelector('.greeting')).toBeNull();
		expect(mounted.host().querySelector('.badge')?.textContent).toBe('badge:fresh');
		expect(log.drain()).toEqual(['island-cleanup:swap']);
		await mounted.unmount();
	});

	it('supports an Octane layout effect calling a React state setter during the hosted flush', async () => {
		function Parent() {
			const [ready, setReady] = React.useState('waiting');
			return h(
				'div',
				null,
				h('span', { className: 'ready' }, ready),
				h(OctaneCompat, null, h(NotifyIsland as any, { onReady: setReady })),
			);
		}
		const mounted = await mountReactHost(h(Parent));
		expect(mounted.container.querySelector('.ready')?.textContent).toBe('island-ready');
		await mounted.unmount();
	});

	it('passes the child ref through as an ordinary Octane ref prop', async () => {
		const refTargets: (Element | null)[] = [];
		const mounted = await mountReactHost(
			h(
				OctaneCompat,
				null,
				h(RefIsland as any, { ref: (element: Element | null) => refTargets.push(element) }),
			),
		);
		expect(refTargets).toHaveLength(1);
		expect(refTargets[0]).toBe(mounted.host().querySelector('.ref-island'));
		await mounted.unmount();
		expect(refTargets).toEqual([expect.any(Element), null]);
	});

	it('gives each island a distinct, republish-stable Octane useId space', async () => {
		function App(props: { epoch: number }) {
			return h(
				'div',
				null,
				h('span', { className: 'epoch' }, String(props.epoch)),
				h(OctaneCompat, { key: 'a' } as any, h(UseIdIsland as any)),
				h(OctaneCompat, { key: 'b' } as any, h(UseIdIsland as any)),
			);
		}
		const mounted = await mountReactHost(h(App, { epoch: 0 }));
		const idsOf = () =>
			[...mounted.container.querySelectorAll('.use-id')].map((node) =>
				node.getAttribute('data-oid'),
			);
		const initial = idsOf();
		expect(initial).toHaveLength(2);
		expect(initial[0]).not.toBe(initial[1]);

		// Identifier stability across a parent re-render/republish: the hosted
		// root (and its id state) is reused, never recreated. (Server/client
		// prefix PARITY is the Phase 4 SSR contract.)
		await mounted.render(h(App, { epoch: 1 }));
		expect(mounted.container.querySelector('.epoch')?.textContent).toBe('1');
		expect(idsOf()).toEqual(initial);
		await mounted.unmount();
	});
});

describe('octane/react — component/props authoring form', () => {
	it('hosts an island through component/props with live state, events, and prop updates', async () => {
		const log = createLog();
		function App(props: { name: string }) {
			return h(OctaneCompat, {
				component: GreetingIsland,
				props: { name: props.name, log: log.push },
			} as any);
		}
		const mounted = await mountReactHost(h(App, { name: 'one' }));
		expect(mounted.host().querySelector('.greeting')?.textContent).toBe('Hello one');
		expect(log.drain()).toEqual(['island-layout:one']);
		const button = () => mounted.host().querySelector('.count') as HTMLElement;
		await reactAct(async () => button().click());
		expect(button().textContent).toBe('count:1');

		// A committed prop change publishes into the SAME island: content moves,
		// Octane state survives.
		await mounted.render(h(App, { name: 'two' }));
		expect(mounted.host().querySelector('.greeting')?.textContent).toBe('Hello two');
		expect(button().textContent).toBe('count:1');
		expect(log.drain()).toEqual(['island-cleanup:one', 'island-layout:two']);

		await mounted.unmount();
		expect(log.drain()).toEqual(['island-cleanup:two']);
		expect(document.querySelector('[data-octane-compat]')).toBeNull();
	});

	it('bails the island update when a parent re-render leaves component/props unchanged (§10)', async () => {
		const log = createLog();
		let rerenderParent!: () => void;
		function App() {
			const [, bump] = React.useReducer((count: number) => count + 1, 0);
			rerenderParent = bump;
			// A fresh `props` object literal per parent render with unchanged
			// shallow contents must bail exactly like the children form's
			// recreated element.
			return h(OctaneCompat, {
				component: RenderLogIsland,
				props: { label: 'fixed', log: log.push },
			} as any);
		}
		const mounted = await mountReactHost(h(App));
		expect(log.drain()).toEqual(['render:fixed']);

		await reactAct(async () => rerenderParent());
		await reactAct(async () => rerenderParent());
		expect(log.drain()).toEqual([]);
		expect(mounted.host().querySelector('.render-log')?.textContent).toBe('label:fixed');
		await mounted.unmount();
	});

	it('uses the wrapper key as island identity and supports omitting props entirely', async () => {
		// The component form has no inner element to key: island identity is the
		// React key on <OctaneCompat> itself (a key bump remounts the wrapper and
		// therefore the island, with fresh state).
		function App(props: { islandKey: string }) {
			return h(
				'div',
				null,
				h(OctaneCompat, {
					key: props.islandKey,
					component: GreetingIsland,
					props: { name: 'keyed' },
				} as any),
				// Omitted `props`: a props-less island renders with the stable
				// empty transport and stays bail-stable across parent renders.
				h(OctaneCompat, { key: 'ids', component: UseIdIsland } as any),
			);
		}
		const mounted = await mountReactHost(h(App, { islandKey: 'a' }));
		const button = () => mounted.container.querySelector('.count') as HTMLElement;
		await reactAct(async () => button().click());
		expect(button().textContent).toBe('count:1');
		const initialId = mounted.container.querySelector('.use-id')?.getAttribute('data-oid');
		expect(initialId).toBeTruthy();

		await mounted.render(h(App, { islandKey: 'b' }));
		// Keyed island: replaced with fresh state. Unkeyed-props island: stable.
		expect(button().textContent).toBe('count:0');
		expect(mounted.container.querySelector('.use-id')?.getAttribute('data-oid')).toBe(initialId);
		await mounted.unmount();
	});

	it('is the same transport as the children form: switching forms preserves the island', async () => {
		// Both forms resolve to one { type, props, key } transport, so a parent
		// that switches authoring forms with identical component + props must
		// bail (island state preserved), not remount.
		function childrenForm() {
			return h(OctaneCompat, null, h(GreetingIsland as any, { name: 'same' }));
		}
		function componentForm() {
			return h(OctaneCompat, { component: GreetingIsland, props: { name: 'same' } } as any);
		}
		const mounted = await mountReactHost(childrenForm());
		const button = () => mounted.host().querySelector('.count') as HTMLElement;
		await reactAct(async () => button().click());
		expect(button().textContent).toBe('count:1');

		await mounted.render(componentForm());
		expect(button().textContent).toBe('count:1');
		await mounted.render(childrenForm());
		expect(button().textContent).toBe('count:1');
		await mounted.unmount();
	});
});

describe('octane/react — dev validation of the transported child (§3)', () => {
	let quietConsoleError: ReturnType<typeof vi.spyOn>;
	beforeEach(() => {
		quietConsoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
	});
	afterEach(() => quietConsoleError.mockRestore());

	async function rejectionMessage(children: React.ReactNode): Promise<string> {
		let caught: unknown = null;
		const mounted = await mountReactHost(
			h(
				SpikeErrorBoundary,
				{
					fallback: (error: unknown) => {
						caught = error;
						return h('p', { className: 'rejected' }, 'rejected');
					},
				} as any,
				h(OctaneCompat, null, children),
			),
		);
		expect(mounted.container.querySelector('.rejected')).not.toBeNull();
		await mounted.unmount();
		return (caught as Error).message;
	}

	it('rejects host elements, Fragments, plain renderables, and multiple children', async () => {
		expect(await rejectionMessage(h('div', null, 'raw'))).toMatch(/DOM element <div>/);
		expect(await rejectionMessage(h(React.Fragment, null, h('p')))).toMatch(/Fragment/);
		expect(await rejectionMessage('text child')).toMatch(/plain renderable/);
		expect(
			await rejectionMessage([
				h(BadgeIsland as any, { label: 'a', key: 'a' }),
				h(BadgeIsland as any, { label: 'b', key: 'b' }),
			]),
		).toMatch(/exactly one Octane component element/);
	});

	it('rejects React-only element types: memo/forwardRef wrappers and class components', async () => {
		const Memoized = React.memo(function Memoized() {
			return h('p', null, 'memo');
		});
		expect(await rejectionMessage(h(Memoized))).toMatch(/exotic React element/);

		class ClassComponent extends React.Component {
			render(): React.ReactNode {
				return h('p', null, 'class');
			}
		}
		expect(await rejectionMessage(h(ClassComponent))).toMatch(/class components are React-only/);
	});

	it('rejects component-form misuse: mixed forms, non-function values, class components', async () => {
		async function componentRejection(props: Record<string, unknown>): Promise<string> {
			let caught: unknown = null;
			const mounted = await mountReactHost(
				h(
					SpikeErrorBoundary,
					{
						fallback: (error: unknown) => {
							caught = error;
							return h('p', { className: 'rejected' }, 'rejected');
						},
					} as any,
					h(OctaneCompat, props as any),
				),
			);
			expect(mounted.container.querySelector('.rejected')).not.toBeNull();
			await mounted.unmount();
			return (caught as Error).message;
		}

		expect(
			await componentRejection({
				component: BadgeIsland,
				props: { label: 'x' },
				children: h(BadgeIsland as any, { label: 'y' }),
			}),
		).toMatch(/either a `component` prop or one element child, not both/);
		expect(await componentRejection({ component: 42 })).toMatch(
			/`component` must be a compiled Octane component function/,
		);
		class ClassIsland extends React.Component {
			render(): React.ReactNode {
				return h('p', null, 'class');
			}
		}
		expect(await componentRejection({ component: ClassIsland })).toMatch(
			/class components are React-only/,
		);
	});
});

describe('octane/react — suspension and error escape to React boundaries', () => {
	it('escapes an unhandled island suspension to the nearest React Suspense boundary', async () => {
		const resource = deferred<string>();
		const mounted = await mountReactHost(
			h(
				React.Suspense,
				{ fallback: h('p', { className: 'react-fallback' }, 'react pending') },
				h(OctaneCompat, null, h(SuspendingIsland as any, { resource: resource.promise })),
			),
		);
		expect(mounted.container.querySelector('.react-fallback')).not.toBeNull();

		await reactAct(async () => {
			resource.resolve('data');
			await resource.promise;
		});
		expect(mounted.container.querySelector('.react-fallback')).toBeNull();
		expect(mounted.host().querySelector('.resolved')?.textContent).toBe('value:data');
		await mounted.unmount();
	});

	it('lets a local Octane boundary win without involving React', async () => {
		const resource = deferred<string>();
		const mounted = await mountReactHost(
			h(
				React.Suspense,
				{ fallback: h('p', { className: 'react-fallback' }, 'react pending') },
				h(OctaneCompat, null, h(LocallyGuardedIsland as any, { resource: resource.promise })),
			),
		);
		expect(mounted.container.querySelector('.react-fallback')).toBeNull();
		expect(mounted.host().querySelector('.local-pending')?.textContent).toBe('local pending');

		await reactAct(async () => {
			resource.resolve('inner');
			await resource.promise;
			octaneFlushSync(() => {});
		});
		expect(mounted.host().querySelector('.resolved')?.textContent).toBe('value:inner');
		await mounted.unmount();
	});

	it('throws an unhandled island error into the nearest React error boundary and recovers on reset', async () => {
		const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const boundaryRef = React.createRef<SpikeErrorBoundary>();
			function App(props: { fail: boolean }) {
				return h(
					SpikeErrorBoundary,
					{
						ref: boundaryRef,
						fallback: (error: unknown) =>
							h('p', { className: 'react-caught' }, `caught:${(error as Error).message}`),
					} as any,
					h(OctaneCompat, null, h(ThrowingIsland as any, { fail: props.fail })),
				);
			}
			const mounted = await mountReactHost(h(App, { fail: true }));
			expect(mounted.container.querySelector('.react-caught')?.textContent).toBe(
				'caught:island exploded',
			);

			// React ownership of reset: the boundary retry mounts a fresh wrapper,
			// which binds a fresh hosted root (§5 rule 9).
			await mounted.render(h(App, { fail: false }));
			await reactAct(async () => boundaryRef.current!.reset());
			expect(mounted.container.querySelector('.react-caught')).toBeNull();
			expect(mounted.host().querySelector('.ok')?.textContent).toBe('ok');
			await mounted.unmount();
		} finally {
			quiet.mockRestore();
		}
	});

	it('keeps a fault staged during a pending episode: the later settlement cannot reveal the island', async () => {
		// An island error routed while a suspension episode is pending supersedes
		// the episode (§7: errors outrank pending). Without that, the original
		// resource settling would retry, succeed, reset status to ready, and
		// resolve the relay — silently dropping the staged error and revealing
		// the island instead of surfacing it to the React error boundary.
		const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const ready = { status: 'fulfilled' as const, value: 'first', then() {} };
			const late = deferred<string>();
			let trigger!: () => void;
			const faults: string[] = [];
			function App(props: { resource: unknown }) {
				return h(
					SpikeErrorBoundary,
					{
						fallback: (error: unknown) =>
							h('p', { className: 'react-caught' }, `caught:${(error as Error).message}`),
					} as any,
					h(
						React.Suspense,
						{ fallback: h('p', { className: 'react-fallback' }, 'react pending') },
						h(
							OctaneCompat,
							null,
							h(PendingFaultIsland as any, {
								resource: props.resource,
								faults,
								arm: (fire: () => void) => {
									trigger = fire;
								},
							}),
						),
					),
				);
			}
			const mounted = await mountReactHost(h(App, { resource: ready }));
			expect(mounted.host().querySelector('.pf-resolved')?.textContent).toBe('value:first');

			// An update suspends: the committed root is retained, episode pending.
			await mounted.render(h(App, { resource: late.promise }));
			expect(mounted.container.querySelector('.react-fallback')).not.toBeNull();

			// An island-internal update faults while the episode is pending, and
			// the original resource settles in the SAME flush window — the retry
			// microtask runs before React processes the staged error. The retry
			// would succeed (the fault queue is empty by then), so without
			// error-supersedes-episode it resets the controller to ready and the
			// island reveals with 'value:too-good' instead of the error surfacing.
			faults.push('mid-episode fault');
			await reactAct(async () => {
				trigger();
				late.resolve('too-good');
				await late.promise;
			});
			expect(mounted.container.querySelector('.react-caught')?.textContent).toBe(
				'caught:mid-episode fault',
			);
			expect(document.querySelector('.pf-resolved')).toBeNull();
			await mounted.unmount();
		} finally {
			quiet.mockRestore();
		}
	});

	it('ignores a late settlement after the island unmounted while pending', async () => {
		const resource = deferred<string>();
		const mounted = await mountReactHost(
			h(
				React.Suspense,
				{ fallback: h('p', { className: 'react-fallback' }, 'react pending') },
				h(OctaneCompat, null, h(SuspendingIsland as any, { resource: resource.promise })),
			),
		);
		expect(mounted.container.querySelector('.react-fallback')).not.toBeNull();
		await mounted.unmount();

		await reactAct(async () => {
			resource.resolve('too late');
			await resource.promise;
		});
		expect(document.querySelector('[data-octane-compat]')).toBeNull();
		expect(document.querySelector('.resolved')).toBeNull();
	});

	it.each(['initial', 'update', 'layout'] as const)(
		'stops retrying when React deletes a pending island (%s)',
		async (mode) => {
			const resource = deferred<string>();
			const log = createLog();
			let unmount!: () => void;
			const rendered = (value: string) => log.push('rendered:' + value);
			const layout = (value: string) => {
				log.push('layout:' + value);
				if (mode === 'layout' && value === 'settled') unmount();
			};
			const passive = (value: string) => log.push('passive:' + value);
			const tree = (pending: PromiseLike<string>) =>
				h(
					React.Suspense,
					{ fallback: h('p', { className: 'react-fallback' }, 'react pending') },
					h(OctaneCompat<Parameters<typeof SuspendingEffectIsland>[0]>, {
						component: SuspendingEffectIsland,
						props: { resource: pending, rendered, layout, passive },
					}),
				);
			const mounted = await mountReactHost(
				tree(mode === 'update' ? Promise.resolve('first') : resource.promise),
			);
			unmount = () => mounted.reactRoot.unmount();
			try {
				if (mode === 'update') {
					expect(mounted.host().querySelector('.resolved')?.textContent).toBe('first');
					await mounted.render(tree(resource.promise));
				}
				expect(mounted.container.querySelector('.react-fallback')).not.toBeNull();
				log.clear();
				await reactAct(async () => {
					resource.resolve('settled');
					if (mode !== 'layout') unmount();
					await resource.promise;
				});
				expect(mounted.container.childNodes).toHaveLength(0);
				expect(log.drain()).toEqual(
					mode === 'layout' ? ['rendered:settled', 'layout:settled'] : [],
				);
			} finally {
				await mounted.unmount();
			}
		},
	);

	it.each([false, true])(
		'skips pending insertion setups after a hosted update deletes its host (detached %s)',
		async (detached) => {
			const log = createLog();
			let removeHost!: () => void;
			const mounted = await mountReactHost(
				h(OctaneCompat<Parameters<typeof InsertionEffectIsland>[0]>, {
					component: InsertionEffectIsland,
					props: {
						log: (message) => {
							log.push(message);
							if (message === 'first setup:1') removeHost();
						},
					},
				}),
				{ detached },
			);
			removeHost = () => {
				reactFlushSync(() => mounted.reactRoot.unmount());
				log.push('host children:' + mounted.container.childNodes.length);
			};
			try {
				expect(log.drain()).toEqual(['first setup:0', 'second setup:0']);
				const button = mounted.host().querySelector('button')!;
				await reactAct(() => octaneAct(() => button.click()));
				expect(log.drain()).toEqual([
					'first cleanup:0',
					'second cleanup:0',
					'first setup:1',
					'host children:0',
					'first cleanup:1',
				]);
			} finally {
				await mounted.unmount();
			}
		},
	);

	it.each([
		{ detached: false, throws: false },
		{ detached: true, throws: false },
		{ detached: false, throws: true },
	])(
		'skips a later ref after its React host is deleted ($detached, $throws)',
		async ({ detached, throws }) => {
			const log = createLog();
			let update!: (version: number) => void;
			const mounted = await mountReactHost(
				h(OctaneCompat<Parameters<typeof QueuedRefIsland>[0]>, {
					component: QueuedRefIsland,
					props: {
						register: (setVersion) => {
							update = setVersion;
						},
						record: (message) => {
							log.push(message);
							if (message === 'first attach:1') {
								reactFlushSync(() => mounted.reactRoot.unmount());
								log.push('host children:' + mounted.container.childNodes.length);
								if (throws) throw Error('first ref failed');
							}
						},
					},
				}),
				{ detached },
			);
			try {
				expect(log.drain().sort()).toEqual(['first attach:0', 'second attach:0']);
				await reactAct(() => octaneAct(() => update(1)));
				expect(log.drain()).toEqual([
					'first cleanup:0',
					'second cleanup:0',
					'first attach:1',
					'host children:0',
					throws ? 'first null:1' : 'first cleanup:1',
				]);
			} finally {
				await mounted.unmount();
			}
		},
	);

	it.each(['remove', 'suspend', 'abort'] as const)(
		'skips unpublished hosted refs while an independent native root stays live (%s)',
		async (mode) => {
			const log = createLog();
			let updateNative!: (version: number) => void;
			let updateHosted!: (version: number) => void;
			const native = mount(QueuedRefIsland, {
				register: (setVersion) => {
					updateNative = setVersion;
				},
				record: (message) => {
					log.push('native ' + message);
					if (message === 'first attach:1') {
						updateHosted(2);
						reactFlushSync(() => mounted.reactRoot.unmount());
						log.push('host children:' + mounted.container.childNodes.length);
					}
				},
			});
			const mounted = await mountReactHost(
				h(OctaneCompat<Parameters<typeof QueuedRefIsland>[0]>, {
					component: QueuedRefIsland,
					props: {
						mode,
						pending: deferred<void>().promise,
						register: (setVersion) => {
							updateHosted = setVersion;
						},
						record: (message) => log.push('hosted ' + message),
					},
				}),
			);
			try {
				expect(log.drain().sort()).toEqual([
					'hosted first attach:0',
					'hosted second attach:0',
					'native first attach:0',
					'native second attach:0',
				]);
				await reactAct(() =>
					octaneAct(() =>
						octaneFlushSync(() => {
							updateNative(1);
							updateHosted(1);
						}),
					),
				);
				expect(log.drain()).toEqual([
					'native first cleanup:0',
					'native second cleanup:0',
					'hosted first cleanup:0',
					'hosted second cleanup:0',
					'native first attach:1',
					'host children:0',
					'native second attach:1',
					...(mode === 'remove' ? [] : ['hosted render pending']),
				]);
				native.unmount();
				expect(log.drain().sort()).toEqual(['native first cleanup:1', 'native second cleanup:1']);
			} finally {
				native.unmount();
				await mounted.unmount();
			}
		},
	);

	it.each([
		{ fragment: false, detached: false, retireIn: 'callback' },
		{ fragment: true, detached: true, retireIn: 'callback' },
		{ fragment: false, detached: true, retireIn: 'index getter' },
		{ fragment: true, detached: false, retireIn: 'length getter' },
	])(
		'stops an array ref when its React host is deleted by a $retireIn ($fragment, $detached)',
		async ({ fragment, detached, retireIn }) => {
			type Props = Parameters<typeof ArrayRefIsland>[0];
			type Callback = (target: unknown) => void | (() => void);
			const log = createLog();
			let removeHost!: () => void;
			let calls = 0;
			const old: Callback = (target) => {
				log.push(target ? 'old attach' : 'old null');
				if (target) return () => log.push('old cleanup');
			};
			const repeat: Callback = (target) => {
				if (!target) {
					log.push('repeat null');
					return;
				}
				const call = ++calls;
				log.push('repeat attach:' + call);
				return () => log.push('repeat cleanup:' + call);
			};
			const retire: Callback = (target) => {
				log.push(target ? 'retire attach' : 'retire null');
				if (target) {
					removeHost();
					return () => log.push('retire cleanup');
				}
			};
			const tail = {
				get current(): null {
					return null;
				},
				set current(target: unknown) {
					log.push(target ? 'tail attach' : 'tail null');
				},
			};
			const nested = [repeat, retire, repeat];
			if (retireIn === 'index getter') {
				Object.defineProperty(nested, 1, {
					get() {
						log.push('index read');
						removeHost();
						return retire;
					},
				});
			}
			const next = [
				repeat,
				retireIn === 'length getter'
					? new Proxy(nested, {
							get(target, key, receiver) {
								if (key === 'length') {
									log.push('length read');
									removeHost();
								} else {
									log.push('index read');
								}
								return Reflect.get(target, key, receiver);
							},
						})
					: nested,
				tail,
			];
			const mounted = await mountReactHost(
				h(OctaneCompat<Props>, {
					component: ArrayRefIsland,
					props: fragment
						? { fragment: true, refs: [[old, old], next] }
						: { fragment: false, refs: [[old, old], next] },
				}),
				{ detached },
			);
			removeHost = () => {
				reactFlushSync(() => mounted.reactRoot.unmount());
				log.push('host children:' + mounted.container.childNodes.length);
			};
			try {
				expect(log.drain()).toEqual(['old attach', 'old attach']);
				const button = mounted.host().querySelector('button')!;
				await reactAct(() => octaneAct(() => button.click()));
				expect(log.drain()).toEqual([
					'old cleanup',
					'old cleanup',
					'repeat attach:1',
					...(retireIn === 'length getter'
						? ['length read']
						: ['repeat attach:2', retireIn === 'index getter' ? 'index read' : 'retire attach']),
					'host children:0',
					'repeat cleanup:1',
					...(retireIn === 'length getter' ? [] : ['repeat cleanup:2']),
					...(retireIn === 'callback' ? ['retire cleanup'] : []),
				]);
			} finally {
				await mounted.unmount();
			}
		},
	);

	it('finishes an independent native array ref when a callback deletes a React island', async () => {
		const mounted = await mountReactHost(
			h(OctaneCompat<Parameters<typeof BadgeIsland>[0]>, {
				component: BadgeIsland,
				props: { label: 'hosted' },
			}),
		);
		const log = createLog();
		const native = mount(ArrayRefIsland, {
			fragment: false,
			refs: [
				[],
				[
					(target) => {
						if (!target) return;
						log.push('first attach');
						reactFlushSync(() => mounted.reactRoot.unmount());
						log.push('host children:' + mounted.container.childNodes.length);
						return () => log.push('first cleanup');
					},
					(target) => {
						if (!target) return;
						log.push('second attach');
						return () => log.push('second cleanup');
					},
				],
			],
		});
		try {
			await reactAct(() => octaneAct(() => native.click('button')));
			expect(log.drain()).toEqual(['first attach', 'host children:0', 'second attach']);
			expect(native.find('span').textContent).toBe('1');
			native.unmount();
			expect(log.drain()).toEqual(['first cleanup', 'second cleanup']);
		} finally {
			native.unmount();
			await mounted.unmount();
		}
	});

	it('cleans up the effect that deletes its host and skips the next effect', async () => {
		const resource = deferred<string>();
		const log = createLog();
		let unmount!: () => void;
		const mounted = await mountReactHost(
			h(
				React.Suspense,
				{ fallback: h('p', { className: 'react-fallback' }, 'react pending') },
				h(OctaneCompat<Parameters<typeof SuspendingEffectIsland>[0]>, {
					component: SuspendingEffectIsland,
					props: {
						resource: resource.promise,
						rendered: () => {},
						layout: () => {},
						passive: () => {
							log.push('passive setup');
							unmount();
							return () => {
								log.push('passive cleanup');
							};
						},
						afterPassive: () => log.push('next passive setup'),
					},
				}),
			),
		);
		unmount = () => mounted.reactRoot.unmount();
		try {
			expect(mounted.container.querySelector('.react-fallback')).not.toBeNull();
			await reactAct(async () => {
				resource.resolve('settled');
				await resource.promise;
			});
			expect(mounted.container.childNodes).toHaveLength(0);
			expect(log.drain()).toEqual(['passive setup', 'passive cleanup']);
		} finally {
			await mounted.unmount();
		}
	});
});

describe('octane/react — StrictMode, hide/reveal, and teardown discrimination (§5 rule 7)', () => {
	it('survives the StrictMode development probe and still disposes exactly once at unmount', async () => {
		const log = createLog();
		const mounted = await mountReactHost(
			h(
				React.StrictMode,
				null,
				h(OctaneCompat, null, h(GreetingIsland as any, { name: 'strict', log: log.push })),
			),
		);
		// The probe never tore the island down.
		expect(log.entries.filter((entry) => entry.startsWith('island-cleanup'))).toEqual([]);
		const button = mounted.host().querySelector('.count') as HTMLElement;
		await reactAct(async () => button.click());
		expect(button.textContent).toBe('count:1');

		await mounted.unmount();
		expect(log.entries.filter((entry) => entry.startsWith('island-cleanup'))).toEqual([
			'island-cleanup:strict',
		]);
	});

	it('preserves the island across a Suspense hide and reattaches on reveal', async () => {
		const log = createLog();
		const gate = deferred<void>();
		let setSuspended!: (value: boolean) => void;
		function Sibling() {
			const [suspended, set] = React.useState(false);
			setSuspended = set;
			if (suspended) React.use(gate.promise);
			return null;
		}
		const mounted = await mountReactHost(
			h(
				React.Suspense,
				{ fallback: h('p', { className: 'react-fallback' }, 'react pending') },
				h(OctaneCompat, null, h(GreetingIsland as any, { name: 'hide', log: log.push })),
				h(Sibling),
			),
		);
		const host = mounted.host();
		await reactAct(async () => (host.querySelector('.count') as HTMLElement).click());
		log.clear();

		await reactAct(async () => setSuspended(true));
		expect(host.isConnected).toBe(true);
		expect(host.style.display).toBe('none');
		// Hidden, not unmounted: Octane DOM and state kept; layout effects
		// disconnect as React's own would (#2973).
		expect(host.querySelector('.count')?.textContent).toBe('count:1');
		expect(log.drain()).toEqual(['island-cleanup:hide']);

		await reactAct(async () => {
			gate.resolve();
			await gate.promise;
		});
		expect(host.style.display).not.toBe('none');
		expect(log.drain()).toEqual(['island-layout:hide']);
		await reactAct(async () => (host.querySelector('.count') as HTMLElement).click());
		expect(host.querySelector('.count')?.textContent).toBe('count:2');

		await mounted.unmount();
		expect(log.drain()).toEqual(['island-cleanup:hide']);
	});

	it('disconnects layout effects and refs but keeps passive effects while React Suspense hides the island (#2973)', async () => {
		const log = createLog();
		const gate = deferred<void>();
		const listeners = new Set<() => void>();
		let value = 0;
		let setSuspended!: (value: boolean) => void;
		function Sibling() {
			const [suspended, set] = React.useState(false);
			setSuspended = set;
			if (suspended) React.use(gate.promise);
			return null;
		}
		const props = {
			log: log.push,
			read: () => value,
			subscribe(listener: () => void) {
				listeners.add(listener);
				log.push('subscribe');
				return () => {
					listeners.delete(listener);
					log.push('unsubscribe');
				};
			},
			outputRef(_node: HTMLOutputElement) {
				log.push('ref attach');
				return () => log.push('ref cleanup');
			},
		};
		const mounted = await mountReactHost(
			h(
				React.Suspense,
				{ fallback: h('p', { className: 'react-fallback' }, 'react pending') },
				h(OctaneCompat<typeof props>, { component: VisibilityProbeIsland, props }),
				h(Sibling),
			),
		);
		try {
			flushEffects();
			const host = mounted.host();
			const output = host.querySelector('output')!;
			expect(log.drain()).toEqual(['ref attach', 'layout setup', 'subscribe', 'passive setup']);

			await reactAct(async () => setSuspended(true));
			flushEffects();
			expect(host.style.display).toBe('none');
			expect(mounted.container.querySelector('.react-fallback')).not.toBeNull();
			// React parity: a Suspense hide keeps passive effects and store
			// subscriptions connected.
			expect(log.drain().sort()).toEqual(['layout cleanup', 'ref cleanup'].sort());
			expect(listeners.size).toBe(1);

			await reactAct(async () => {
				gate.resolve();
				await gate.promise;
			});
			flushEffects();
			expect(host.style.display).not.toBe('none');
			expect(host.querySelector('output')).toBe(output);
			expect(log.drain().sort()).toEqual(['layout setup', 'ref attach'].sort());
		} finally {
			await mounted.unmount();
		}
		expect(log.drain().sort()).toEqual(
			['layout cleanup', 'passive cleanup', 'ref cleanup', 'unsubscribe'].sort(),
		);
	});

	it('fully disconnects a Suspense-hidden island once React Activity also hides it', async () => {
		const log = createLog();
		const gate = deferred<void>();
		let setSuspended!: (value: boolean) => void;
		function Sibling() {
			const [suspended, set] = React.useState(false);
			setSuspended = set;
			if (suspended) React.use(gate.promise);
			return null;
		}
		function ReactPassive() {
			React.useEffect(() => {
				log.push('react passive setup');
				return () => log.push('react passive cleanup');
			}, []);
			return null;
		}
		const tree = (mode: 'visible' | 'hidden') =>
			h(React.Activity, {
				mode,
				children: h(
					React.Suspense,
					{ fallback: h('p', null, 'react pending') },
					h(OctaneCompat<{ log: (message: string) => void }>, {
						component: ActivityIsland,
						props: { log: log.push },
					}),
					h(ReactPassive),
					h(Sibling),
				),
			});
		const mounted = await mountReactHost(tree('visible'));
		try {
			flushEffects();
			expect(log.drain().sort()).toEqual(
				['layout setup', 'passive setup', 'react passive setup'].sort(),
			);
			await reactAct(async () => setSuspended(true));
			flushEffects();
			expect(log.drain()).toEqual(['layout cleanup']);

			await mounted.render(tree('hidden'));
			flushEffects();
			expect(log.drain().sort()).toEqual(['passive cleanup', 'react passive cleanup'].sort());

			// React parity: revealing the Activity while Suspense still hides the
			// primary reconnects no passive effects, React's or the island's.
			await mounted.render(tree('visible'));
			flushEffects();
			expect(log.drain()).toEqual([]);

			await reactAct(async () => {
				gate.resolve();
				await gate.promise;
			});
			flushEffects();
			expect(log.drain().sort()).toEqual(
				['layout setup', 'passive setup', 'react passive setup'].sort(),
			);
		} finally {
			await mounted.unmount();
		}
		expect(log.drain().sort()).toEqual(
			['layout cleanup', 'passive cleanup', 'react passive cleanup'].sort(),
		);
	});

	it('disposes exactly once when React deletes an island that is currently hidden', async () => {
		const log = createLog();
		const gate = deferred<void>();
		let setSuspended!: (value: boolean) => void;
		function Sibling() {
			const [suspended, set] = React.useState(false);
			setSuspended = set;
			if (suspended) React.use(gate.promise);
			return null;
		}
		const mounted = await mountReactHost(
			h(
				React.Suspense,
				{ fallback: h('p', { className: 'react-fallback' }, 'react pending') },
				h(OctaneCompat, null, h(GreetingIsland as any, { name: 'hidden-del', log: log.push })),
				h(Sibling),
			),
		);
		await reactAct(async () => setSuspended(true));
		// The hide disconnected the layout effect, so deletion runs it no second time.
		expect(log.drain()).toEqual(['island-layout:hidden-del', 'island-cleanup:hidden-del']);

		await mounted.unmount();
		expect(log.drain()).toEqual([]);
	});

	it.each(['connected', 'detached'] as const)(
		'disconnects an Activity island while hidden, preserves it on reveal, and deletes it hidden in a %s root',
		async (placement) => {
			const log = createLog();
			const island = h(OctaneCompat<{ log: (message: string) => void }>, {
				component: ActivityIsland,
				props: { log: log.push },
			});
			const tree = (mode: 'visible' | 'hidden') => h(React.Activity, { mode, children: island });
			const mounted = await mountReactHost(tree('visible'), { detached: placement === 'detached' });
			try {
				flushEffects();
				expect(log.drain()).toEqual(['layout setup', 'passive setup']);
				const host = mounted.host();
				const button = host.querySelector('.count') as HTMLButtonElement;
				await octaneAct(async () => button.click());

				await mounted.render(tree('hidden'));
				expect(host.isConnected).toBe(placement === 'connected');
				expect(mounted.container.contains(host)).toBe(true);
				expect(host.style.display).toBe('none');
				// React parity: hiding disconnects the island's effects.
				expect(log.drain()).toEqual(['layout cleanup', 'passive cleanup']);

				await mounted.render(tree('visible'));
				flushEffects();
				expect(host.style.display).toBe('contents');
				expect(mounted.host().querySelector('.count')).toBe(button);
				expect(button.textContent).toBe('count:1');
				expect(log.drain()).toEqual(['layout setup', 'passive setup']);

				await mounted.render(tree('hidden'));
				expect(host.style.display).toBe('none');
				expect(log.drain()).toEqual(['layout cleanup', 'passive cleanup']);
			} finally {
				await mounted.unmount();
			}
			expect(mounted.container.querySelector('.count')).toBeNull();
			// Deleting the hidden island runs no cleanup twice.
			expect(log.drain()).toEqual([]);
		},
	);

	it('disconnects store subscriptions, effects, and refs while React Activity hides the island (#2692)', async () => {
		const log = createLog();
		const listeners = new Set<() => void>();
		let value = 0;
		const props = {
			log: log.push,
			read: () => value,
			subscribe(listener: () => void) {
				listeners.add(listener);
				log.push('subscribe');
				return () => {
					listeners.delete(listener);
					log.push('unsubscribe');
				};
			},
			outputRef(_node: HTMLOutputElement) {
				log.push('ref attach');
				return () => log.push('ref cleanup');
			},
		};
		const tree = (mode: 'visible' | 'hidden') =>
			h(React.Activity, {
				mode,
				children: h(OctaneCompat<typeof props>, { component: VisibilityProbeIsland, props }),
			});
		const mounted = await mountReactHost(tree('visible'));
		try {
			flushEffects();
			const host = mounted.host();
			const output = host.querySelector('output')!;
			expect(output.textContent).toBe('0');
			expect(log.drain()).toEqual(['ref attach', 'layout setup', 'subscribe', 'passive setup']);

			await mounted.render(tree('hidden'));
			expect(host.style.display).toBe('none');
			expect(log.drain().sort()).toEqual(
				['layout cleanup', 'passive cleanup', 'ref cleanup', 'unsubscribe'].sort(),
			);

			// Hidden: no subscription, so a store update reaches nothing.
			value++;
			expect(listeners.size).toBe(0);
			expect(output.textContent).toBe('0');

			await mounted.render(tree('visible'));
			flushEffects();
			expect(host.style.display).toBe('contents');
			expect(host.querySelector('output')).toBe(output);
			expect(output.textContent).toBe('1');
			expect(log.drain().sort()).toEqual(
				['layout setup', 'passive setup', 'ref attach', 'subscribe'].sort(),
			);
		} finally {
			await mounted.unmount();
		}
		expect(log.drain().sort()).toEqual(
			['layout cleanup', 'passive cleanup', 'ref cleanup', 'unsubscribe'].sort(),
		);
	});

	it('leaves insertion effects installed when React Activity only hides the island', async () => {
		const log = createLog();
		const child = h(OctaneCompat, null, h(RetainedStyleIsland as any, { log: log.push }));
		const sibling = createLog();
		const tree = (mode: 'visible' | 'hidden') =>
			h(
				React.Fragment,
				null,
				h(React.Activity, { mode, children: child }),
				mode === 'hidden' && h(OctaneCompat, null, h(ActivityIsland as any, { log: sibling.push })),
			);
		const mounted = await mountReactHost(tree('visible'));
		try {
			expect(log.drain()).toEqual(['install']);
			await mounted.render(tree('hidden'));
			expect(mounted.host().style.display).toBe('none');
			flushEffects();
			expect(sibling.drain()).toContain('passive setup');
			expect(log.drain()).toEqual([]);
		} finally {
			await mounted.unmount();
		}
		expect(log.drain()).toEqual(['remove']);
	});

	it('keeps state queued at hide and retries a suspended update while hidden', async () => {
		const first = { status: 'fulfilled', value: 'first', then() {} };
		const next = deferred<string>();
		const tree = (mode: 'visible' | 'hidden', resource: unknown) =>
			h(React.Activity, {
				mode,
				children: h(OctaneCompat, null, h(StatefulSuspendingIsland as any, { resource })),
			});
		const mounted = await mountReactHost(tree('visible', first));
		try {
			const host = mounted.host();
			const button = host.querySelector('button')!;
			await reactAct(async () => {
				reactFlushSync(() => mounted.reactRoot.render(tree('hidden', first)));
				button.click();
			});
			expect(button.textContent).toBe('count:1');
			await mounted.render(tree('hidden', next.promise));
			await reactAct(async () => {
				next.resolve('second');
				await next.promise;
			});
			expect(host.style.display).toBe('none');
			expect(host.querySelector('.ss-value')?.textContent).toBe('value:second');
			await mounted.render(tree('visible', next.promise));
			expect(host.querySelector('button')).toBe(button);
			expect(button.textContent).toBe('count:1');
			expect(host.querySelector('.ss-value')?.textContent).toBe('value:second');
		} finally {
			await mounted.unmount();
		}
	});

	it('commits React context updates to a hidden Activity island like a React child (#2738)', async () => {
		const Context = React.createContext('fallback');
		const reactLog = createLog();
		const octaneLog = createLog();
		function ReactChild({ log }: { log: (message: string) => void }) {
			const current = React.useContext(Context);
			React.useInsertionEffect(() => {
				log('insertion setup:' + current);
				return () => log('insertion cleanup:' + current);
			}, [current]);
			React.useLayoutEffect(() => {
				log('layout setup:' + current);
				return () => log('layout cleanup:' + current);
			}, [current]);
			return h('output', null, current);
		}
		const tree = (mode: 'visible' | 'hidden', value: string) =>
			h(Context, {
				value,
				children: h(React.Activity, {
					mode,
					children: [
						h(ReactChild, { key: 'react', log: reactLog.push }),
						h(OctaneCompat<{ context: React.Context<string>; log: (m: string) => void }>, {
							key: 'octane',
							component: HiddenContextIsland,
							props: { context: Context, log: octaneLog.push },
						}),
					],
				}),
			});
		const consoleError = vi.spyOn(console, 'error');
		const mounted = await mountReactHost(tree('visible', 'first'));
		try {
			flushEffects();
			const output = mounted.host().querySelector('output')!;
			const drain = () => ({ react: reactLog.drain(), octane: octaneLog.drain() });
			expect(drain()).toEqual({
				react: ['insertion setup:first', 'layout setup:first'],
				octane: ['insertion setup:first', 'layout setup:first'],
			});

			await mounted.render(tree('hidden', 'first'));
			expect(drain()).toEqual({
				react: ['layout cleanup:first'],
				octane: ['layout cleanup:first'],
			});

			// React commits the hidden child's insertion effects; layout stays disconnected.
			await mounted.render(tree('hidden', 'next'));
			expect(drain()).toEqual({
				react: ['insertion cleanup:first', 'insertion setup:next'],
				octane: ['insertion cleanup:first', 'insertion setup:next'],
			});
			expect(output.textContent).toBe('next');

			await mounted.render(tree('visible', 'next'));
			flushEffects();
			expect(mounted.host().querySelector('output')).toBe(output);
			expect(drain()).toEqual({
				react: ['layout setup:next'],
				octane: ['layout setup:next'],
			});
			// A context change committed together with the hide also reaches the island.
			await mounted.render(tree('visible', 'first'));
			flushEffects();
			drain();
			await mounted.render(tree('hidden', 'again'));
			expect(drain()).toEqual({
				react: ['layout cleanup:first', 'insertion cleanup:first', 'insertion setup:again'],
				octane: ['layout cleanup:first', 'insertion cleanup:first', 'insertion setup:again'],
			});
			expect(consoleError).not.toHaveBeenCalled();
		} finally {
			consoleError.mockRestore();
			await mounted.unmount();
		}
	});

	it('commits prop updates to a hidden Activity island like a React child (#2738)', async () => {
		const reactLog = createLog();
		const octaneLog = createLog();
		function ReactChild({ label, log }: { label: string; log: (message: string) => void }) {
			React.useInsertionEffect(() => {
				log('insertion setup:' + label);
				return () => log('insertion cleanup:' + label);
			}, [label]);
			React.useLayoutEffect(() => {
				log('layout setup:' + label);
				return () => log('layout cleanup:' + label);
			}, [label]);
			return h('output', null, label);
		}
		const tree = (mode: 'visible' | 'hidden', label: string) =>
			h(React.Activity, {
				mode,
				children: [
					h(ReactChild, { key: 'react', label, log: reactLog.push }),
					h(OctaneCompat<{ label: string; log: (m: string) => void }>, {
						key: 'octane',
						component: HiddenLabelIsland,
						props: { label, log: octaneLog.push },
					}),
				],
			});
		const consoleError = vi.spyOn(console, 'error');
		const mounted = await mountReactHost(tree('visible', 'first'));
		try {
			flushEffects();
			const output = mounted.host().querySelector('output')!;
			const drain = () => ({ react: reactLog.drain(), octane: octaneLog.drain() });
			drain();

			await mounted.render(tree('hidden', 'first'));
			expect(drain()).toEqual({
				react: ['layout cleanup:first'],
				octane: ['layout cleanup:first'],
			});

			// React re-renders the hidden child with its new props; layout stays disconnected.
			await mounted.render(tree('hidden', 'next'));
			expect(drain()).toEqual({
				react: ['insertion cleanup:first', 'insertion setup:next'],
				octane: ['insertion cleanup:first', 'insertion setup:next'],
			});
			expect(output.textContent).toBe('next');

			await mounted.render(tree('visible', 'next'));
			flushEffects();
			expect(mounted.host().querySelector('output')).toBe(output);
			expect(drain()).toEqual({
				react: ['layout setup:next'],
				octane: ['layout setup:next'],
			});

			// A prop change committed together with the hide also reaches the island.
			await mounted.render(tree('hidden', 'again'));
			expect(drain()).toEqual({
				react: ['layout cleanup:next', 'insertion cleanup:next', 'insertion setup:again'],
				octane: ['layout cleanup:next', 'insertion cleanup:next', 'insertion setup:again'],
			});
			expect(output.textContent).toBe('again');
			expect(consoleError).not.toHaveBeenCalled();
		} finally {
			consoleError.mockRestore();
			await mounted.unmount();
		}
	});

	it('replaces a hidden Activity island on a child identity change like a React child (#2738)', async () => {
		const reactLog = createLog();
		const octaneLog = createLog();
		function ReactChild({ label, log }: { label: string; log: (message: string) => void }) {
			React.useInsertionEffect(() => {
				log('insertion setup:' + label);
				return () => log('insertion cleanup:' + label);
			}, [label]);
			React.useLayoutEffect(() => {
				log('layout setup:' + label);
				return () => log('layout cleanup:' + label);
			}, [label]);
			return h('output', null, label);
		}
		const tree = (mode: 'visible' | 'hidden', id: string) =>
			h(React.Activity, {
				mode,
				children: [
					h(
						React.Fragment,
						{ key: 'react' },
						h(ReactChild, { key: id, label: id, log: reactLog.push }),
					),
					h(
						OctaneCompat,
						{ key: 'octane' },
						h(HiddenLabelIsland as any, { key: id, label: id, log: octaneLog.push }),
					),
				],
			});
		const consoleError = vi.spyOn(console, 'error');
		const mounted = await mountReactHost(tree('visible', 'a'));
		try {
			flushEffects();
			const drain = () => ({ react: reactLog.drain(), octane: octaneLog.drain() });
			drain();

			await mounted.render(tree('hidden', 'a'));
			expect(drain()).toEqual({ react: ['layout cleanup:a'], octane: ['layout cleanup:a'] });

			// React mounts the new identity hidden: insertion effects only, no layout.
			await mounted.render(tree('hidden', 'b'));
			expect(drain()).toEqual({
				react: ['insertion cleanup:a', 'insertion setup:b'],
				octane: ['insertion cleanup:a', 'insertion setup:b'],
			});
			expect(mounted.host().querySelector('output')?.textContent).toBe('b');

			await mounted.render(tree('visible', 'b'));
			flushEffects();
			expect(drain()).toEqual({ react: ['layout setup:b'], octane: ['layout setup:b'] });

			// An identity change committed together with the hide also replaces the island.
			await mounted.render(tree('hidden', 'c'));
			expect(drain()).toEqual({
				react: ['layout cleanup:b', 'insertion cleanup:b', 'insertion setup:c'],
				octane: ['layout cleanup:b', 'insertion cleanup:b', 'insertion setup:c'],
			});
			expect(mounted.host().querySelector('output')?.textContent).toBe('c');
			expect(consoleError).not.toHaveBeenCalled();
		} finally {
			consoleError.mockRestore();
			await mounted.unmount();
		}
	});

	it('resolves React context for a child identity mounted while hidden (#2738)', async () => {
		const Context = React.createContext('fallback');
		const log = createLog();
		const tree = (mode: 'visible' | 'hidden', id: string, value: string) =>
			h(Context, {
				value,
				children: h(React.Activity, {
					mode,
					children: h(
						OctaneCompat,
						null,
						h(HiddenContextIsland as any, { key: id, context: Context, log: log.push }),
					),
				}),
			});
		const consoleError = vi.spyOn(console, 'error');
		const mounted = await mountReactHost(tree('visible', 'a', 'first'));
		try {
			flushEffects();
			await mounted.render(tree('hidden', 'a', 'first'));
			log.drain();

			// The replacement discovers the context while hidden and mounts with its value.
			await mounted.render(tree('hidden', 'b', 'first'));
			expect(log.drain()).toEqual(['insertion cleanup:first', 'insertion setup:first']);
			await mounted.render(tree('hidden', 'b', 'next'));
			expect(log.drain()).toEqual(['insertion cleanup:first', 'insertion setup:next']);

			await mounted.render(tree('visible', 'b', 'next'));
			flushEffects();
			expect(mounted.host().querySelector('output')?.textContent).toBe('next');
			expect(log.drain()).toEqual(['layout setup:next']);
			expect(consoleError).not.toHaveBeenCalled();
		} finally {
			consoleError.mockRestore();
			await mounted.unmount();
		}
	});

	it.each(['prop', 'context'] as const)(
		'defers a %s update to a Suspense-hidden island until reveal like a React child (#2738)',
		async (kind) => {
			const Context = React.createContext('fallback');
			const reactLog = createLog();
			const octaneLog = createLog();
			function Sibling({ wait }: { wait: Promise<void> | null }) {
				if (wait !== null) React.use(wait);
				return null;
			}
			function ReactChild(props: { label: string; log: (message: string) => void }) {
				const context = React.useContext(Context);
				const current = kind === 'prop' ? props.label : context;
				const log = props.log;
				React.useInsertionEffect(() => {
					log('insertion setup:' + current);
					return () => log('insertion cleanup:' + current);
				}, [current]);
				React.useLayoutEffect(() => {
					log('layout setup:' + current);
					return () => log('layout cleanup:' + current);
				}, [current]);
				return h('output', null, current);
			}
			const island = (value: string) =>
				kind === 'prop'
					? h(OctaneCompat<{ label: string; log: (m: string) => void }>, {
							key: 'octane',
							component: HiddenLabelIsland,
							props: { label: value, log: octaneLog.push },
						})
					: h(OctaneCompat<{ context: React.Context<string>; log: (m: string) => void }>, {
							key: 'octane',
							component: HiddenContextIsland,
							props: { context: Context, log: octaneLog.push },
						});
			const tree = (value: string, wait: Promise<void> | null) =>
				h(Context, {
					value,
					children: h(
						React.Suspense,
						{ fallback: h('p', null, 'react pending') },
						h(ReactChild, { key: 'react', label: value, log: reactLog.push }),
						island(value),
						h(Sibling, { key: 'sibling', wait }),
					),
				});
			const resolve = async (gate: ReturnType<typeof deferred<void>>) => {
				await reactAct(async () => {
					gate.resolve();
					await gate.promise;
				});
				flushEffects();
			};
			const both = (log: string[]) => ({ react: log, octane: log });
			const consoleError = vi.spyOn(console, 'error');
			const mounted = await mountReactHost(tree('a', null));
			try {
				flushEffects();
				const output = mounted.host().querySelector('output')!;
				const drain = () => ({ react: reactLog.drain(), octane: octaneLog.drain() });
				drain();

				// A sibling suspends; the fallback hides the island.
				const first = deferred<void>();
				await mounted.render(tree('a', first.promise));
				flushEffects();
				expect(drain()).toEqual(both(['layout cleanup:a']));

				// React discards an update that suspends again: nothing commits while hidden.
				await mounted.render(tree('b', first.promise));
				flushEffects();
				expect(drain()).toEqual(both([]));
				expect(output.textContent).toBe('a');

				await resolve(first);
				expect(drain()).toEqual(
					both(['insertion cleanup:a', 'insertion setup:b', 'layout setup:b']),
				);
				expect(mounted.host().querySelector('output')).toBe(output);
				expect(output.textContent).toBe('b');

				// An update that suspends in the same commit keeps the previous value hidden.
				const second = deferred<void>();
				await mounted.render(tree('c', second.promise));
				flushEffects();
				expect(drain()).toEqual(both(['layout cleanup:b']));
				expect(output.textContent).toBe('b');

				await resolve(second);
				expect(drain()).toEqual(
					both(['insertion cleanup:b', 'insertion setup:c', 'layout setup:c']),
				);
				expect(output.textContent).toBe('c');
				expect(consoleError).not.toHaveBeenCalled();
			} finally {
				consoleError.mockRestore();
				await mounted.unmount();
			}
		},
	);

	it('routes a hosted cleanup fault through reportError without scheduling the dead wrapper', async () => {
		// jsdom does not implement reportError; stub the global the module
		// feature-detects (browsers and Node both provide it).
		const reported: unknown[] = [];
		vi.stubGlobal('reportError', (error: unknown) => {
			reported.push(error);
		});
		try {
			const mounted = await mountReactHost(h(OctaneCompat, null, h(CleanupThrowIsland as any, {})));
			expect(mounted.host().querySelector('.cleanup-throw')?.textContent).toBe('armed');
			await mounted.unmount();
			expect(reported).toHaveLength(1);
			expect((reported[0] as Error).message).toBe('island cleanup exploded');
		} finally {
			vi.unstubAllGlobals();
		}
	});
});
