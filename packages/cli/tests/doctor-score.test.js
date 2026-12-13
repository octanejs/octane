import { afterEach, describe, expect, it } from 'vitest';
import { scoreColor, scoreFindings } from '../src/commands/doctor/score.js';
import { createFixture, installed, runCli } from './helpers/fixture.js';

const CATEGORY_NAMES = ['Security', 'Bugs', 'Performance', 'Accessibility', 'Maintainability'];

/**
 * @param {string} severity
 * @param {string} code
 * @param {string} [category]
 * @returns {{ severity: string, code: string, category: string }}
 */
const finding = (severity, code, category = 'Bugs') => ({ severity, code, category });

/**
 * @param {string} severity
 * @param {number} count
 * @param {string} [category]
 */
const distinct = (severity, count, category = 'Bugs') =>
	Array.from({ length: count }, (_, i) => finding(severity, `CODE_${i}`, category));

/** @param {any[]} findings */
const score = (findings) => scoreFindings(findings, []).value;

describe('doctor score', () => {
	it('scores no findings, and info findings alone, at 100', () => {
		expect(score([])).toBe(100);
		expect(score([finding('info', 'A'), finding('info', 'B')])).toBe(100);
	});

	it('costs an advisory less than a warning, and a warning less than an error', () => {
		const advisory = 100 - score([finding('advisory', 'A')]);
		const warning = 100 - score([finding('warning', 'A')]);
		const error = 100 - score([finding('error', 'A')]);
		expect(advisory).toBeGreaterThan(0);
		expect(advisory).toBeLessThan(warning);
		expect(warning).toBeLessThan(error);
	});

	it('costs one code occurring 50 times less than 50 distinct codes of the same severity', () => {
		const repeated = Array.from({ length: 50 }, () => finding('warning', 'SAME', 'Performance'));
		const spread = distinct('warning', 50, 'Performance');
		expect(score(repeated)).toBeGreaterThan(score(spread));
		expect(score(repeated)).toBeLessThan(score([finding('warning', 'SAME', 'Performance')]));
	});

	it('stops lowering a category at its cap, and never goes below 0', () => {
		const some = scoreFindings(distinct('error', 3), []);
		const many = scoreFindings(distinct('error', 300), []);
		expect(many.categories.Bugs.penalty).toBe(some.categories.Bugs.penalty);
		expect(many.categories.Bugs.penalty).toBe(many.categories.Bugs.cap);
		const everywhere = CATEGORY_NAMES.flatMap((category) => distinct('error', 300, category));
		const floor = scoreFindings(everywhere, []).value;
		expect(floor).toBeGreaterThanOrEqual(0);
		expect(floor).toBe(0);
	});

	it('gives the same score for the same findings in any order', () => {
		const findings = [
			finding('error', 'A', 'Security'),
			finding('warning', 'B', 'Bugs'),
			finding('warning', 'B', 'Bugs'),
			finding('advisory', 'C', 'Performance'),
		];
		const shuffled = [findings[2], findings[3], findings[0], findings[1]];
		expect(scoreFindings(shuffled, [])).toEqual(scoreFindings(findings, []));
	});

	it('changes colour at exactly 75 and 50', () => {
		expect(scoreColor(100)).toBe('green');
		expect(scoreColor(75)).toBe('green');
		expect(scoreColor(74)).toBe('yellow');
		expect(scoreColor(50)).toBe('yellow');
		expect(scoreColor(49)).toBe('red');
		expect(scoreColor(0)).toBe('red');
	});

	it('lists the skipped sources and the score version', () => {
		const result = scoreFindings([], [{ name: 'deprecations', reason: 'no tsconfig' }]);
		expect(result.skipped).toEqual(['deprecations']);
		expect(result.scoreVersion).toBe(1);
	});

	describe('calibration targets', () => {
		it('keeps up to three distinct advisory codes at 75 or above', () => {
			const advisories = [
				finding('advisory', 'A', 'Performance'),
				finding('advisory', 'B', 'Maintainability'),
				finding('advisory', 'C', 'Bugs'),
			];
			expect(score(advisories)).toBeGreaterThanOrEqual(75);
			const repeated = advisories.flatMap((f) => Array.from({ length: 1000 }, () => f));
			expect(score(repeated)).toBeGreaterThanOrEqual(75);
		});

		it('puts any error below 75', () => {
			for (const category of CATEGORY_NAMES) {
				expect(score([finding('error', 'E', category)])).toBeLessThan(75);
			}
		});

		it('puts errors in three categories below 50', () => {
			expect(
				score([
					finding('error', 'A', 'Security'),
					finding('error', 'B', 'Bugs'),
					finding('error', 'C', 'Performance'),
				]),
			).toBeLessThan(50);
		});
	});
});

describe('doctor --json score', () => {
	/** @type {{ cleanup: () => void }[]} */
	const fixtures = [];
	afterEach(() => {
		while (fixtures.length > 0) fixtures.pop()?.cleanup();
	});

	it('carries a score on a setup-only run, with code listed as skipped', async () => {
		const created = createFixture({
			'package.json': { name: 'app', type: 'module', dependencies: { octane: '*' } },
			...installed('vite', '8.1.5'),
		});
		fixtures.push(created);
		const result = await runCli([
			'doctor',
			'--cwd',
			created.root,
			'--only',
			'deps.octane-duplicates',
			'--json',
		]);
		const { score: reported } = result.json();
		expect(reported.value).toBeGreaterThanOrEqual(0);
		expect(reported.value).toBeLessThanOrEqual(100);
		expect(reported.scoreVersion).toBe(1);
		expect(reported.skipped).toEqual(['code']);
		expect(Object.keys(reported.categories).sort()).toEqual([...CATEGORY_NAMES].sort());
	});
});
