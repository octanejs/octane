// @vitest-environment node
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { build } from 'esbuild';
import { compile } from 'octane/compiler';
import { expect, it } from 'vitest';

it.each([false, true])(
	'bundles the transition scheduler unless navigation opts out (%s)',
	async (optOut) => {
		const file = resolve(import.meta.dirname, '../src/Transitioner.tsrx');
		const { code } = compile(readFileSync(file, 'utf8'), file, { mode: 'client', dev: false });
		const result = await build({
			stdin: { contents: code, resolveDir: dirname(file), loader: 'ts' },
			bundle: true,
			define: {
				'process.env.NODE_ENV': '"production"',
				...(optOut && { __OCTANE_TANSTACK_ROUTER_TRANSITIONS__: 'false' }),
			},
			platform: 'browser',
			format: 'esm',
			minifySyntax: true,
			write: false,
		});
		const text = result.outputFiles[0]!.text;
		expect(text).toContain('useTransitioner');
		expect(/function (?:runTransition|beginTransitionSlice)\(/.test(text)).toBe(!optOut);
	},
);
