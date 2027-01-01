import { describe, it, expect, vi } from 'vitest';
import { mount, flushEffects } from './_helpers';
import {
	act,
	Activity,
	createElement,
	createRoot,
	ErrorBoundary,
	flushSync,
	startTransition,
	useEffect,
	useLayoutEffect,
	useState,
} from '../src/index.js';
import {
	ActivityHost,
	EarlyStopSiblingReplacingActivity,
	HiddenBailAndInsertActivity,
	InsertionActivityHost,
	NestedActivity,
	NestedReplacingRootActivity,
	NestedRevealActivity,
	OrderActivity,
	ReplacingRootActivity,
	SiblingReplacingRowsActivity,
	SuspendingReplacementRoot,
	SuspenseHideOwnershipActivity,
	SuspenseInActivity,
	TextActivityHost,
} from './_fixtures/activity.tsrx';
import { UnstableActivityHost } from './_fixtures/unstable-activity.tsrx';

// Parity with React 19 <Activity mode="hidden"|"visible"> — the portable subset
// of React's Activity-test.js / ReactDOMActivity-test.js (DOM + effect lifecycle
// + state preservation; scheduler/lane/StrictMode-internal tests are excluded).

function setup(initialMode: string) {
	const log: string[] = [];
	let setN: ((u: (v: number) => number) => void) | null = null;
	const opts = {
		mode: initialMode,
		log: (s: string) => log.push(s),
		expose: (fn: any) => (setN = fn),
	};
	const r = mount(ActivityHost, opts);
	flushEffects();
	const child = () => r.container.querySelector('#child') as HTMLElement | null;
	return {
		r,
		log,
		setMode: (m: string) => {
			r.update(ActivityHost, { ...opts, mode: m });
			flushEffects();
		},
		bump: () => {
			flushSync(() => setN!((v) => v + 1));
			flushEffects();
		},
		text: () => child()?.textContent ?? null,
		display: () => child()?.style.display ?? null,
		present: () => child() != null,
	};
}

function directTextContent(element: Element): string {
	return Array.from(element.childNodes)
		.filter((node): node is Text => node.nodeType === 3)
		.map((text) => text.data)
		.join('');
}

describe('<Activity> — visible', () => {
	it('mount visible renders children and mounts effects', () => {
		const t = setup('visible');
		expect(t.log).toEqual(['render', 'mount layout', 'mount passive']);
		expect(t.text()).toBe('0');
		expect(t.display()).toBe('');
		t.r.unmount();
	});
});

describe('<Activity> — hidden', () => {
	it('mount hidden renders children + creates state but mounts NO effects, and hides the DOM', () => {
		const t = setup('hidden');
		expect(t.log).toEqual(['render']); // rendered, but no effects
		expect(t.present()).toBe(true); // DOM preserved...
		expect(t.text()).toBe('0'); // ...and rendered
		expect(t.display()).toBe('none'); // ...just visually hidden
		t.r.unmount();
	});
});

