import { afterEach, expect, it } from 'vitest';
import { createScope, type Scope } from 'octane/signals';

// Independently authored Octane subscription contracts for graph scenarios in
// https://github.com/johnsoncodehk/reactive-framework-test-suite/tree/d51175a574a81a59864e82a76d717eeb0a10987f
// Alien's eager effects and nested cleanup ownership are not emulated here.
const scopes: Scope[] = [];
function owner() {
	const scope = createScope({ scopeKey: `subscription-${scopes.length}` });
	scopes.push(scope);
	return scope;
}
afterEach(() => {
	for (const scope of scopes.splice(0)) scope.dispose();
});

it('keeps sibling projections live when another projection leaves and rejoins a source', () => {
	const scope = owner();
	const enabled$ = scope.signal$('enabled', true);
	const source$ = scope.signal$('source', 2);
	const selected$ = scope.derived$('selected', () => (enabled$.get() ? source$.get() * 3 : -1));
	const sibling$ = scope.derived$('sibling', () => source$.get() + 10);
	const selections: number[] = [];
	const siblings: number[] = [];
	selected$.subscribe(() => selections.push(selected$.get()));
	sibling$.subscribe(() => siblings.push(sibling$.get()));
	expect([selected$.get(), sibling$.get()]).toEqual([6, 12]);
	enabled$.set(false);
	source$.set(4);
	expect([selected$.get(), sibling$.get()]).toEqual([-1, 14]);
	enabled$.set(true);
	source$.set(5);
	expect(selections).toEqual([-1, 12, 15]);
	expect(siblings).toEqual([14, 15]);
});

it('removes queued subscriptions inside a batch without dropping surviving delivery', () => {
	const scope = owner();
	const source$ = scope.signal$('source', 1);
	const view$ = scope.derived$('view', () => source$.get() * 4);
	const removed: number[] = [];
	const kept: number[] = [];
	const stop = view$.subscribe(() => removed.push(view$.get()));
	view$.subscribe(() => kept.push(view$.get()));
	scope.batch(() => {
		source$.set(2);
		stop();
		stop();
		source$.set(3);
	});
	source$.set(4);
	expect(removed).toEqual([]);
	expect(kept).toEqual([12, 16]);
	const replacement: number[] = [];
	view$.subscribe(() => replacement.push(view$.get()));
	expect(view$.get()).toBe(16);
	source$.set(5);
	expect(replacement).toEqual([20]);
	expect(kept).toEqual([12, 16, 20]);
});

it('can stop during its own callback and continue reading without resubscribing', () => {
	const scope = owner();
	const first$ = scope.signal$('first', 0);
	const second$ = scope.signal$('second', 10);
	const pair$ = scope.derived$('pair', () => `${first$.get()}:${second$.get()}`);
	const seen: string[] = [];
	const stop = pair$.subscribe(() => {
		stop();
		seen.push(pair$.get());
	});
	first$.set(1);
	second$.set(20);
	first$.set(2);
	expect(seen).toEqual(['1:10']);
	expect(pair$.get()).toBe('2:20');
});

it.each([false, true])(
	'stopping during a dependency read preserves its sibling (unchanged=%s)',
	(unchanged) => {
		const scope = owner();
		const source$ = scope.signal$('source', 0);
		let stop = () => {};
		const view$ = scope.derived$('view', () => {
			const value = source$.get();
			if (value === 1) stop();
			return unchanged ? 0 : value;
		});
		const removed: number[] = [];
		const kept: number[] = [];
		stop = view$.subscribe(() => removed.push(view$.get()));
		view$.subscribe(() => kept.push(view$.get()));
		source$.set(1);
		source$.set(2);
		expect(removed).toEqual([]);
		expect(kept).toEqual(unchanged ? [] : [1, 2]);
		expect(view$.get()).toBe(unchanged ? 0 : 2);
	},
);

