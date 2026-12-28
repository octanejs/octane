import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';

const DISPOSITIONS_PATH = 'packages/zag/audit/runtime-case-dispositions.json';
const ALLOWED_DISPOSITIONS = new Set(['upstream-skipped']);

/**
 * Normalize a pristine or adapted inventory path to the upstream suite basename
 * so identities can be compared one-for-one across lane roots.
 */
export function normalizedSuiteKey(file) {
	return basename(file);
}

/**
 * Stable identity key shared by pristine and adapted inventories.
 */
export function normalizedIdentityKey(test) {
	return `${normalizedSuiteKey(test.file)}\0${test.fullName}`;
}

/** The cases upstream itself skips. No case that runs on React may be set aside. */
export function loadZagRuntimeCaseDispositions(root) {
	const path = resolve(root, DISPOSITIONS_PATH);
	const ledger = JSON.parse(readFileSync(path, 'utf8'));
	if (ledger.schemaVersion !== 1) throw new Error(`${DISPOSITIONS_PATH}: schemaVersion must be 1`);
	if (!Array.isArray(ledger.cases) || ledger.cases.length === 0)
		throw new Error(`${DISPOSITIONS_PATH}: cases must be a non-empty array`);
	const seen = new Set();
	for (const entry of ledger.cases) {
		if (typeof entry.id !== 'string' || !entry.id.startsWith('runtime:'))
			throw new Error(`${DISPOSITIONS_PATH}: case id must be a runtime identity`);
		if (seen.has(entry.id)) throw new Error(`${DISPOSITIONS_PATH}: duplicate case id ${entry.id}`);
		seen.add(entry.id);
		if (!ALLOWED_DISPOSITIONS.has(entry.disposition))
			throw new Error(`${DISPOSITIONS_PATH}: unsupported disposition ${entry.disposition}`);
		for (const field of ['file', 'fullName', 'rationale']) {
			if (typeof entry[field] !== 'string' || entry[field].length === 0)
				throw new Error(`${DISPOSITIONS_PATH}: ${entry.id} requires ${field}`);
		}
	}
	return ledger;
}

function byIdentityKey(tests, label) {
	const byKey = new Map();
	for (const test of tests) {
		const key = normalizedIdentityKey(test);
		if (byKey.has(key))
			throw new Error(`duplicate ${label} identity key: ${key.replace('\0', ' :: ')}`);
		byKey.set(key, test);
	}
	return byKey;
}

function assertOneForOne(pristineTests, adaptedTests, label) {
	const pristineByKey = byIdentityKey(pristineTests, `pristine ${label}`);
	const adaptedByKey = byIdentityKey(adaptedTests, `adapted ${label}`);
	const describeMissing = function describeMissing(from, to) {
		return [...from]
			.filter(function isMissing([key]) {
				return !to.has(key);
			})
			.map(function describe([, test]) {
				return `${test.file} :: ${test.fullName}`;
			});
	};
	const missingAdapted = describeMissing(pristineByKey, adaptedByKey);
	if (missingAdapted.length > 0) {
		throw new Error(
			`adapted ${label} inventory missing one-for-one counterparts:\n${missingAdapted.join('\n')}`,
		);
	}
	const adaptedOrphans = describeMissing(adaptedByKey, pristineByKey);
	if (adaptedOrphans.length > 0) {
		throw new Error(
			`adapted ${label} inventory has identities without pristine counterparts:\n${adaptedOrphans.join('\n')}`,
		);
	}
}

/**
 * Prove every pristine identity has exactly one adapted counterpart (by suite
 * basename + fullName), that both lanes skip the same cases, and that each skip
 * is recorded with its reason.
 */
export function assertPristineAdaptedCrosswalk({ pristine, adapted, dispositions }) {
	if (!pristine?.tests || !adapted?.tests || !pristine.skippedTests || !adapted.skippedTests)
		throw new Error('zag runtime crosswalk requires pristine and adapted inventories');
	if (!dispositions?.cases) throw new Error('zag runtime crosswalk requires case dispositions');

	assertOneForOne(pristine.tests, adapted.tests, 'runtime');
	assertOneForOne(pristine.skippedTests, adapted.skippedTests, 'skip');

	const identitiesOf = function identitiesOf(entries) {
		return JSON.stringify(
			entries
				.map(function identity({ id, file, fullName }) {
					return `${id} ${file} :: ${fullName}`;
				})
				.sort(),
		);
	};
	if (identitiesOf(dispositions.cases) !== identitiesOf(pristine.skippedTests))
		throw new Error('case dispositions differ from the skipped pristine identities');

	return {
		pristine: pristine.tests.length,
		adapted: adapted.tests.length,
		upstreamSkipped: pristine.skippedTests.length,
	};
}

export function verifyZagRuntimeCrosswalk(root) {
	const pristine = JSON.parse(
		readFileSync(resolve(root, 'packages/zag/audit/pristine-runtime.json'), 'utf8'),
	);
	const adapted = JSON.parse(
		readFileSync(resolve(root, 'packages/zag/audit/adapted-runtime.json'), 'utf8'),
	);
	const dispositions = loadZagRuntimeCaseDispositions(root);
	return assertPristineAdaptedCrosswalk({ pristine, adapted, dispositions });
}