describe('<Activity> — toggling visibility', () => {
	it.each(['fresh', 'same'] as const)(
		'registers a %s descriptor fallback’s deferred effects on reveal',
		async (identity) => {
			const container = document.createElement('div');
			document.body.append(container);
			const error = new Error('hidden primary');
			const stateSlot = Symbol('state');
			const layoutSlot = Symbol('layout');
			const passiveSlot = Symbol('passive');
			let ref: HTMLButtonElement | null = null;
			let layout: number | null = null;
			let passive: number | null = null;
			const setups: number[] = [];
			const cleanups: number[] = [];
			const caught: Array<{ error: unknown; connected: boolean; layout: number | null }> = [];
			const root = createRoot(container, {
				onCaughtError: (error) =>
					caught.push({ error, connected: ref?.isConnected === true, layout }),
			});
			const attach = (node: HTMLButtonElement | null) => {
				ref = node;
			};
			function Primary(): never {
				throw error;
			}
			function Fallback() {
				const [value, setValue] = useState(0, stateSlot);
				useLayoutEffect(
					() => {
						layout = value;
						setups.push(value);
						return () => {
							layout = null;
							cleanups.push(value);
						};
					},
					[value],
					layoutSlot,
				);
				useEffect(
					() => {
						passive = value;
						return () => {
							passive = null;
						};
					},
					[value],
					passiveSlot,
				);
				return createElement('button', {
					ref: attach,
					onClick: () => setValue(value + 1),
					children: `caught:${value}`,
				});
			}
			const child = () =>
				createElement(ErrorBoundary, {
					children: createElement(Primary, {}),
					fallback: createElement(Fallback, {}),
				});
			const cached = child();
			const render = (mode: 'visible' | 'hidden') =>
				root.render(
					createElement(Activity, { mode, children: identity === 'same' ? cached : child() }),
				);
			try {
				await act(async () => render('hidden'));
				const button = container.querySelector('button')!;
				expect(button.style.display).toBe('none');
				expect(ref).toBeNull();
				expect(layout).toBeNull();
				expect(passive).toBeNull();
				expect(setups).toEqual([]);
				expect(caught).toEqual([]);

				await act(async () => render('visible'));
				expect(container.querySelector('button')).toBe(button);
				expect(button.style.display).toBe('');
				expect(ref).toBe(button);
				expect(layout).toBe(0);
				expect(passive).toBe(0);
				expect(caught).toEqual([{ error, connected: true, layout: 0 }]);

				await act(async () => button.click());
				expect(button.textContent).toBe('caught:1');
				expect(layout).toBe(1);
				expect(passive).toBe(1);
				await act(async () => render('hidden'));
				expect(ref).toBeNull();
				expect(layout).toBeNull();
				expect(passive).toBeNull();
				await act(async () => render('visible'));
				expect(container.querySelector('button')).toBe(button);
				expect(button.textContent).toBe('caught:1');
				expect(layout).toBe(1);
				expect(passive).toBe(1);
				expect(setups).toEqual([0, 1, 1]);
				expect(caught).toHaveLength(1);
				await act(async () => root.unmount());
				expect(cleanups).toEqual([0, 1, 1]);
				expect(ref).toBeNull();
				expect(layout).toBeNull();
				expect(passive).toBeNull();
				expect(container.textContent).toBe('');
			} finally {
				root.unmount();
				container.remove();
			}
		},
	);

	it('unmounts effects on hide and re-mounts them on show, preserving state + DOM', () => {
		const t = setup('visible');
		// Build up some state while visible.
		t.bump();
		t.bump();
		expect(t.text()).toBe('2');
		t.log.length = 0;

		// Hide: effect cleanups run (before the DOM is hidden); state + DOM kept.
		t.setMode('hidden');
		expect(t.log).toEqual(['render', 'unmount layout', 'unmount passive']);
		expect(t.display()).toBe('none');
		expect(t.text()).toBe('2'); // state preserved while hidden
		t.log.length = 0;

		// Show: re-render + effects re-mount; state survived the round-trip.
		t.setMode('visible');
		expect(t.log).toEqual(['render', 'mount layout', 'mount passive']);
		expect(t.display()).toBe('');
		expect(t.text()).toBe('2');
		t.r.unmount();
	});

	it('starting hidden then shown defers the first effect mount until reveal', () => {
		const t = setup('hidden');
		expect(t.log).toEqual(['render']);
		t.log.length = 0;

		t.setMode('visible');
		expect(t.log).toEqual(['render', 'mount layout', 'mount passive']);
		expect(t.display()).toBe('');
		t.r.unmount();
	});

	it('flushes a passive effect queued before the Activity hid, then disconnects it', () => {
		// React parity: pending passive effects flush BEFORE the next render begins
		// (flushPassiveEffects at the start of performWorkOnRoot/commitRoot). A
		// passive queued by a VISIBLE commit therefore mounts against the
		// still-visible tree even if the very next update hides the Activity — and
		// the hide then disconnects it (cleanup). The body never runs while the
		// subtree is hidden: the drain happens before the hide render, and
		// deactivateScope tears it straight back down.
		const log: string[] = [];
		const opts = { mode: 'visible', log: (s: string) => log.push(s), expose: () => {} };
		const r = mount(ActivityHost, opts);
		// Layout fired synchronously during mount; passive is queued, not yet run.
		expect(log).toEqual(['render', 'mount layout']);

		// Hide BEFORE the passive queue drains. The queued passive mounts (visible
		// tree) as part of processing the hide, then the hide disconnects both
		// effects. (The extra 'render' is octane's eager hidden prerender.)
		r.update(ActivityHost, { ...opts, mode: 'hidden' });
		flushEffects();
		expect(log).toEqual([
			'render',
			'mount layout',
			'mount passive',
			'render',
			'unmount layout',
			'unmount passive',
		]);

		// On reveal the effects re-mount — the hide/flush interleaving above must
		// not leave the slot wedged.
		log.length = 0;
		r.update(ActivityHost, { ...opts, mode: 'visible' });
		flushEffects();
		expect(log).toEqual(['render', 'mount layout', 'mount passive']);
		r.unmount();
	});

	it('re-renders while hidden (updates DOM) without running effects', () => {
		const t = setup('hidden');
		t.log.length = 0;
		// Bump state while hidden — DOM must update (prerender) but no effects.
		t.bump();
		expect(t.text()).toBe('1'); // DOM updated while hidden
		expect(t.display()).toBe('none');
		expect(t.log).toEqual(['render']); // re-rendered, still no effects
		t.r.unmount();
	});

	it('re-hides a root independently replaced by descendant state, then restores it', () => {
		let setBefore!: (value: boolean) => void;
		const expose = (setter: typeof setBefore) => (setBefore = setter);
		const r = mount(ReplacingRootActivity, { mode: 'hidden', expose });
		flushEffects();
		expect((r.find('#activity-before') as HTMLElement).style.display).toBe('none');

		flushSync(() => setBefore(false));
		flushEffects();
		expect(r.container.querySelector('#activity-before')).toBeNull();
		expect((r.find('#activity-after') as HTMLElement).style.display).toBe('none');

		r.update(ReplacingRootActivity, { mode: 'visible', expose });
		flushEffects();
		expect((r.find('#activity-after') as HTMLElement).style.display).toBe('');
		r.unmount();
	});

	it('keeps every root that sibling descendants replace in one commit hidden', () => {
		let setFirst!: (value: boolean) => void;
		let setFail!: (value: boolean) => void;
		let setLast!: (value: boolean) => void;
		const props = {
			mode: 'hidden',
			exposeFirst: (setter: typeof setFirst) => (setFirst = setter),
			exposeFail: (setter: typeof setFail) => (setFail = setter),
			exposeLast: (setter: typeof setLast) => (setLast = setter),
		};
		const r = mount(SiblingReplacingRowsActivity, props);
		flushEffects();
		const display = (selector: string) => (r.find(selector) as HTMLElement).style.display;

		flushSync(() => {
			setFirst(false);
			setFail(true);
			setLast(false);
		});
		flushEffects();
		expect(display('#first-after')).toBe('none');
		expect(display('#row-fallback')).toBe('none');
		expect(display('#last-after')).toBe('none');

		r.update(SiblingReplacingRowsActivity, { ...props, mode: 'visible' });
		flushEffects();
		expect(display('#first-after')).toBe('');
		expect(display('#row-fallback')).toBe('');
		expect(display('#last-after')).toBe('');
		r.unmount();
	});

	it('still hides an inserted hidden root if a later commit op stops the commit early', () => {
		let setFirst!: (value: boolean) => void;
		let setTrigger!: (value: boolean) => void;
		let setLast!: (value: boolean) => void;
		const never = new Promise<string>(() => {});
		const container = document.createElement('div');
		document.body.appendChild(container);
		const root = createRoot(container);
		let detached = false;
		root.render(EarlyStopSiblingReplacingActivity, {
			exposeFirst: (setter: typeof setFirst) => (setFirst = setter),
			exposeTrigger: (setter: typeof setTrigger) => (setTrigger = setter),
			exposeLast: (setter: typeof setLast) => (setLast = setter),
			onDetach: () => {
				detached = true;
				startTransition(() => {
					root.render(SuspendingReplacementRoot, { promise: never });
				});
			},
		});
		flushEffects();

		flushSync(() => {
			setFirst(false);
			setTrigger(false);
			setLast(false);
		});
		flushEffects();

		expect(detached).toBe(true);
		const firstAfter = container.querySelector('#first-after') as HTMLElement | null;
		expect(firstAfter).not.toBeNull();
		expect(container.querySelector('#last-after')).toBeNull();
		expect(firstAfter!.style.display).toBe('none');

		root.unmount();
		container.remove();
	});
});

