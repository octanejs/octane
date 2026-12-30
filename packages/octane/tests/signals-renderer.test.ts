// @vitest-environment node
import { expect, it } from 'vitest';
import {
	__derivedAt,
	__derivedViews,
	createScope,
	runWithSignalOwner,
	signal$,
} from 'octane/signals';
import {
	attachNativeReadWitnesses,
	createNativeReadCollector,
	getCanonicalBindingHandle,
	registerSignalDeclarationStage,
	resolveCurrentSignalHandle,
	validateNativeReadWitness,
	type NativeReadSource,
	type NativeReadWitness,
} from 'octane/signals/renderer';
// Custom renderers report native reads from their own sources; the shared
// read protocol is the module that reaches the collector's observer.
import { reportNativeRead } from '../src/signals/read-protocol.js';

it('binds a scoped cell without a current owner and invalidates a replayed memo', () => {
	const scope = createScope({ scopeKey: 'snapshot' });
	try {
		const value$ = scope.signal$('value', 1);
		const binding$ = getCanonicalBindingHandle(resolveCurrentSignalHandle(value$));
		const reads = new Set<NativeReadSource>();
		const collector = createNativeReadCollector((_, source) => reads.add(source));
		const witnesses = attachNativeReadWitnesses(collector);
		const frame = collector.beginRender({});
		const token = witnesses.beginWitness();
		expect(binding$.get()).toBe(1);
		const witness = witnesses.finishWitness(token, true);
		collector.endRender(frame);
		expect(validateNativeReadWitness(witness)).toBe(true);

		reads.clear();
		const next = collector.beginRender({});
		witnesses.replay(witness);
		collector.endRender(next);
		expect(reads.size).toBeGreaterThan(0);
		value$.set(2);
		expect(validateNativeReadWitness(witness)).toBe(false);
	} finally {
		scope.dispose();
	}
});

it('keeps memo witness reads apart from render owners across nested scopes, warm plans, and replays', () => {
	const sources = Array.from({ length: 7 }, (_, id) => ({
		id,
		getVersion: () => 1,
		subscribe: () => () => {},
	}));
	const name = (source: NativeReadSource) => (source as unknown as { id: number }).id;
	const owner = { name: 'owner' };
	const child = { name: 'child' };
	const log: [string, number, number][] = [];
	const collector = createNativeReadCollector((reader, source, version) =>
		log.push([(reader as { name: string }).name, name(source), version]),
	);
	const witnesses = attachNativeReadWitnesses(collector);
	const read = (id: number, version = 1) => reportNativeRead(sources[id], version);
	const reads = (witness: NativeReadWitness | null) =>
		witness === null
			? null
			: [...witness.reads].map(([source, version]) => [name(source), version]);

	const render = collector.beginRender(owner);
	const body = collector.beginScope(owner);
	const outer = witnesses.beginWitness();
	const inner = witnesses.beginWitness();
	read(0);
	read(1);
	const innerWitness = witnesses.finishWitness(inner, true);
	// Another owner's scope, a nested render of the same owner, and a suspended
	// region all keep their reads out of the open witness.
	const other = collector.beginScope(child);
	read(4);
	collector.endScope(other);
	const nestedRender = collector.beginRender(owner);
	read(5);
	collector.endRender(nestedRender);
	const suspended = collector.suspend();
	read(6);
	collector.resume(suspended);
	read(2);
	const outerWitness = witnesses.finishWitness(outer, true);

	// A warm plan collects without the requesting owner, including reads from a
	// compiled scope it calls; a component rendered inside it owns its reads.
	const warm = witnesses.beginWitness(true);
	const helper = collector.beginScope({ name: 'helper' });
	read(3);
	collector.endScope(helper);
	const childRender = collector.beginRender(child);
	read(3, 2);
	collector.endRender(childRender);
	const laterHelper = collector.beginScope({ name: 'helper' });
	read(5, 2);
	collector.endScope(laterHelper);
	const warmWitness = witnesses.finishWitness(warm, true);

	witnesses.replay(innerWitness);
	collector.endScope(body);
	collector.endRender(render);

	expect(reads(innerWitness)).toEqual([
		[0, 1],
		[1, 1],
	]);
	expect(reads(outerWitness)).toEqual([
		[0, 1],
		[1, 1],
		[2, 1],
	]);
	expect(reads(warmWitness)).toEqual([
		[3, 1],
		[5, 2],
	]);
	expect(log).toEqual([
		['owner', 0, 1],
		['owner', 1, 1],
		['child', 4, 1],
		['owner', 5, 1],
		['owner', 2, 1],
		['child', 3, 2],
		['owner', 0, 1],
		['owner', 1, 1],
	]);
	expect(collector.isDetached()).toBe(false);
});

it('still requires an owner for module descriptors', () => {
	const value$ = signal$('initial', { key: 'module' });
	expect(() => resolveCurrentSignalHandle(value$)).toThrow(/active signal owner|#158/);
});

it.each([false, true])(
	'binds staged declarations to the committed value (discarded: %s)',
	(discarded) => {
		__derivedViews();
		const scope = createScope({ scopeKey: 'staged' });
		try {
			runWithSignalOwner(scope, () => {
				const declare$ = (label: string) =>
					resolveCurrentSignalHandle(__derivedAt('i:label', () => label));
				const committed$ = declare$('before');
				expect(committed$.get()).toBe('before');
				let settle!: (discarded: boolean) => void;
				registerSignalDeclarationStage(() => ({
					settle: (callback) => {
						settle = callback;
					},
				}));
				const pending$ = declare$('next');
				const binding$ = getCanonicalBindingHandle(pending$);
				expect(pending$.get()).toBe('next');
				expect(binding$.get()).toBe('before');
				settle(discarded);
				expect(binding$.get()).toBe(discarded ? 'before' : 'next');
			});
		} finally {
			registerSignalDeclarationStage(() => undefined);
			scope.dispose();
		}
	},
);
