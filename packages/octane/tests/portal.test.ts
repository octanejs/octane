import { describe, it, expect } from 'vitest';
import { createRoot, flushSync } from '../src/index.js';
import { act, collectGarbage, flushEffects, mount } from './_helpers';
import { loadCompiledFixtureSource } from './_server-fixture.js';
import {
	App,
	InlineModal,
	KeyedPortalApp,
	PortalOwnedStateApp,
	PortalPlacementApp,
	SuspendingPortalApp,
	LatePortalOrderApp,
	MountedPortalSuspendApp,
	DiscardedRetryApp,
	StaticPortalC,
	TwoStagePortalApp,
	FragmentPortalSuspendApp,
	type KeyedPortalControls,
	type PortalPlacementControls,
} from './_fixtures/portal.tsrx';

function elementSlots(parent: Element): Array<string | null> {
	return Array.from(parent.children, (child) => child.getAttribute('data-slot'));
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((accept) => {
		resolve = accept;
	});
	return { promise, resolve };
}

function fulfilled(value: string): Promise<string> {
	return {
		status: 'fulfilled',
		value,
		then: (accept: (value: string) => void) => void accept(value),
	} as unknown as Promise<string>;
}

function dialogIds(target: Element): Array<string | null> {
	return Array.from(target.children, (child) => child.getAttribute('data-id'));
}

function lifecycle(ids: number[], cleanedUp: boolean): string[] {
	const phases = cleanedUp
		? ['layout', 'passive', 'layout-cleanup', 'passive-cleanup']
		: ['layout', 'passive'];
	return ids.flatMap((id) => phases.map((phase) => phase + ':' + id)).sort();
}

// Weakly observe every node the target holds now, markers included. Kept out
// of async frames so no strong local outlives the call.
function observeRange(target: Element, into: WeakRef<Node>[]): void {
	for (const node of Array.from(target.childNodes)) into.push(new WeakRef(node));
}

function retainedCount(refs: WeakRef<Node>[]): number {
	return refs.filter((ref) => ref.deref() !== undefined).length;
}

describe('portal', () => {
	it('renders content into a foreign DOM target, with context flowing through', () => {
		const portalTarget = document.createElement('section');
		document.body.appendChild(portalTarget);

		const r = mount(App, { target: portalTarget });

		// The modal's DOM lives in portalTarget, NOT in the app container.
		expect(r.findAll('.modal')).toHaveLength(0);
		expect(portalTarget.querySelector('.modal')).not.toBe(null);

		// Context (the `Theme value="dark"`) flows through the portal.
		expect(portalTarget.querySelector('.child')!.textContent).toBe('dark');

		r.unmount();
		expect(portalTarget.querySelector('.modal')).toBe(null);
		portalTarget.remove();
	});

	it('unmounts portal content when the if-branch closes', () => {
		const portalTarget = document.createElement('section');
		document.body.appendChild(portalTarget);

		const r = mount(App, { target: portalTarget });
		expect(portalTarget.querySelector('.modal')).not.toBe(null);

		r.click('button'); // close
		expect(portalTarget.querySelector('.modal')).toBe(null);

		r.click('button'); // reopen
		expect(portalTarget.querySelector('.modal')).not.toBe(null);

		r.unmount();
		portalTarget.remove();
	});
});

describe('portal — inline element body (React authoring shape)', () => {
	it('compiles and renders an inline host-element body into the target, updating reactively', () => {
		const portalTarget = document.createElement('section');
		document.body.appendChild(portalTarget);

		const r = mount(InlineModal, { target: portalTarget });
		expect(r.findAll('.inline-modal')).toHaveLength(0);
		const modal = portalTarget.querySelector('.inline-modal');
		expect(modal).not.toBe(null);
		expect(modal!.textContent).toBe('count:0');

		r.click('#bump');
		expect(portalTarget.querySelector('.inline-modal')!.textContent).toBe('count:1');

		r.unmount();
		expect(portalTarget.querySelector('.inline-modal')).toBe(null);
		portalTarget.remove();
	});
});

