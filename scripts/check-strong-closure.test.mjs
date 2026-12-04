import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findStrongClosureViolations } from './check-strong-closure.mjs';

function fixturePackage(t, strong, files) {
	const directory = mkdtempSync(path.join(tmpdir(), 'strong-closure-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ octane: { strong } }));
	for (const [name, source] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
		writeFileSync(path.join(directory, name), source);
	}
	return directory;
}

test('file and directory entries close over each other', (t) => {
	const directory = fixturePackage(t, ['src/entry.ts', 'src/dir/'], {
		'src/entry.ts': [
			"import { a } from './dir/a';",
			"import b from './dir/nested/b.js';",
			"export * from './dir';",
		].join('\n'),
		'src/dir/a.tsrx': "export { entry } from '../entry';",
		'src/dir/nested/b.ts': 'export default 1;',
		'src/dir/index.ts': "import '../entry.ts';",
		'src/other.ts': "import './undeclared';",
		'src/undeclared.ts': '',
	});
	assert.deepEqual(findStrongClosureViolations(directory), []);
});

test('type-only imports and re-exports do not count', (t) => {
	const directory = fixturePackage(t, ['src/entry.ts'], {
		'src/entry.ts': [
			"import type { A } from './undeclared';",
			"import type * as Types from './undeclared';",
			'import type {',
			'\tB,',
			'\tC,',
			"} from './undeclared';",
			"import { type D, type E } from './undeclared';",
			"export type { F } from './undeclared';",
			"export type * from './undeclared';",
			"export { type G } from './undeclared';",
			"// import { h } from './undeclared';",
			"/* export * from './undeclared'; */",
			"const sample = `import { i } from './undeclared';`;",
			"export type J = import('./undeclared').J;",
			"import styles from './styles.css';",
			"import { k } from '../../outside';",
			"import { l } from 'package';",
			"export const from = './undeclared';",
		].join('\n'),
		'src/undeclared.ts': '',
		'src/styles.css': '',
	});
	assert.deepEqual(findStrongClosureViolations(directory), []);
});

test('reports each declared module that loads an undeclared one', (t) => {
	const directory = fixturePackage(t, ['src/declared'], {
		'src/declared/mixed.ts': "import { type A, b } from '../undeclared';",
		'src/declared/default-named-type.ts': "import type from '../undeclared';",
		'src/declared/default-and-type.ts': "import x, { type Y } from '../undeclared';",
		'src/declared/side-effect.tsx': "import '../undeclared/index.js';",
		'src/declared/reexport.tsrx': "export * as all from '..';",
		'src/undeclared.ts': '',
		'src/undeclared/index.ts': '',
		'src/index.ts': '',
	});
	assert.deepEqual(findStrongClosureViolations(directory), [
		'src/declared/default-and-type.ts -> src/undeclared.ts',
		'src/declared/default-named-type.ts -> src/undeclared.ts',
		'src/declared/mixed.ts -> src/undeclared.ts',
		'src/declared/reexport.tsrx -> src/index.ts',
		'src/declared/side-effect.tsx -> src/undeclared/index.ts',
	]);
});

test('a whole-package declaration has nothing to close over', (t) => {
	const directory = fixturePackage(t, true, { 'src/a.ts': "import './b';", 'src/b.ts': '' });
	assert.deepEqual(findStrongClosureViolations(directory), []);
});
