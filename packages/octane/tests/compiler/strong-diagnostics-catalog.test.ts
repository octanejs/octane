import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { collectDiagnostics } from '../../src/compiler/compile.js';
import {
	STRONG_DIAGNOSTIC_SECTIONS,
	STRONG_DIAGNOSTICS,
	STRONG_RECIPES,
} from '../../src/compiler/strong-diagnostics.js';
import { strongDiagnostics } from '../../src/compiler/diagnostics.js';
import { strongDocsUrl } from '../../src/compiler/docs-url.js';

const REPO = join(import.meta.dirname, '../../../..');

// Every Strong and data contract code the compiler or CLI can report, read from
// the sources that report them, so a new code cannot ship without a catalog entry.
function reportedCodes() {
	const codes = new Set<string>();
	for (const dir of [
		'packages/octane/src/compiler',
		'packages/cli/src/commands/analyze',
		'packages/cli/src/analysis',
	]) {
		for (const file of readdirSync(join(REPO, dir))) {
			if (!file.endsWith('.js') || file === 'strong-diagnostics.js') continue;
			const source = readFileSync(join(REPO, dir, file), 'utf8');
			for (const [code] of source.matchAll(/OCTANE_(?:STRONG|DATA_CONTRACT)_[A-Z0-9_]+/g)) {
				// A prefix such as `OCTANE_STRONG_` used to build or test a code.
				if (!code.endsWith('_')) codes.add(code);
			}
		}
	}
	return codes;
}

/** Strong errors, plus the hints a recipe teaches. */
function errorCodes(source: string, filename: string, hints: readonly string[] = []) {
	const { diagnostics, error } = collectDiagnostics(`"use strong";\n${source}`, filename);
	expect(error, String(error)).toBe(null);
	return diagnostics
		.filter((diagnostic) => diagnostic.severity === 'error' || hints.includes(diagnostic.code))
		.map((diagnostic) => diagnostic.code);
}

describe('Strong diagnostic catalog', () => {
	it('documents every Strong code the compiler and CLI report, and no others', () => {
		const catalogued = new Set(STRONG_DIAGNOSTICS.map((entry) => entry.code));
		const reported = reportedCodes();
		expect([...reported].filter((code) => !catalogued.has(code)).sort()).toEqual([]);
		// The one entry that is not a Strong code is the native text onChange
		// warning Strong promotes to an error.
		expect([...catalogued].filter((code) => !reported.has(code))).toEqual([
			'OCTANE_NATIVE_TEXT_ONCHANGE',
		]);
	});

	it('places every code in a known section, once', () => {
		const sections = new Set(STRONG_DIAGNOSTIC_SECTIONS.map((section) => section.id));
		const codes = STRONG_DIAGNOSTICS.map((entry) => entry.code);
		expect(new Set(codes).size).toBe(codes.length);
		for (const entry of STRONG_DIAGNOSTICS) expect(sections.has(entry.section)).toBe(true);
	});

	// A recipe is the replacement the docs, CLI, and MCP server teach for a
	// React idiom. Both halves are compiled so neither can drift from what the
	// compiler actually accepts.
	for (const recipe of STRONG_RECIPES) {
		it(`recipe ${recipe.id}: the React idiom reports its codes and the replacement compiles`, () => {
			const filename = `/src/${recipe.id}.tsrx`;
			expect([...new Set(errorCodes(recipe.before, filename, recipe.codes))].sort()).toEqual(
				[...recipe.codes].sort(),
			);
			expect(errorCodes(recipe.after, filename, recipe.codes)).toEqual([]);
		});
	}

	const CATEGORIES = ['Security', 'Bugs', 'Performance', 'Accessibility', 'Maintainability'];
	const OPT_IN_ONLY = [
		'OCTANE_STRONG_COMPAT_IMPORT',
		'OCTANE_STRONG_RENDERER_SCOPE',
		'OCTANE_STRONG_SUPPRESSION_PROP',
	];

	it('gives every code one of the five categories', () => {
		for (const entry of STRONG_DIAGNOSTICS)
			expect(CATEGORIES, entry.code).toContain(entry.category);
	});

	it('classifies every Strong code for doctor, and leaves the data section unclassified', () => {
		const optIn = STRONG_DIAGNOSTICS.filter((entry) => entry.doctor === 'opt-in-only')
			.map((entry) => entry.code)
			.sort();
		const expected = STRONG_DIAGNOSTICS.filter(
			(entry) => entry.section === 'coverage' || OPT_IN_ONLY.includes(entry.code),
		)
			.map((entry) => entry.code)
			.concat('OCTANE_NATIVE_TEXT_ONCHANGE')
			.sort();
		expect(optIn).toEqual(expected);
		for (const entry of STRONG_DIAGNOSTICS) {
			if (entry.section === 'data') expect(entry.doctor, entry.code).toBeUndefined();
			else expect(['advisory', 'opt-in-only'], entry.code).toContain(entry.doctor);
		}
		const directive = STRONG_DIAGNOSTICS.find(
			(entry) => entry.code === 'OCTANE_STRONG_DIRECTIVE_PLACEMENT',
		);
		expect(directive?.doctor).toBe('advisory');
	});

	it('exports every entry from the diagnostics subpath with its docs URL', () => {
		expect(strongDiagnostics.map((entry) => entry.code)).toEqual(
			STRONG_DIAGNOSTICS.map((entry) => entry.code),
		);
		for (const entry of strongDiagnostics) {
			expect(entry.url).toBe(strongDocsUrl(entry.code));
			expect(entry.category).toBeTruthy();
		}
	});
});
