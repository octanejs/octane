import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compilerDiagnostics, strongDiagnostics } from '../../src/compiler/diagnostics.js';
import {
	COMPILER_DIAGNOSTIC_SECTIONS,
	COMPILER_DIAGNOSTICS,
} from '../../src/compiler/compiler-diagnostics.js';
import { STRONG_DIAGNOSTICS } from '../../src/compiler/strong-diagnostics.js';

const REPO = join(import.meta.dirname, '../../../..');

// `OCTANE_*` names that are not diagnostic codes: platform and config tables,
// environment variables, regular expressions, and test-only switches.
const NOT_DIAGNOSTICS = new Set([
	'OCTANE_PLATFORM',
	'OCTANE_COMPILE_ASSERT_LOC',
	'OCTANE_COMPILE_FROZEN_AST',
	'OCTANE_HOOK_SLOT_BASE__',
	'OCTANE_DEPENDENCY_FIELDS',
	'OCTANE_RUNTIME_REQUESTS',
	'OCTANE_NO_SLOT',
	'OCTANE_REPO_ROOT',
	'OCTANE_DOCTOR_NODE',
	'OCTANE_PRAGMA',
	'OCTANE_NAMED_IMPORT',
]);

/** Source files under `dir`, skipping the CLI's generated data. */
function sources(dir: string): string[] {
	return readdirSync(join(REPO, dir), { withFileTypes: true }).flatMap((entry) => {
		const path = `${dir}/${entry.name}`;
		if (entry.isDirectory()) return entry.name === 'data' ? [] : sources(path);
		return /\.(?:js|mjs)$/.test(entry.name) ? [path] : [];
	});
}

// Every `OCTANE_*` name the compiler or CLI source mentions: a diagnostic's
// `code`, an `error.code` assignment, a code constant, or a wrapper code. A
// mention that is not a diagnostic goes on NOT_DIAGNOSTICS, so a new code
// cannot ship without a catalog entry. Names that end in `_`, such as
// `OCTANE_STRONG_`, are prefixes used to build or test a code.
function reportedCodes() {
	const codes = new Set<string>();
	for (const file of [...sources('packages/octane/src/compiler'), ...sources('packages/cli/src')]) {
		if (file.endsWith('/strong-diagnostics.js') || file.endsWith('/compiler-diagnostics.js')) {
			continue;
		}
		const source = readFileSync(join(REPO, file), 'utf8');
		for (const [code] of source.matchAll(/(?<![A-Za-z0-9_])OCTANE_[A-Z0-9_]+/g)) {
			if (!code.endsWith('_') && !NOT_DIAGNOSTICS.has(code)) codes.add(code);
		}
	}
	return codes;
}

describe('compiler diagnostic catalog', () => {
	it('documents every non-Strong code the compiler and CLI report, and no others', () => {
		const catalogued = new Set(COMPILER_DIAGNOSTICS.map((entry) => entry.code));
		const documented = new Set([...catalogued, ...STRONG_DIAGNOSTICS.map((entry) => entry.code)]);
		const reported = reportedCodes();
		expect([...reported].filter((code) => !documented.has(code)).sort()).toEqual([]);
		expect([...catalogued].filter((code) => !reported.has(code))).toEqual([]);
	});

	it('keeps each code in one catalog, and Strong holds only its own and two others', () => {
		const strong = new Set(STRONG_DIAGNOSTICS.map((entry) => entry.code));
		expect(COMPILER_DIAGNOSTICS.filter((entry) => strong.has(entry.code))).toEqual([]);
		expect([...strong].filter((code) => !/^OCTANE_(?:STRONG|DATA_CONTRACT)_/.test(code))).toEqual([
			'OCTANE_NATIVE_TEXT_ONCHANGE',
		]);
	});

	it('places every code in a known section and one of the five categories, once', () => {
		const sections = new Set(COMPILER_DIAGNOSTIC_SECTIONS.map((section) => section.id));
		const codes = COMPILER_DIAGNOSTICS.map((entry) => entry.code);
		expect(new Set(codes).size).toBe(codes.length);
		for (const entry of COMPILER_DIAGNOSTICS) {
			expect(sections.has(entry.section), entry.code).toBe(true);
			expect(['Security', 'Bugs', 'Performance', 'Accessibility', 'Maintainability']).toContain(
				entry.category,
			);
			expect(['error', 'warning', 'hint']).toContain(entry.severity);
		}
	});

	it('exports every entry from the diagnostics subpath with its docs URL', () => {
		expect(compilerDiagnostics.map((entry) => entry.code)).toEqual(
			COMPILER_DIAGNOSTICS.map((entry) => entry.code),
		);
		for (const entry of compilerDiagnostics) {
			expect(entry.url).toBe(
				`https://octanejs.dev/docs/compiler-diagnostics#${entry.code.toLowerCase().replaceAll('_', '-')}`,
			);
		}
		expect(strongDiagnostics.length).toBeGreaterThan(0);
	});

	it('renders an anchor for every entry on the compiler diagnostics page', () => {
		const page = readFileSync(
			join(REPO, 'website/src/content/docs/compiler-diagnostics.mdx'),
			'utf8',
		);
		for (const entry of COMPILER_DIAGNOSTICS) {
			expect(page, entry.code).toContain(`id="${entry.code.toLowerCase().replaceAll('_', '-')}"`);
		}
	});

	it('carries every entry into the CLI snapshot', () => {
		const snapshot = JSON.parse(
			readFileSync(join(REPO, 'packages/cli/src/data/octane-data.json'), 'utf8'),
		);
		expect(Object.keys(snapshot.compilerDiagnostics ?? {}).sort()).toEqual(
			COMPILER_DIAGNOSTICS.map((entry) => entry.code).sort(),
		);
	});
});
