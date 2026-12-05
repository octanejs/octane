// @vitest-environment node

import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOctaneCompiler } from '../../octane/src/compiler/bundler.js';

const packageDirectory = resolve(import.meta.dirname, '..');
const packageJson = JSON.parse(readFileSync(join(packageDirectory, 'package.json'), 'utf8')) as {
	exports: Record<string, unknown>;
};

const entryPoints = Object.keys(packageJson.exports).filter(
	(entry) => entry !== './package.json' && !entry.includes('*'),
);

// The package declares every module Strong, so an application that requires Strong dependencies
// and allows none compiles every public entry point.
describe('@octanejs/base-ui in a Strong application that requires Strong dependencies', () => {
	let root: string;
	let compile: (source: string) => void;

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), 'base-ui-strong-consumer-'));
		mkdirSync(join(root, 'node_modules', '@octanejs'), { recursive: true });
		mkdirSync(join(root, 'src'));
		writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'consumer', type: 'module' }));
		symlinkSync(packageDirectory, join(root, 'node_modules', '@octanejs', 'base-ui'), 'dir');
		symlinkSync(
			resolve(packageDirectory, '../octane'),
			join(root, 'node_modules', 'octane'),
			'dir',
		);
		const compiler = createOctaneCompiler({
			root,
			strong: true,
			strongDependencies: { require: true, allow: [] },
		});
		compile = (source) => {
			compiler.transform(source, join(root, 'src', 'App.tsrx'));
		};
	});

	afterAll(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it.each(entryPoints)('compiles an import of %s', (entry) => {
		const specifier = `@octanejs/base-ui${entry.slice(1)}`;
		const source = `import * as entry from '${specifier}';\nexport function App() @{ <div>{String(Object.keys(entry).length)}</div> }\n`;
		expect(() => compile(source)).not.toThrow();
	});
});
