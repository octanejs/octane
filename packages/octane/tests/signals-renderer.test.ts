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
} from 'octane/signals/renderer';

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