it('a stable branch does not hide a changed branch at a subscribed join', () => {
	const scope = owner();
	const source$ = scope.signal$('source', 1);
	const parity$ = scope.derived$('parity', () => source$.get() % 2);
	const scaled$ = scope.derived$('scaled', () => source$.get() * 10);
	const join$ = scope.derived$('join', () => `${parity$.get()}:${scaled$.get()}`);
	const seen: string[] = [];
	join$.subscribe(() => seen.push(join$.get()));
	scope.batch(() => {
		source$.set(2);
		source$.set(3);
	});
	source$.set(5);
	expect(seen).toEqual(['1:30', '1:50']);
	expect(join$.get()).toBe('1:50');
});

it('reorders repeated dependency reads without losing either live source', () => {
	const scope = owner();
	const reverse$ = scope.signal$('reverse', false);
	const left$ = scope.signal$('left', 'L');
	const right$ = scope.signal$('right', 'R');
	const pair$ = scope.derived$('pair', () =>
		reverse$.get()
			? `${right$.get()}${left$.get()}${right$.get()}`
			: `${left$.get()}${right$.get()}${left$.get()}`,
	);
	const seen: string[] = [];
	pair$.subscribe(() => seen.push(pair$.get()));
	reverse$.set(true);
	left$.set('A');
	right$.set('B');
	reverse$.set(false);
	left$.set('C');
	expect(seen).toEqual(['RLR', 'RAR', 'BAB', 'ABA', 'CBC']);
});

it('a stopped last subscriber does not retire a scope-owned producer', () => {
	const scope = owner();
	const source$ = scope.signal$('source', 1);
	const view$ = scope.derived$('view', () => source$.get() + 1);
	const old: number[] = [];
	const stop = view$.subscribe(() => old.push(view$.get()));
	stop();
	source$.set(5);
	expect(view$.get()).toBe(6);
	const next: number[] = [];
	view$.subscribe(() => next.push(view$.get()));
	source$.set(6);
	expect(old).toEqual([]);
	expect(next).toEqual([7]);
});

it('single-pass dirty propagation handles triangles and direct-after-indirect batches', () => {
	const scope = owner();
	const a$ = scope.signal$('a', 1);
	const b$ = scope.signal$('b', 10);
	const parity$ = scope.derived$('parity', () => a$.get() % 2);
	const combined$ = scope.derived$('combined', () => parity$.get() + b$.get());
	const triA$ = scope.derived$('triA', () => a$.get() * 2);
	const triB$ = scope.derived$('triB', () => a$.get() + triA$.get());
	const seenCombined: number[] = [];
	const seenTri: number[] = [];
	combined$.subscribe(() => seenCombined.push(combined$.get()));
	triB$.subscribe(() => seenTri.push(triB$.get()));
	expect(combined$.get()).toBe(11);
	expect(triB$.get()).toBe(3);

	// a$ marks combined$ PENDING via parity$ (which stays 1), then b$ directly marks combined$ DIRTY.
	scope.batch(() => {
		a$.set(3);
		b$.set(20);
	});
	expect(seenCombined).toEqual([21]);
	expect(seenTri).toEqual([9]);
	expect(combined$.get()).toBe(21);
	expect(triB$.get()).toBe(9);
});

it('recovers deep dependency checks after a throwing computation mid-chain', () => {
	const scope = owner();
	const toggle$ = scope.signal$(null, false);
	const input$ = scope.signal$(null, 1);
	let chain$: ReturnType<typeof scope.derived$<number>> = scope.derived$(null, () => {
		if (toggle$.get()) throw new Error('boom');
		return input$.get();
	});
	for (let i = 0; i < 12; i++) {
		const prev$ = chain$;
		chain$ = scope.derived$(null, () => prev$.get() + 1);
	}
	const observed: Array<number | string> = [];
	chain$.subscribe(() => {
		try {
			observed.push(chain$.get());
		} catch (error) {
			observed.push((error as Error).message);
		}
	});
	expect(chain$.get()).toBe(13);

	// Ready -> error -> recovery back to the same value must notify both transitions.
	toggle$.set(true);
	expect(() => chain$.get()).toThrow('boom');
	toggle$.set(false);
	expect(chain$.get()).toBe(13);
	input$.set(5);
	expect(chain$.get()).toBe(17);
	expect(observed).toEqual(['boom', 13, 17]);
});