describe('<Activity> — nested', () => {
	it('an inner visible Activity inside a hidden outer mounts nothing until the outer reveals', () => {
		const log: string[] = [];
		const opts = { outer: 'hidden', inner: 'visible', log: (s: string) => log.push(s) };
		const r = mount(NestedActivity, opts);
		flushEffects();
		// Outer hidden → inner renders but no effects, even though inner is visible.
		expect(log).toEqual(['render inner']);
		expect((r.container.querySelector('#inner') as HTMLElement).style.display).toBe('none');
		log.length = 0;

		// Reveal the outer → inner effects finally mount.
		r.update(NestedActivity, { ...opts, outer: 'visible' });
		flushEffects();
		expect(log).toEqual(['render inner', 'mount inner']);
		expect((r.container.querySelector('#inner') as HTMLElement).style.display).toBe('');
		r.unmount();
	});

	it('keeps a replacement hidden until both nested Activities reveal', () => {
		let setBefore!: (value: boolean) => void;
		const expose = (setter: typeof setBefore) => (setBefore = setter);
		const props = { outer: 'hidden', inner: 'hidden', expose };
		const r = mount(NestedReplacingRootActivity, props);
		flushEffects();

		flushSync(() => setBefore(false));
		flushEffects();
		expect((r.find('#activity-after') as HTMLElement).style.display).toBe('none');

		r.update(NestedReplacingRootActivity, { ...props, outer: 'visible' });
		flushEffects();
		expect((r.find('#activity-after') as HTMLElement).style.display).toBe('none');

		r.update(NestedReplacingRootActivity, {
			...props,
			outer: 'visible',
			inner: 'visible',
		});
		flushEffects();
		expect((r.find('#activity-after') as HTMLElement).style.display).toBe('');
		r.unmount();
	});

	it('retains Activity hiding across a nested Suspense retry', () => {
		let setStatus!: (value: string) => void;
		const expose = (setter: typeof setStatus) => (setStatus = setter);
		const props = { mode: 'hidden', expose, promise: new Promise<string>(() => {}) };
		const r = mount(SuspenseInActivity, props);
		flushEffects();

		flushSync(() => setStatus('pending'));
		flushEffects();
		expect((r.find('#activity-pending') as HTMLElement).style.display).toBe('none');

		// The never-resolving promise does not settle. State inside the hidden
		// primary instead makes the next retry complete and reveal that primary.
		flushSync(() => setStatus('other'));
		flushEffects();
		expect(r.container.querySelector('#activity-pending')).toBeNull();
		expect((r.find('#activity-other') as HTMLElement).style.display).toBe('none');

		r.update(SuspenseInActivity, { ...props, mode: 'visible' });
		flushEffects();
		expect((r.find('#activity-other') as HTMLElement).style.display).toBe('');
		r.unmount();
	});

	it('restores authored display and text after Activity and Suspense reveal', () => {
		let setStage!: (value: string) => void;
		const expose = (setter: typeof setStage) => (setStage = setter);
		const props = { mode: 'hidden', expose, promise: new Promise<string>(() => {}) };
		const r = mount(SuspenseHideOwnershipActivity, props);
		flushEffects();

		// This render inserts the styled element and text before a later sibling
		// suspends. Suspense hides them before Activity's post-render hide sees them.
		flushSync(() => setStage('pending'));
		flushEffects();
		expect((r.find('#activity-owner-pending') as HTMLElement).style.display).toBe('none');

		// Retry without resolving the promise. Suspense reveals its primary, but
		// Activity remains an owner and must keep it hidden.
		flushSync(() => setStage('other'));
		flushEffects();
		const owned = r.find('#activity-owned-display') as HTMLElement;
		expect(owned.style.display).toBe('none');
		expect(directTextContent(r.find('#host'))).toBe('');

		r.update(SuspenseHideOwnershipActivity, { ...props, mode: 'visible' });
		flushEffects();
		expect(owned.style.display).toBe('inline-flex');
		expect(directTextContent(r.find('#host'))).toBe('authored text');
		expect((r.find('#activity-stable-display') as HTMLElement).style.display).toBe('inline-grid');
		r.unmount();
	});

	it('keeps Suspense content hidden when Activity reveals first', () => {
		let setStage!: (value: string) => void;
		const expose = (setter: typeof setStage) => (setStage = setter);
		const props = { mode: 'hidden', expose, promise: new Promise<string>(() => {}) };
		const r = mount(SuspenseHideOwnershipActivity, props);
		flushEffects();

		flushSync(() => setStage('pending'));
		flushEffects();
		r.update(SuspenseHideOwnershipActivity, { ...props, mode: 'visible' });
		flushEffects();

		// Activity released first: the fallback is visible, but Suspense still owns
		// the connected primary and must keep its stable host hidden.
		expect((r.find('#activity-owner-pending') as HTMLElement).style.display).toBe('');
		const stable = r.find('#activity-stable-display') as HTMLElement;
		expect(stable.style.display).toBe('none');

		flushSync(() => setStage('other'));
		flushEffects();
		expect(r.container.querySelector('#activity-owner-pending')).toBeNull();
		expect(stable.style.display).toBe('inline-grid');
		expect((r.find('#activity-owned-display') as HTMLElement).style.display).toBe('inline-flex');
		r.unmount();
	});

	it('re-hides output introduced by an async Suspense resume', async () => {
		let setStage!: (value: string) => void;
		let resolve!: (value: string) => void;
		const promise = new Promise<string>((done) => (resolve = done));
		const expose = (setter: typeof setStage) => (setStage = setter);
		const props = { mode: 'hidden', expose, promise };
		const r = mount(SuspenseHideOwnershipActivity, props);
		flushEffects();

		flushSync(() => setStage('pending'));
		flushEffects();
		resolve('resolved');
		// On a slow machine, the retry can need more than one slice. Look after every task, so that
		// content that is visible at first doesn't go unnoticed.
		const resolved = await vi.waitFor(() => r.find('#activity-resolved-display') as HTMLElement, {
			interval: 0,
		});
		flushEffects();

		expect(resolved.style.display).toBe('none');
		expect(directTextContent(r.find('#host'))).toBe('');

		r.update(SuspenseHideOwnershipActivity, { ...props, mode: 'visible' });
		flushEffects();
		expect(resolved.style.display).toBe('block');
		expect(directTextContent(r.find('#host'))).toBe('authored textresolved text');
		r.unmount();
	});
});

