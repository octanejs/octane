import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { planAdaptedFiles, validateUpstreamLock } from '../react-port/materialize-lib.mjs';
import {
	assertPristineAdaptedCrosswalk,
	loadZagRuntimeCaseDispositions,
	verifyZagRuntimeCrosswalk,
} from './zag-runtime-crosswalk.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function readInventory(relativePath) {
	return JSON.parse(readFileSync(resolve(REPO, relativePath), 'utf8'));
}

test('committed zag inventories satisfy the pristine→adapted crosswalk', () => {
	const summary = verifyZagRuntimeCrosswalk(REPO);
	assert.equal(summary.pristine, 128);
	assert.equal(summary.adapted, 128);
	assert.equal(summary.upstreamSkipped, 1);
});

test('case dispositions record exactly the cases upstream skips', () => {
	const pristine = readInventory('packages/zag/audit/pristine-runtime.json');
	const dispositions = loadZagRuntimeCaseDispositions(REPO);
	assert.deepEqual(
		dispositions.cases.map(function idOf(entry) {
			return entry.id;
		}),
		pristine.skippedTests.map(function idOf(test) {
			return test.id;
		}),
	);
});

test('the StrictMode suites run on both lanes', () => {
	for (const lane of ['pristine', 'adapted']) {
		const { tests } = readInventory(`packages/zag/audit/${lane}-runtime.json`);
		for (const suite of ['/strict-mode.test.tsx', '/watch-effect-strict.test.tsx']) {
			const cases = tests.filter(function inSuite(test) {
				return test.file.endsWith(suite);
			});
			assert.equal(cases.length, 6, `${lane} ${suite}`);
		}
	}
});

test('omitting a portable adapted identity fails the crosswalk', () => {
	const pristine = readInventory('packages/zag/audit/pristine-runtime.json');
	const adapted = readInventory('packages/zag/audit/adapted-runtime.json');
	const dispositions = loadZagRuntimeCaseDispositions(REPO);
	assert.throws(function omit() {
		assertPristineAdaptedCrosswalk({
			pristine,
			adapted: { ...adapted, tests: adapted.tests.slice(1) },
			dispositions,
		});
	}, /missing one-for-one counterparts/);
});

test('renaming a portable adapted identity fails the crosswalk', () => {
	const pristine = readInventory('packages/zag/audit/pristine-runtime.json');
	const adapted = readInventory('packages/zag/audit/adapted-runtime.json');
	const dispositions = loadZagRuntimeCaseDispositions(REPO);
	const renamed = {
		...adapted,
		tests: adapted.tests.map(function renameFirst(test, index) {
			if (index !== 0) return test;
			return { ...test, fullName: `${test.fullName} (renamed)` };
		}),
	};
	assert.throws(function rename() {
		assertPristineAdaptedCrosswalk({ pristine, adapted: renamed, dispositions });
	}, /missing one-for-one counterparts/);
});

test('skipping a portable adapted identity fails the crosswalk', () => {
	const pristine = readInventory('packages/zag/audit/pristine-runtime.json');
	const adapted = readInventory('packages/zag/audit/adapted-runtime.json');
	const dispositions = loadZagRuntimeCaseDispositions(REPO);
	const [first, ...tests] = adapted.tests;
	const skippedTests = [...adapted.skippedTests, { ...first, mode: 'skip', rationale: 'none' }];
	assert.throws(function skip() {
		assertPristineAdaptedCrosswalk({
			pristine,
			adapted: { ...adapted, tests, skippedTests },
			dispositions,
		});
	}, /missing one-for-one counterparts/);
});

test('dropping a skip disposition fails the crosswalk', () => {
	const pristine = readInventory('packages/zag/audit/pristine-runtime.json');
	const adapted = readInventory('packages/zag/audit/adapted-runtime.json');
	const dispositions = loadZagRuntimeCaseDispositions(REPO);
	assert.throws(function dropDisposition() {
		assertPristineAdaptedCrosswalk({
			pristine,
			adapted,
			dispositions: { ...dispositions, cases: dispositions.cases.slice(1) },
		});
	}, /differ from the skipped pristine identities/);
});

test('committed zag lock and patch set cover the pinned adapted surface', function lockCoverage() {
	const lock = validateUpstreamLock(
		JSON.parse(readFileSync(resolve(REPO, 'packages/zag/audit/upstream.lock.json'), 'utf8')),
	);
	assert.equal(lock.identity.packageName, '@zag-js/react');
	assert.equal(lock.identity.version, '2.0.0-next.9');
	const planned = planAdaptedFiles(lock);
	assert.deepEqual(
		planned.map(function targetOf(entry) {
			return entry.targetPath;
		}),
		[
			'tests/upstream/activity.test.tsx',
			'tests/upstream/bindable.test.ts',
			'tests/upstream/machine.test.ts',
			'tests/upstream/nested-states.test.ts',
			'tests/upstream/pre-start-events.test.tsx',
			'tests/upstream/query-input.test.tsx',
			'tests/upstream/registry.test.tsx',
			'tests/upstream/render.ts',
			'tests/upstream/replaces.test.tsx',
			'tests/upstream/stable-apis.test.ts',
			'tests/upstream/strict-mode.test.tsx',
			'tests/upstream/unmount-before-start.test.tsx',
			'tests/upstream/watch-effect-strict.test.tsx',
			'tests/upstream/watch-effect.test.tsx',
		],
	);
	// The lock's mechanical rewrites cover zag's whole adaptation: every mapped
	// file regenerates as pristine bytes plus rewrites, with no patch or skip.
	assert.ok(!existsSync(resolve(REPO, 'packages/zag/audit/upstream-patches')));
	assert.deepEqual(
		lock.adaptedRewrites.map(function findOf(rewrite) {
			return rewrite.find;
		}),
		[
			'"@testing-library/react"',
			'from "../src"',
			'from "react-dom"',
			'from "react"',
			'from "../../../machines/query-input/src"',
			'fireEvent.change(',
		],
	);
});

test('tampering the committed zag lock fails validation', function lockTamperRejected() {
	const lock = JSON.parse(
		readFileSync(resolve(REPO, 'packages/zag/audit/upstream.lock.json'), 'utf8'),
	);
	lock.files[0].gitBlob = 'f'.repeat(40);
	assert.throws(function tampered() {
		validateUpstreamLock(lock);
	}, /fingerprint does not match/);
});