it('keyless computed subscriptions honor Object.is for -0/+0 and NaN', () => {
	const scope = owner();
	const raw$ = scope.signal$(null, 0);
	const mirror$ = scope.derived$(null, () => raw$.get());
	const seen: number[] = [];
	const stop = mirror$.subscribe(() => seen.push(mirror$.get()));
	try {
		raw$.set(-0);
		raw$.set(-0);
		raw$.set(Number.NaN);
		raw$.set(Number.NaN);
		raw$.set(0);
		expect(seen.length).toBe(3);
		expect(Object.is(seen[0], -0)).toBe(true);
		expect(Number.isNaN(seen[1])).toBe(true);
		expect(Object.is(seen[2], 0)).toBe(true);
	} finally {
		stop();
	}
});

it('cached single-owner provenance does not leak across multi-owner derived signals', () => {
	const scopeA = owner();
	const scopeB = owner();
	const scopeC = owner();
	const a$ = scopeA.signal$('a', 1);
	const b$ = scopeB.signal$('b', 2);
	const failA$ = scopeC.signal$('failA', false);
	const failBoth$ = scopeC.signal$('failBoth', false);
	const onlyA$ = scopeC.derived$('onlyA', () => {
		if (failA$.get()) throw new Error('onlyA-fail');
		return a$.get();
	});
	const both$ = scopeC.derived$('both', () => {
		if (failBoth$.get()) throw new Error('both-fail');
		return a$.get() + b$.get();
	});
	expect(onlyA$.get()).toBe(1);
	expect(both$.get()).toBe(3);

	// Enter failure state so both nodes retain their last ready provenance.
	failA$.set(true);
	failBoth$.set(true);
	expect(onlyA$.latest(-1)).toBe(1);
	expect(both$.latest(-1)).toBe(3);

	// Retiring scopeB must revoke both$'s retained value without affecting onlyA$.
	scopeB.dispose();
	expect(onlyA$.latest(-1)).toBe(1);
	expect(() => both$.latest(-1)).toThrow();
});

it('fast scope retirement notifies foreign subscribers on deep internal chains and preserves snapshots', () => {
	const scopeA = owner();
	const scopeB = owner();
	const a0$ = scopeA.signal$('a0', 1);
	const a1$ = scopeA.derived$('a1', () => a0$.get() + 1);
	const a2$ = scopeA.derived$('a2', () => a1$.get() + 1);
	expect(a2$.get()).toBe(3);
	// Snapshot builds storedState; a subsequent fast-path write must drop it.
	expect(a0$.snapshot()).toMatchObject({ status: 'ready', value: 1 });
	a0$.set(10);
	expect(a0$.snapshot()).toMatchObject({ status: 'ready', value: 12 - 2 });

	const foreign$ = scopeB.derived$('foreign', () => a2$.get() + 100);
	let notified = 0;
	foreign$.subscribe(() => {
		notified++;
	});
	expect(foreign$.get()).toBe(112);

	scopeA.dispose();
	expect(notified).toBe(1);
	expect(() => foreign$.get()).toThrow();
});

it('rejects Unicode whitespace keys while accepting non-ASCII keys', () => {
	const scope = owner();
	expect(() => scope.signal$('\u00a0', 1)).toThrow(TypeError);
	expect(() => scope.signal$('   \t\n', 1)).toThrow(TypeError);
	const alpha$ = scope.signal$('α', 42);
	expect(alpha$.get()).toBe(42);
});