describe('portal — descendant-owned updates', () => {
	it('keeps a descendant-owned root replacement inside its portal target', () => {
		const portalTarget = document.createElement('section');
		const before = document.createElement('i');
		before.dataset.slot = 'foreign-before';
		portalTarget.appendChild(before);
		document.body.appendChild(portalTarget);

		const r = mount(PortalOwnedStateApp, { target: portalTarget });
		const logicalRoot = r.find('[data-slot="portal-owner"]');
		const initial = portalTarget.querySelector('[data-slot="portal-owned-child"]')!;
		const after = document.createElement('i');
		after.dataset.slot = 'foreign-after';
		portalTarget.appendChild(after);

		expect(Array.from(portalTarget.children)).toEqual([before, initial, after]);
		expect(initial.tagName).toBe('BUTTON');

		flushSync(() => (initial as HTMLButtonElement).click());

		const replacement = portalTarget.querySelector('[data-slot="portal-owned-child"]')!;
		expect(replacement.tagName).toBe('SECTION');
		expect(replacement.textContent).toBe('updated');
		expect(replacement.parentNode).toBe(portalTarget);
		expect(r.find('[data-slot="portal-owner"]')).toBe(logicalRoot);
		expect(r.findAll('[data-slot="portal-owned-child"]')).toHaveLength(0);
		expect(Array.from(portalTarget.children)).toEqual([before, replacement, after]);
		expect(initial.isConnected).toBe(false);

		r.unmount();
		expect(Array.from(portalTarget.children)).toEqual([before, after]);
		portalTarget.remove();
	});
});

describe('portal — absolute placement', () => {
	it('places a Portal-to-element first-child transition before stable later siblings', () => {
		const portalTarget = document.createElement('section');
		document.body.appendChild(portalTarget);
		let controls!: PortalPlacementControls;
		const r = mount(PortalPlacementApp, {
			target: portalTarget,
			initialMode: 'portal',
			bind(next) {
				controls = next;
			},
		});
		const parent = r.find('[data-slot="parent"]');
		const second = r.find('[data-slot="second"]');
		const third = r.find('[data-slot="third"]');

		expect(elementSlots(parent)).toEqual(['second', 'third']);
		expect(portalTarget.querySelector('[data-slot="portalled"]')).not.toBe(null);

		flushSync(() => controls.setMode('inline'));

		expect(r.find('[data-slot="parent"]')).toBe(parent);
		expect(elementSlots(parent)).toEqual(['first', 'second', 'third']);
		expect(parent.children[1]).toBe(second);
		expect(parent.children[2]).toBe(third);
		expect(portalTarget.querySelector('[data-slot="portalled"]')).toBe(null);

		r.unmount();
		portalTarget.remove();
	});

	it('places a null-to-element first-child transition before stable later siblings', () => {
		const portalTarget = document.createElement('section');
		document.body.appendChild(portalTarget);
		let controls!: PortalPlacementControls;
		const r = mount(PortalPlacementApp, {
			target: portalTarget,
			initialMode: 'null',
			bind(next) {
				controls = next;
			},
		});
		const parent = r.find('[data-slot="parent"]');
		const second = r.find('[data-slot="second"]');
		const third = r.find('[data-slot="third"]');

		expect(elementSlots(parent)).toEqual(['second', 'third']);
		flushSync(() => controls.setMode('inline'));

		expect(r.find('[data-slot="parent"]')).toBe(parent);
		expect(elementSlots(parent)).toEqual(['first', 'second', 'third']);
		expect(parent.children[1]).toBe(second);
		expect(parent.children[2]).toBe(third);

		r.unmount();
		portalTarget.remove();
	});
});

