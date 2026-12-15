import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findDeprecatedUses } from 'octane/compiler/typescript';

const directories: string[] = [];

afterEach(() => {
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});

/** A consumer project with `octane`, an `@octanejs/fixture` binding, and `react` installed. */
function project(files: Record<string, string>) {
	const root = mkdtempSync(join(tmpdir(), 'octane-deprecations-'));
	directories.push(root);
	const write = (name: string, source: string) => {
		const file = join(root, name);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, source);
		return file;
	};
	const packageFiles = (name: string, dts: string, extra: Record<string, string> = {}) => {
		const base = `node_modules/${name}`;
		write(
			`${base}/package.json`,
			JSON.stringify({
				name,
				type: 'module',
				exports: { '.': './index.d.ts' },
				types: './index.d.ts',
			}),
		);
		write(`${base}/index.d.ts`, dts);
		for (const [file, source] of Object.entries(extra)) write(`${base}/${file}`, source);
	};
	write(
		'node_modules/octane/package.json',
		JSON.stringify({
			name: 'octane',
			type: 'module',
			exports: { '.': './index.d.ts', './jsx-runtime': './jsx-runtime.d.ts' },
		}),
	);
	write('node_modules/octane/index.d.ts', 'export type OctaneNode = unknown;\n');
	write(
		'node_modules/octane/jsx-runtime.d.ts',
		`export namespace JSX {
	interface Element {
		/** @deprecated Octane elements are not promises. */
		then(onfulfilled?: undefined): never;
	}
	interface ElementChildrenAttribute { children: {} }
	interface IntrinsicElements { [name: string]: any }
}
`,
	);
	packageFiles(
		'@octanejs/fixture',
		`import type { JSX } from 'octane/jsx-runtime';
/** @deprecated Use next() instead. */
export declare function legacy(): number;
/** @deprecated */
export declare function bare(): number;
export declare function next(): number;
export interface Options {
	/** @deprecated Use tone instead. */
	color?: string;
	tone?: string;
}
export declare function configure(options: Options): void;
export declare const defaults: Options;
export declare function Panel(props: {
	/** @deprecated Use tone instead. */
	color?: string;
	tone?: string;
}): JSX.Element;
`,
	);
	packageFiles(
		'react',
		`/** @deprecated React says so. */
export declare function oldReact(): number;
`,
	);
	write(
		'tsconfig.json',
		JSON.stringify({
			compilerOptions: {
				target: 'ESNext',
				module: 'ESNext',
				moduleResolution: 'Bundler',
				jsx: 'react-jsx',
				jsxImportSource: 'octane',
				strict: true,
				noEmit: true,
				skipLibCheck: true,
				types: [],
			},
			include: ['**/*.ts', '**/*.tsx', '**/*.tsrx'],
		}),
	);
	for (const [name, source] of Object.entries(files)) write(name, source);
	return { root, file: (name: string) => join(root, name) };
}

function position(source: string, text: string) {
	const offset = source.indexOf(text);
	const before = source.slice(0, offset).split('\n');
	return { line: before.length, column: before[before.length - 1].length };
}