describe('<Activity> — bare text child', () => {
	// A direct text node has no box and can't take display:none. Hiding must blank
	// its data instead, or the text stays visible while the subtree is "hidden".
	const host = (r: any) => r.container.querySelector('#host') as HTMLElement;

	it('mount hidden hides bare text (data blanked); not visible in the DOM', () => {
		const r = mount(TextActivityHost, { mode: 'hidden', text: 'secret' });
		flushEffects();
		expect(host(r).textContent).toBe(''); // text node blanked
		r.unmount();
	});

	it('mount visible shows the text', () => {
		const r = mount(TextActivityHost, { mode: 'visible', text: 'secret' });
		flushEffects();
		expect(host(r).textContent).toBe('secret');
		r.unmount();
	});

	it('toggling restores the text on show and re-hides on hide', () => {
		const r = mount(TextActivityHost, { mode: 'visible', text: 'secret' });
		flushEffects();
		expect(host(r).textContent).toBe('secret');

		r.update(TextActivityHost, { mode: 'hidden', text: 'secret' });
		expect(host(r).textContent).toBe('');

		r.update(TextActivityHost, { mode: 'visible', text: 'secret' });
		expect(host(r).textContent).toBe('secret');
		r.unmount();
	});
});

describe('<Activity> — nested reveal (conformance)', () => {
	// Per Activity-test.js:1362 "reveal an outer Activity boundary without revealing an
	// inner one". Both hidden → reveal the outer while the inner stays hidden → only the
	// outer subtree's effects mount; the still-hidden inner's do not.
	it('revealing the outer Activity does not mount a still-hidden inner one', () => {
		const log: string[] = [];
		const opts = { outer: 'hidden', inner: 'hidden', log: (s: string) => log.push(s) };
		const r = mount(NestedRevealActivity, opts);
		flushEffects();
		expect(log).toEqual([]); // both hidden → no effects mounted

		// Reveal outer; inner stays hidden.
		r.update(NestedRevealActivity, { ...opts, outer: 'visible' });
		flushEffects();
		expect(log).toEqual(['Mount Outer']); // ONLY the outer; inner is still hidden

		// Now reveal the inner too.
		r.update(NestedRevealActivity, { outer: 'visible', inner: 'visible', log: opts.log });
		flushEffects();
		expect(log).toEqual(['Mount Outer', 'Mount Inner']);
		r.unmount();
	});
});