describe('portal — keyed rebuilds under a mounted owner', () => {
	it('releases every replaced portal range while its owner stays mounted', async () => {
		const portalTarget = document.createElement('section');
		document.body.appendChild(portalTarget);
		const log: string[] = [];
		let controls!: KeyedPortalControls;
		const r = mount(KeyedPortalApp, {
			target: portalTarget,
			log: (entry) => log.push(entry),
			bind(next) {
				controls = next;
			},
		});
		flushEffects();
		const owner = r.find('.keyed-owner');
		const replaced: WeakRef<Node>[] = [];
		const last = 40;
		const committed = Array.from({ length: last }, (_, id) => id);
		for (let id = 1; id <= last; id++) {
			observeRange(portalTarget, replaced);
			flushSync(() => controls.setId(id));
			flushEffects();
		}

		expect(r.find('.keyed-owner')).toBe(owner);
		expect(dialogIds(portalTarget)).toEqual([String(last)]);
		// No earlier range, its markers included, is left behind in the target.
		expect(replaced.filter((ref) => ref.deref()?.isConnected === true)).toHaveLength(0);
		expect([...log].sort()).toEqual(
			[...lifecycle(committed, true), ...lifecycle([last], false)].sort(),
		);

		await collectGarbage();
		expect(retainedCount(replaced)).toBe(0);

		r.unmount();
		flushEffects();
		expect(portalTarget.childNodes).toHaveLength(0);
		expect([...log].sort()).toEqual(lifecycle([...committed, last], true));
		portalTarget.remove();
	});

	it.each(['commits after the data resolves', 'unmounts while held'] as const)(
		'restores the committed portal when a transition that rebuilt it suspends, then %s',
		async (outcome) => {
			const portalTarget = document.createElement('section');
			document.body.appendChild(portalTarget);
			const pending = deferred<string>();
			const log: string[] = [];
			let controls!: KeyedPortalControls;
			const r = mount(KeyedPortalApp, {
				target: portalTarget,
				log: (entry) => log.push(entry),
				bind(next) {
					controls = next;
				},
				load: (id) => (id === 0 ? fulfilled('ready:0') : pending.promise),
			});
			try {
				await act(() => {});
				const committed = new WeakRef(portalTarget.querySelector('.keyed-dialog')!);
				const initialRange: WeakRef<Node>[] = [];
				observeRange(portalTarget, initialRange);
				expect(log.splice(0)).toEqual(['layout:0', 'passive:0']);

				await act(() => controls.transitionTo(1));

				// The committed UI holds: same dialog node, no fallback, no effects
				// for the abandoned rebuild, and events still reach the owner.
				expect(r.find('.keyed-status').textContent).toBe('ready:0');
				expect(r.findAll('.keyed-fallback')).toHaveLength(0);
				expect(Array.from(portalTarget.children)).toEqual([committed.deref()]);
				expect(log).toEqual([]);
				flushSync(() => (committed.deref() as HTMLElement).click());
				expect(log.splice(0)).toEqual(['click:0']);

				if (outcome === 'commits after the data resolves') {
					await act(async () => {
						pending.resolve('ready:1');
						await pending.promise;
					});
					flushEffects();
					expect(r.find('.keyed-status').textContent).toBe('ready:1');
					expect(dialogIds(portalTarget)).toEqual(['1']);
					expect(initialRange.filter((ref) => ref.deref()?.isConnected === true)).toHaveLength(0);
					flushSync(() => (portalTarget.querySelector('.keyed-dialog') as HTMLElement).click());
					expect(log.splice(0).sort()).toEqual(
						['click:1', 'layout-cleanup:0', 'passive-cleanup:0', ...lifecycle([1], false)].sort(),
					);
					await collectGarbage();
					expect(retainedCount(initialRange)).toBe(0);
				}

				r.unmount();
				flushEffects();
				expect(portalTarget.childNodes).toHaveLength(0);
				expect(log.sort()).toEqual(
					outcome === 'unmounts while held'
						? ['layout-cleanup:0', 'passive-cleanup:0']
						: ['layout-cleanup:1', 'passive-cleanup:1'],
				);
			} finally {
				pending.resolve('late');
				portalTarget.remove();
			}
		},
	);

	it('coalesces multiple portals into one target, preserves order across mixed updates, and isolates throws', () => {
		const { App } = loadCompiledFixtureSource(
			`
			import { createPortal } from 'octane';

			function Boom() @{
				throw new Error('portal boom');
				<span>{'never'}</span>
			}

			export function App(props) @{
				<div>
					@if (props.phase === 'batch') {
						<span class="host">
							{createPortal(<span class="p">{'one'}</span>, props.target)}
							{createPortal(<span class="p">{'two'}</span>, props.target)}
							{createPortal(<span class="p">{'three'}</span>, props.target)}
						</span>
					}
					@if (props.phase === 'swap') {
						<span class="host">
							{createPortal(<span class="p">{'four'}</span>, props.target)}
						</span>
					}
					@if (props.phase === 'throw') {
						<span class="host">
							{createPortal(<span class="p">{'before'}</span>, props.target)}
							@try {
								<span class="inner">{createPortal(<Boom />, props.target)}</span>
							} @catch {
								<span class="caught">{'caught'}</span>
							}
							{createPortal(<span class="p">{'after'}</span>, props.target)}
						</span>
					}
				</div>
			}
			`,
			{
				id: 'portal-coalesced-frontier.tsrx',
				mode: 'client',
				compileOptions: { hmr: false, dev: false },
			},
		);

		const container = document.createElement('div');
		const portalTarget = document.createElement('section');
		document.body.appendChild(container);
		document.body.appendChild(portalTarget);
		const root = createRoot(container);
		try {
			root.render(App, { phase: 'empty', target: portalTarget });
			expect(portalTarget.childNodes).toHaveLength(0);

			// 3 portals mount in one root transaction into the same target -> exact order.
			flushSync(() => root.render(App, { phase: 'batch', target: portalTarget }));
			expect(Array.from(portalTarget.querySelectorAll('.p'), (el) => el.textContent)).toEqual([
				'one',
				'two',
				'three',
			]);

			// Mixed teardown (3 portals removed) + mount (1 portal added) in one flush.
			flushSync(() => root.render(App, { phase: 'swap', target: portalTarget }));
			expect(Array.from(portalTarget.querySelectorAll('.p'), (el) => el.textContent)).toEqual([
				'four',
			]);

			// Throwing portal inside @try/@catch does not leak markers or break sibling portals.
			flushSync(() => root.render(App, { phase: 'throw', target: portalTarget }));
			expect(container.querySelector('.caught')?.textContent).toBe('caught');
			expect(Array.from(portalTarget.querySelectorAll('.p'), (el) => el.textContent)).toEqual([
				'before',
				'after',
			]);

			// Closing everything leaves zero orphan comment markers or elements in target.
			flushSync(() => root.render(App, { phase: 'empty', target: portalTarget }));
			expect(portalTarget.childNodes).toHaveLength(0);
		} finally {
			root.unmount();
			container.remove();
			portalTarget.remove();
		}
	});

	it('preserves Suspense handling when a portal inside @try/@pending suspends beside an outer portal', async () => {
		const { App } = loadCompiledFixtureSource(
			`
			import { createPortal, use } from 'octane';

			function AsyncPortalBody(props) @{
				const text = use(props.promise);
				<span class="p">{text as string}</span>
			}

			export function App(props) @{
				<div>
					@if (props.open) {
						<span class="host">
							{createPortal(<span class="p">{'outer'}</span>, props.target)}
							@try {
								<span class="inner">
									{createPortal(<AsyncPortalBody promise={props.promise} />, props.target)}
								</span>
							} @pending {
								<span class="pending">{'loading'}</span>
							}
						</span>
					}
				</div>
			}
			`,
			{
				id: 'portal-coalesced-suspense.tsrx',
				mode: 'client',
				compileOptions: { hmr: false, dev: false },
			},
		);

		const container = document.createElement('div');
		const portalTarget = document.createElement('section');
		document.body.appendChild(container);
		document.body.appendChild(portalTarget);
		const pending = deferred<string>();
		const root = createRoot(container);
		try {
			root.render(App, { open: false, promise: pending.promise, target: portalTarget });
			expect(portalTarget.childNodes).toHaveLength(0);

			// Opening mounts the outer portal while the inner portal suspends cleanly into @pending.
			flushSync(() =>
				root.render(App, { open: true, promise: pending.promise, target: portalTarget }),
			);
			expect(container.querySelector('.pending')?.textContent).toBe('loading');
			expect(Array.from(portalTarget.querySelectorAll('.p'), (el) => el.textContent)).toEqual([
				'outer',
			]);

			// Resolving reveals the suspended portal alongside the outer portal.
			await act(async () => {
				pending.resolve('resolved');
				await pending.promise;
			});
			expect(container.querySelector('.pending')).toBeNull();
			expect(Array.from(portalTarget.querySelectorAll('.p'), (el) => el.textContent)).toEqual([
				'outer',
				'resolved',
			]);

			flushSync(() =>
				root.render(App, { open: false, promise: pending.promise, target: portalTarget }),
			);
			expect(portalTarget.querySelectorAll('.p')).toHaveLength(0);
			expect(portalTarget.textContent).toBe('');
		} finally {
			pending.resolve('late');
			root.unmount();
			container.remove();
			portalTarget.remove();
		}
	});
});

