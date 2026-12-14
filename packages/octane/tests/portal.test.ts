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
