import semver from 'semver';

// Minor and patch are optional so that partial ranges (`>=22`, `^8.0`) parse.
const VERSION = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?/;

/**
 * @typedef {{ parts: [number, number, number], prerelease: string | null }} Version
 */

/**
 * @param {string} input
 * @returns {Version | null}
 */
export function parseVersion(input) {
	const match = VERSION.exec(String(input).trim());
	if (!match) return null;
	return {
		parts: [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)],
		prerelease: match[4] ?? null,
	};
}

/**
 * @param {Version} a
 * @param {Version} b
 * @returns {-1 | 0 | 1}
 */
export function compareVersions(a, b) {
	for (let i = 0; i < 3; i++) {
		if (a.parts[i] !== b.parts[i]) return a.parts[i] < b.parts[i] ? -1 : 1;
	}
	if (a.prerelease === b.prerelease) return 0;
	if (a.prerelease === null) return 1;
	if (b.prerelease === null) return -1;
	const left = a.prerelease.split('.');
	const right = b.prerelease.split('.');
	for (let i = 0; i < Math.max(left.length, right.length); i++) {
		if (left[i] === undefined) return -1;
		if (right[i] === undefined) return 1;
		if (left[i] === right[i]) continue;
		const leftNumeric = /^\d+$/.test(left[i]);
		const rightNumeric = /^\d+$/.test(right[i]);
		if (leftNumeric && rightNumeric) return BigInt(left[i]) < BigInt(right[i]) ? -1 : 1;
		if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
		return left[i] < right[i] ? -1 : 1;
	}
	return 0;
}

/**
 * @param {Version} version
 * @param {string} operator
 * @param {Version} target
 * @returns {boolean}
 */
function test(version, operator, target) {
	const order = compareVersions(version, target);
	switch (operator) {
		case '>=':
			return order >= 0;
		case '>':
			return order > 0;
		case '<=':
			return order <= 0;
		case '<':
			return order < 0;
		default:
			return order === 0;
	}
}

/**
 * Let semver expand partial ranges and wildcards into comparator sets. Keep
 * comparing prerelease identifiers here so large numeric components retain
 * their precision. Unknown ranges (e.g. workspace links) stay unverified.
 *
 * @param {string} version
 * @param {string} range
 * @returns {boolean | null}
 */
export function satisfies(version, range) {
	const current = parseVersion(version);
	if (!current) return null;

	const trimmed = String(range).trim();
	if (trimmed === 'latest') return true;

	let parsed;
	try {
		// Match init's prerelease policy so >=0.0.0 isn't simplified to '*'.
		parsed = new semver.Range(trimmed, { includePrerelease: true });
	} catch {
		return null;
	}

	return parsed.set.some((comparators) =>
		comparators.every((comparator) => {
			if (comparator.value === '') return true;
			const target = parseVersion(comparator.semver.version);
			return target !== null && test(current, comparator.operator, target);
		}),
	);
}