describe('portal — a suspending body keeps its hook state for the retry', () => {
	// Hook state made before a suspend is retained for the retry (see
	// docs/differences-from-react.md), the same as for an inline component.
	for (const shape of ['value', 'element', 'inline'] as const) {
		for (const start of ['first mount', 'update'] as const) {
			it(`runs the initialisers once for a ${shape} portal body on ${start}`, async () => {
				const target = document.createElement('section');
				document.body.append(target);
				const pending = deferred<number>();
				const log: string[] = [];
				const props = (next: typeof shape | 'none') => ({
					target,
					shape: next,
					promise: pending.promise as Promise<number>,
					log: (entry: string) => log.push(entry),
				});
				try {
					const r = mount(SuspendingPortalApp, props(start === 'update' ? 'none' : shape));
					if (start === 'update') await act(() => r.update(SuspendingPortalApp, props(shape)));
					expect(r.find('.fallback').textContent).toBe('loading');
					await act(async () => {
						pending.resolve(1);
						await pending.promise;
					});
					expect(r.findAll('.fallback')).toHaveLength(0);
					const host = shape === 'inline' ? r.container : target;
					expect(host.querySelectorAll('.after-suspend')).toHaveLength(1);
					expect(host.querySelector('.after-suspend')!.textContent).toBe('9');
					expect(log).toEqual(['memo', 'state']);
					r.unmount();
					expect(target.childNodes).toHaveLength(0);
				} finally {
					target.remove();
				}
			});
		}
	}

	it('leaves nothing in the target when the owner unmounts while the portal body is held', async () => {
		const target = document.createElement('section');
		document.body.append(target);
		const pending = deferred<number>();
		try {
			const r = mount(SuspendingPortalApp, {
				target,
				shape: 'value',
				promise: pending.promise as Promise<number>,
				log: () => {},
			});
			expect(r.find('.fallback').textContent).toBe('loading');
			r.unmount();
			expect(target.childNodes).toHaveLength(0);
			pending.resolve(1);
			await pending.promise;
			await act(async () => {});
			expect(target.childNodes).toHaveLength(0);
		} finally {
			target.remove();
		}
	});
});