describe('deprecated Octane API scan', () => {
	it('reports a call to a deprecated @octanejs export and names its replacement', () => {
		const source = `import { legacy } from '@octanejs/fixture';
export const value = legacy();
`;
		const consumer = project({ 'app.tsx': source });
		const result = findDeprecatedUses({ root: consumer.root, files: [consumer.file('app.tsx')] });
		expect(result.status).toBe('ok');
		expect(result.findings).toHaveLength(1);
		expect(result.findings[0]).toMatchObject({
			code: 'OCTANE_DEPRECATED_API',
			severity: 'warning',
			file: consumer.file('app.tsx'),
			name: 'legacy',
			replacement: 'Use next() instead.',
			...position(source, 'legacy()'),
		});
		expect(result.findings[0].message).toContain('next()');
	});

	it('reports a deprecated octane member used in a .tsrx component at its authored position', () => {
		const source = `import type { JSX } from 'octane/jsx-runtime';

export function Card(props: { element: JSX.Element }) @{
	props.element.then();
	<p>{'hi'}</p>
}
`;
		const consumer = project({ 'Card.tsrx': source });
		const result = findDeprecatedUses({ root: consumer.root, files: [consumer.file('Card.tsrx')] });
		expect(result.status).toBe('ok');
		expect(result.findings).toHaveLength(1);
		expect(result.findings[0]).toMatchObject({
			name: 'then',
			file: consumer.file('Card.tsrx'),
			...position(source, 'then()'),
		});
	});

	it('reports a deprecated prop on a binding component in .tsrx JSX', () => {
		const source = `import { Panel } from '@octanejs/fixture';

export function Screen() @{
	<Panel color="red" tone="calm" />
}
`;
		const consumer = project({ 'Screen.tsrx': source });
		const result = findDeprecatedUses({
			root: consumer.root,
			files: [consumer.file('Screen.tsrx')],
		});
		expect(result.findings.map((finding) => finding.name)).toEqual(['color']);
		expect(result.findings[0]).toMatchObject({
			replacement: 'Use tone instead.',
			...position(source, 'color='),
		});
	});

	it('reports deprecated properties written as object keys, shorthand, or destructured, and shorthand values', () => {
		const source = `import { configure, defaults, legacy } from '@octanejs/fixture';
configure({ color: 'blue' });
const { color } = defaults;
configure({ color });
export const api = { legacy, color };
`;
		const consumer = project({ 'app.ts': source });
		const result = findDeprecatedUses({ root: consumer.root, files: [consumer.file('app.ts')] });
		expect(result.status).toBe('ok');
		expect(result.findings.map(({ line, column, name }) => ({ line, column, name }))).toEqual([
			{ line: 2, column: 12, name: 'color' },
			{ line: 3, column: 8, name: 'color' },
			{ line: 4, column: 12, name: 'color' },
			{ line: 5, column: 21, name: 'legacy' },
		]);
	});

	it('scans base contents in place of the files on disk and returns their uses as base', () => {
		const current = `import { next } from '@octanejs/fixture';
export const value = next();
`;
		const earlier = `import { legacy } from '@octanejs/fixture';

export const value = legacy();
`;
		const component = (call: string) => `import { legacy, next } from '@octanejs/fixture';

export function Count() @{
	const total = ${call}();
	<p>{total as number}</p>
}
`;
		const consumer = project({ 'app.ts': current, 'Count.tsrx': component('next') });
		const files = [consumer.file('app.ts'), consumer.file('Count.tsrx')];
		const result = findDeprecatedUses({
			root: consumer.root,
			files,
			base: new Map([
				[files[0], earlier],
				[files[1], component('legacy')],
			]),
		});
		expect(result.status).toBe('ok');
		expect(result.findings).toEqual([]);
		expect(result.base).toEqual([
			expect.objectContaining({ file: files[0], name: 'legacy', ...position(earlier, 'legacy()') }),
			expect.objectContaining({
				file: files[1],
				name: 'legacy',
				...position(component('legacy'), 'legacy()'),
			}),
		]);
	});

	it('does not count an import or export specifier as a use', () => {
		const consumer = project({
			'app.ts': `import { legacy } from '@octanejs/fixture';
export { legacy };
`,
		});
		const result = findDeprecatedUses({ root: consumer.root, files: [consumer.file('app.ts')] });
		expect(result).toEqual({ status: 'ok', findings: [] });
	});

	it('ignores deprecated APIs from react and from local modules', () => {
		const consumer = project({
			'local.ts': `/** @deprecated local */
export function old(): number { return 1; }
`,
			'app.tsx': `import { oldReact } from 'react';
import { old } from './local';
export const value = oldReact() + old();
`,
		});
		const result = findDeprecatedUses({ root: consumer.root, files: [consumer.file('app.tsx')] });
		expect(result).toEqual({ status: 'ok', findings: [] });
	});

	it('says no replacement is named when the tag has no text', () => {
		const consumer = project({
			'app.tsx': `import { bare } from '@octanejs/fixture';
export const value = bare();
`,
		});
		const result = findDeprecatedUses({ root: consumer.root, files: [consumer.file('app.tsx')] });
		expect(result.findings).toHaveLength(1);
		expect(result.findings[0].replacement).toBeNull();
		expect(result.findings[0].message).toContain('no replacement');
	});

	it('reports only the requested files', () => {
		const used = `import { legacy } from '@octanejs/fixture';
export const value = legacy();
`;
		const consumer = project({ 'a.tsx': used, 'b.tsx': used });
		const result = findDeprecatedUses({ root: consumer.root, files: [consumer.file('b.tsx')] });
		expect(result.findings.map((finding) => finding.file)).toEqual([consumer.file('b.tsx')]);
	});

	it('returns typescript-missing instead of throwing when no TypeScript resolves', () => {
		const consumer = project({ 'app.tsx': 'export const value = 1;\n' });
		expect(
			findDeprecatedUses({
				root: consumer.root,
				files: [consumer.file('app.tsx')],
				typescript: join(consumer.root, 'no-such-typescript'),
			}),
		).toEqual({ status: 'typescript-missing', findings: [] });
	});

	it('returns typescript-unsupported when TypeScript 7 is selected', () => {
		const consumer = project({ 'app.tsx': 'export const value = 1;\n' });
		const typescript = dirname(
			createRequire(import.meta.url).resolve('typescript-native/package.json'),
		);
		expect(
			findDeprecatedUses({ root: consumer.root, files: [consumer.file('app.tsx')], typescript }),
		).toEqual({ status: 'typescript-unsupported', findings: [] });
	});
});