describe('<Activity> — effect cleanup order on hide (conformance)', () => {
	// Per Activity-test.js "passive effects are unmounted on hide in the same order as
	// during a deletion: parent before child" (and child-first on mount/reveal).
	it('mounts child-first and tears down parent-first on hide', () => {
		const log: string[] = [];
		const opts = { mode: 'visible', log: (s: string) => log.push(s) };
		const r = mount(OrderActivity, opts);
		flushEffects();
		expect(log).toEqual(['mount child', 'mount parent']); // child-first on mount
		log.length = 0;

		r.update(OrderActivity, { ...opts, mode: 'hidden' });
		flushEffects();
		expect(log).toEqual(['unmount parent', 'unmount child']); // parent-first on hide
		r.unmount();
	});
});

describe('<Activity> — insertion effects stay connected while hidden (conformance)', () => {
	function setupInsertion() {
		const log: string[] = [];
		let setN: ((u: (v: number) => number) => void) | null = null;
		const opts = {
			mode: 'visible',
			log: (s: string) => log.push(s),
			expose: (fn: any) => (setN = fn),
		};
		const r = mount(InsertionActivityHost, opts);
		flushEffects();
		return {
			r,
			log,
			setMode: (m: string) => {
				r.update(InsertionActivityHost, { ...opts, mode: m });
				flushEffects();
			},
			bump: () => {
				flushSync(() => setN!((v) => v + 1));
				flushEffects();
			},
		};
	}

	// Per Activity-test.js:1428 — 'insertion effects are not disconnected when the
	// visibility changes'. Hiding destroys layout (and passive) effects but leaves
	// insertion effects connected; revealing recreates layout effects but does NOT
	// re-fire the still-connected insertion effect.
	it('hide runs no insertion cleanup; reveal does not re-fire it', () => {
		const t = setupInsertion();
		expect(t.log).toEqual(['insertion mount 0', 'layout mount']);
		t.log.length = 0;

		t.setMode('hidden');
		expect(t.log).toEqual(['layout cleanup']); // insertion untouched
		t.log.length = 0;

		t.setMode('visible');
		expect(t.log).toEqual(['layout mount']); // insertion not re-fired
		t.r.unmount();
		// A real unmount DOES tear the insertion effect down — destroys fire in
		// hook declaration order (insertion is declared before layout).
		expect(t.log).toEqual(['layout mount', 'insertion cleanup 0', 'layout cleanup']);
	});

	// Per Activity-test.js:1428 — an update WHILE hidden still fires the
	// (deps-changed) insertion effect: the hidden subtree is pre-rendered and its
	// styles must track it. Layout/passive stay silent until reveal.
	it('a deps-changed update while hidden still cycles the insertion effect', () => {
		const t = setupInsertion();
		t.setMode('hidden');
		t.log.length = 0;

		t.bump(); // n: 0 → 1 while hidden
		expect(t.log).toEqual(['insertion cleanup 0', 'insertion mount 1']);
		t.log.length = 0;

		t.setMode('visible');
		// Reveal recreates the layout effect only — the insertion effect is
		// already current for n=1.
		expect(t.log).toEqual(['layout mount']);
		t.r.unmount();
	});

	it('keeps bailed hidden Activity DOM hidden, re-hides newly mounted rows, and rolls back insertion effects on sibling suspension', async () => {
		const log: string[] = [];
		const r = mount(HiddenBailAndInsertActivity, {
			urgent: 'a',
			query: 'v1',
			items: [0],
			promise: null,
			log: (s: string) => log.push(s),
		});
		flushEffects();
		expect(log).toEqual(['ins:v1']);
		const rows = () => Array.from(r.container.querySelectorAll<HTMLElement>('.ins-row'));
		expect(rows().map((el) => [el.textContent, el.style.display])).toEqual([['v1:0', 'none']]);

		// Urgent parent update where memoized hidden child bails out (zero DOM ops inside Activity).
		log.length = 0;
		r.update(HiddenBailAndInsertActivity, {
			urgent: 'b',
			query: 'v1',
			items: [0],
			promise: null,
			log: (s: string) => log.push(s),
		});
		flushEffects();
		expect(r.container.querySelector('#urgent-out')!.textContent).toBe('b');
		expect(log).toEqual([]);
		expect(rows().map((el) => [el.textContent, el.style.display])).toEqual([['v1:0', 'none']]);

		// Hidden update that mounts additional rows must still re-hide every new row.
		r.update(HiddenBailAndInsertActivity, {
			urgent: 'b',
			query: 'v2',
			items: [0, 1, 2],
			promise: null,
			log: (s: string) => log.push(s),
		});
		flushEffects();
		expect(log).toEqual(['ins-clean:v1', 'ins:v2']);
		expect(rows().map((el) => [el.textContent, el.style.display])).toEqual([
			['v2:0', 'none'],
			['v2:1', 'none'],
			['v2:2', 'none'],
		]);

		// Hidden update whose render suspends after useInsertionEffect must withhold the
		// insertion effect and roll back its deps so the resolved retry fires it cleanly.
		log.length = 0;
		let resolve!: () => void;
		const promise = new Promise<void>((res) => {
			resolve = res;
		});
		r.update(HiddenBailAndInsertActivity, {
			urgent: 'b',
			query: 'v3',
			items: [0, 1, 2],
			promise,
			log: (s: string) => log.push(s),
		});
		flushEffects();
		expect(log).toEqual([]);

		await act(async () => {
			resolve();
			await promise;
		});
		expect(log).toEqual(['ins-clean:v2', 'ins:v3']);
		expect(rows().map((el) => [el.textContent, el.style.display])).toEqual([
			['v3:0', 'none'],
			['v3:1', 'none'],
			['v3:2', 'none'],
		]);
		r.unmount();
	});
});

describe('unstable_Activity alias', () => {
	it('compiles and hides/reveals like Activity (React experimental-channel ports)', () => {
		const r = mount(UnstableActivityHost, { mode: 'visible' });
		const child = () => r.container.querySelector('#ua-child') as HTMLElement | null;
		expect(child()).not.toBeNull();
		expect(child()!.style.display).toBe('');
		r.update(UnstableActivityHost, { mode: 'hidden' });
		flushEffects();
		expect(child()).not.toBeNull(); // state/DOM preserved...
		expect(child()!.style.display).toBe('none'); // ...just visually hidden
		r.update(UnstableActivityHost, { mode: 'visible' });
		flushEffects();
		expect(child()!.style.display).toBe('');
		r.unmount();
	});
});