describe('portal — a body that suspends commits late, after what the target holds', () => {
	for (const start of ['first mount', 'update'] as const) {
		it(`appends the content of a portal that suspended on ${start}`, async () => {
			const target = document.createElement('section');
			document.body.append(target);
			const pending = deferred<number>();
			const props = (open: boolean) => ({
				target,
				open,
				promise: pending.promise as Promise<number>,
			});
			const order = () => Array.from(target.children, (child) => child.className);
			try {
				const r = mount(LatePortalOrderApp, props(start === 'first mount'));
				if (start === 'update') await act(() => r.update(LatePortalOrderApp, props(true)));
				expect(r.find('.fallback').textContent).toBe('loading');
				expect(order()).toEqual(['first', 'last']);
				await act(async () => {
					pending.resolve(1);
					await pending.promise;
				});
				expect(order()).toEqual(['first', 'last', 'late']);
				r.unmount();
				expect(target.childNodes).toHaveLength(0);
			} finally {
				target.remove();
			}
		});
	}
});

describe('portal — late-commit ordering does not disturb portals already placed', () => {
	it('keeps a mounted portal in place when its update suspends and resolves', async () => {
		const target = document.createElement('section');
		document.body.append(target);
		const next = deferred<number>();
		const order = () => Array.from(target.children, (child) => child.className);
		try {
			const r = mount(MountedPortalSuspendApp, {
				target,
				promise: fulfilled('1') as unknown as Promise<number>,
			});
			expect(order()).toEqual(['a', 'b']);
			await act(() =>
				r.update(MountedPortalSuspendApp, { target, promise: next.promise as Promise<number> }),
			);
			await act(async () => {
				next.resolve(2);
				await next.promise;
			});
			expect(order()).toEqual(['a', 'b']);
			r.unmount();
			expect(target.childNodes).toHaveLength(0);
		} finally {
			target.remove();
		}
	});

	it('appends a late portal after one added meanwhile when its retry render was discarded', async () => {
		const target = document.createElement('section');
		document.body.append(target);
		const pending = deferred<number>();
		const sibling = deferred<number>();
		const tick = () => new Promise((accept) => setTimeout(accept, 0));
		const order = () => Array.from(target.children, (child) => child.className);
		const props = (open: boolean, ready: boolean, hold: boolean) => ({
			target,
			open,
			sibling: hold,
			promise: (ready ? fulfilled('1') : pending.promise) as unknown as Promise<number>,
			siblingPromise: sibling.promise as Promise<number>,
		});
		try {
			const r = mount(DiscardedRetryApp, props(false, false, false));
			expect(order()).toEqual(['b']);
			await act(() => r.update(DiscardedRetryApp, props(true, false, false)));
			expect(r.find('.fallback').textContent).toBe('loading');
			const other = mount(StaticPortalC, { target });
			expect(order()).toEqual(['b', 'c']);
			// The update makes the portal's body ready, but it also renders a sibling
			// outside the boundary that suspends, so that attempt is discarded.
			r.update(DiscardedRetryApp, props(true, true, true));
			for (let i = 0; i < 4; i++) await tick();
			expect(order()).toEqual(['b', 'c']);
			sibling.resolve(2);
			for (let i = 0; i < 6; i++) await tick();
			expect(r.findAll('.sibling')).toHaveLength(1);
			expect(order()).toEqual(['b', 'c', 'a']);
			other.unmount();
			r.unmount();
			expect(target.children).toHaveLength(0);
		} finally {
			target.remove();
		}
	});

	it('keeps a held portal when a render moving it to another target is discarded', async () => {
		const target = document.createElement('section');
		const other = document.createElement('section');
		const pending = deferred<number>();
		const sibling = deferred<number>();
		const props = {
			target,
			open: true,
			sibling: false,
			promise: pending.promise,
			siblingPromise: sibling.promise,
		};
		const r = mount(DiscardedRetryApp, { ...props, open: false });
		await act(() => r.update(DiscardedRetryApp, props));
		expect(r.find('.fallback').textContent).toBe('loading');
		// An outer sibling suspends, so the new target must never take ownership.
		r.update(DiscardedRetryApp, {
			...props,
			target: other,
			promise: Promise.resolve(1),
			sibling: true,
		});
		expect(other.childNodes).toHaveLength(0);
		await act(() => r.update(DiscardedRetryApp, props));
		await act(() => pending.resolve(1));
		expect(target.querySelector('.a')?.textContent).toBe('1');
		r.unmount();
		expect(target.childNodes).toHaveLength(0);
		expect(other.childNodes).toHaveLength(0);
	});

	it('appends a late portal after one added meanwhile when it suspends twice before resolving', async () => {
		const target = document.createElement('section');
		document.body.append(target);
		const first = deferred<number>();
		const second = deferred<number>();
		const tick = () => new Promise((accept) => setTimeout(accept, 0));
		const order = () => Array.from(target.children, (child) => child.className);
		try {
			const r = mount(TwoStagePortalApp, {
				target,
				first: first.promise as Promise<number>,
				load: () => second.promise as Promise<number>,
			});
			expect(order()).toEqual(['b']);
			first.resolve(1);
			for (let i = 0; i < 4; i++) await tick();
			const other = mount(StaticPortalC, { target });
			expect(order()).toEqual(['b', 'c']);
			second.resolve(2);
			for (let i = 0; i < 6; i++) await tick();
			expect(order()).toEqual(['b', 'c', 'a']);
			other.unmount();
			r.unmount();
			expect(target.children).toHaveLength(0);
		} finally {
			target.remove();
		}
	});

	it('appends a late Fragment portal after one mounted meanwhile', async () => {
		const target = document.createElement('section');
		document.body.append(target);
		const pending = deferred<number>();
		const order = () => Array.from(target.children, (child) => child.className);
		try {
			const r = mount(FragmentPortalSuspendApp, {
				target,
				promise: pending.promise as Promise<number>,
			});
			await act(async () => {
				pending.resolve(1);
				await pending.promise;
			});
			expect(order()).toEqual(['b', 'a', 'late']);
			r.unmount();
			expect(target.children).toHaveLength(0);
		} finally {
			target.remove();
		}
	});
});
