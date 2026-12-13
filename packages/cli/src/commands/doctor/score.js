/**
 * Octane's own doctor score: offline, deterministic, and versioned. The formula
 * is documented in `website/src/content/docs/cli.mdx`; change `SCORE_VERSION`
 * whenever the formula or any constant below changes.
 */

export const SCORE_VERSION = 1;

/** The five score categories, in the order the breakdown lists them. */
export const SCORE_CATEGORIES = [
	'Security',
	'Bugs',
	'Performance',
	'Accessibility',
	'Maintainability',
];

/** What one distinct code costs, by severity. */
export const SEVERITY_WEIGHT = { error: 30, warning: 6, advisory: 2, info: 0 };

/** A code seen `n` times also costs `OCCURRENCE_WEIGHT * log10(n)`. */
export const OCCURRENCE_WEIGHT = 1;

/** The most one category can take off the score. */
export const CATEGORY_CAP = 40;

/** Scores at or above these read as green and yellow; below the second, red. */
export const GREEN_FROM = 75;
export const YELLOW_FROM = 50;

/**
 * @typedef {Object} Score
 * @property {number} value 0-100
 * @property {number} scoreVersion
 * @property {Record<string, { penalty: number, cap: number }>} categories
 * @property {string[]} skipped names of the sources the score did not cover
 */

/**
 * @param {{ severity: string, code: string, category: string }[]} findings
 * @param {{ name: string }[]} skipped
 * @returns {Score}
 */
export function scoreFindings(findings, skipped) {
	/** @type {Map<string, { severity: string, category: string, count: number }>} */
	const codes = new Map();
	for (const { severity, code, category } of findings) {
		const key = `${category}\0${code}`;
		const seen = codes.get(key);
		if (seen) {
			seen.count++;
			// A code's weight is its highest severity, so input order cannot matter.
			if (weight(severity) > weight(seen.severity)) seen.severity = severity;
		} else {
			codes.set(key, { severity, category, count: 1 });
		}
	}

	/** @type {Record<string, { penalty: number, cap: number }>} */
	const categories = {};
	for (const category of SCORE_CATEGORIES) categories[category] = { penalty: 0, cap: CATEGORY_CAP };
	for (const { severity, category, count } of codes.values()) {
		const base = weight(severity);
		if (base === 0 || !categories[category]) continue;
		categories[category].penalty += base + OCCURRENCE_WEIGHT * Math.log10(count);
	}
	let total = 0;
	for (const entry of Object.values(categories)) {
		entry.penalty = Math.round(Math.min(entry.penalty, entry.cap) * 100) / 100;
		total += entry.penalty;
	}

	return {
		value: Math.max(0, Math.round(100 - total)),
		scoreVersion: SCORE_VERSION,
		categories,
		skipped: [...new Set(skipped.map((s) => s.name))].sort(),
	};
}

/** @param {string} severity */
function weight(severity) {
	return SEVERITY_WEIGHT[/** @type {keyof typeof SEVERITY_WEIGHT} */ (severity)] ?? 0;
}

/**
 * @param {number} value
 * @returns {'green' | 'yellow' | 'red'}
 */
export function scoreColor(value) {
	return value >= GREEN_FROM ? 'green' : value >= YELLOW_FROM ? 'yellow' : 'red';
}
