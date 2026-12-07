// @vitest-environment node

import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { expect, it } from 'vitest';
import { collectGarbage } from './_helpers.js';

it('releases rendered signal handles on native engines that trace WeakMap values strongly', async () => {
	const { outputFiles } = await build({
		stdin: {
			resolveDir: import.meta.dirname,
			contents: `
				import { createScope } from 'octane/signals';
				import { createKeylessScope } from 'octane/signals/core';
				import { createNativeReadCollector } from 'octane/signals/renderer';

				const collector = createNativeReadCollector(() => {});
				export function render(keyed) {
					const scope = (keyed ? createScope : createKeylessScope)({ scopeKey: 'example' });
					const count = scope.signal$(keyed ? 'count' : null, 1);
					const twice = scope.derived$(keyed ? 'twice' : null, () => count.get() * 2);
					const token = collector.beginRender({});
					const values = [count.get(), twice.get()];
					collector.endRender(token);
					scope.dispose();
					return { values, refs: [new WeakRef(count), new WeakRef(twice)] };
				}
			`,
		},
		conditions: ['octane-valdi'],
		bundle: true,
		format: 'cjs',
		platform: 'neutral',
		target: 'es2016',
		write: false,
		define: { 'process.env.NODE_ENV': '"production"' },
	});

	// Model collectors that keep a value alive through its map even when the
	// value is the only thing left referring to its own key. Limit this to the
	// bundled renderer's realm, including its downleveled private fields.
	class TracingMap extends WeakMap<object, unknown> {
		private readonly values = new Set<unknown>();

		override set(key: object, value: unknown) {
			this.values.delete(super.get(key));
			this.values.add(value);
			return super.set(key, value);
		}

		override delete(key: object) {
			this.values.delete(super.get(key));
			return super.delete(key);
		}
	}

	const module = {
		exports: {} as { render(keyed: boolean): { values: number[]; refs: WeakRef<object>[] } },
	};
	runInNewContext(outputFiles[0].text, { module, WeakMap: TracingMap });
	const results = [module.exports.render(true), module.exports.render(false)];
	await collectGarbage();
	for (const { values, refs } of results) {
		expect(values).toEqual([1, 2]);
		expect(refs.map((ref) => ref.deref())).toEqual([undefined, undefined]);
	}
	// Keep the same signal graph alive across collection.
	expect(module.exports.render(true).values).toEqual([1, 2]);
});