it('single-leaf propagation fast path handles inner writes and unchanged derived values', () => {
	const scope = owner();
	const count$ = scope.signal$(null, 0);
	const sign$ = scope.derived$(null, () => (count$.get() > 0 ? 1 : 0));
	const seen: number[] = [];
	scope.effect(() => {
		const v = sign$.get();
		seen.push(v);
		// Trigger an inner write inside the effect on the first transition to 1.
		if (v === 1 && count$.get() === 1) count$.set(2);
	});
	expect(seen).toEqual([0]);
	count$.set(1);
	// count$ moved 0 -> 1 (sign$ 0 -> 1, effect ran and wrote count$ = 2),
	// then sign$ stayed 1 so the effect must not run a third time.
	expect(seen).toEqual([0, 1]);
	expect(count$.get()).toBe(2);

	const obsSeen: number[] = [];
	const keyedSrc$ = scope.signal$('src', 1);
	const clamped$ = scope.derived$('clamped', () => Math.min(keyedSrc$.get(), 5));
	clamped$.subscribe(() => {
		obsSeen.push(clamped$.get());
	});
	expect(clamped$.get()).toBe(1);
	keyedSrc$.set(5);
	keyedSrc$.set(10); // clamped$ remains 5: single-leaf observer must stay silent
	keyedSrc$.set(2);
	expect(obsSeen).toEqual([5, 2]);
});

it('interoperates across mixed keyless and keyed chains via prototype dispatch', () => {
	const scope = owner();
	const keylessSrc$ = scope.signal$(null, 1);
	const keyedMid$ = scope.derived$('mid', () => keylessSrc$.get() * 10);
	const keylessLeaf$ = scope.derived$(null, () => keyedMid$.get() + 1);
	const effectValues: number[] = [];
	scope.effect(() => {
		effectValues.push(keylessLeaf$.get());
	});
	expect(effectValues).toEqual([11]);

	const keyedSrc$ = scope.signal$('ksrc', 2);
	const keylessMid$ = scope.derived$(null, () => keyedSrc$.get() + 3);
	const keyedLeaf$ = scope.derived$('kleaf', () => keylessMid$.get() * 2);
	const observed: number[] = [];
	keyedLeaf$.subscribe(() => {
		observed.push(keyedLeaf$.get());
	});
	expect(keyedLeaf$.get()).toBe(10);

	keylessSrc$.set(4);
	keyedSrc$.set(7);
	expect(effectValues).toEqual([11, 41]);
	expect(observed).toEqual([20]);
});

it('preserves cold-state wakeups across plain flag resets and resolves on retirement', async () => {
	const scope = owner();
	const mode$ = scope.signal$('mode', 'plain');
	let releasePending: (() => void) | undefined;
	const pending = new Promise<void>((resolve) => {
		releasePending = resolve;
	});
	const value$ = scope.derived$('val', () => {
		if (mode$.get() === 'pending') throw pending;
		return mode$.get().length;
	});
	expect(value$.get()).toBe(5);
	mode$.set('pending');
	const snap = value$.snapshot();
	expect(snap.status).toBe('pending');
	// Settle back to a plain value; cold state was allocated and REACTIVE_HAS_COLD must stay set.
	mode$.set('ok');
	expect(value$.get()).toBe(2);
	// Enter pending again, then retire the scope: retireNodeCold must run and clean up.
	mode$.set('pending');
	let thrown: unknown;
	try {
		value$.get();
	} catch (err) {
		thrown = err;
	}
	expect(typeof (thrown as PromiseLike<unknown>)?.then).toBe('function');
	let wakeupSettled = false;
	const watched = Promise.resolve(thrown).then(() => {
		wakeupSettled = true;
	});
	scope.dispose();
	await watched;
	expect(wakeupSettled).toBe(true);
	releasePending?.();
});

it('runs returned cleanup and unlinks deps when an effect stops itself during execution', () => {
	const scope = owner();
	const count$ = scope.signal$(null, 0);
	let cleanups = 0;
	let runs = 0;
	let stop: (() => void) | undefined;
	stop = scope.effect(() => {
		runs++;
		const v = count$.get();
		if (v === 1) {
			stop!();
			// Read after self-stop must not leave an active link behind.
			count$.get();
			return () => {
				cleanups++;
			};
		}
	});
	expect(runs).toBe(1);
	expect(cleanups).toBe(0);
	count$.set(1);
	expect(runs).toBe(2);
	expect(cleanups).toBe(1);
	// Subsequent writes must not re-run the stopped effect or re-run cleanup.
	count$.set(2);
	expect(runs).toBe(2);
	expect(cleanups).toBe(1);
});
