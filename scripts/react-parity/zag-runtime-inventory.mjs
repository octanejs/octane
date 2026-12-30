#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { collectVitestTests } from './collect-vitest-tests.mjs';
import {
	compareTestIdentities,
	summarizeRuntimeInventories,
	toPortablePath,
} from './harness-lib.mjs';
import { inventoryFromIdentities, runPristineUpstreamSuite } from './zag-pristine-runtime.mjs';
import {
	assertPristineAdaptedCrosswalk,
	loadZagRuntimeCaseDispositions,
	normalizedIdentityKey,
} from './zag-runtime-crosswalk.mjs';
import { renderTypeInventories } from './zag-types-lib.mjs';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function writeInventory(destination, inventory) {
	const absolute = resolve(root, destination);
	mkdirSync(dirname(absolute), { recursive: true });
	writeFileSync(absolute, `${JSON.stringify(inventory, null, '\t')}\n`);
	const count = Array.isArray(inventory.tests)
		? `${inventory.tests.length} tests, ${inventory.skippedTests?.length ?? 0} skipped upstream`
		: `${inventory.assertionGroups?.length ?? 0} assertion groups`;
	console.log(`${destination}: ${count}`);
}

const pristine = runPristineUpstreamSuite({ repoRoot: root });
if (pristine.status !== 0) {
	process.stderr.write(pristine.stdout);
	process.stderr.write(pristine.stderr);
	throw new Error('Zag pristine upstream suite failed while generating inventory');
}
const dispositions = loadZagRuntimeCaseDispositions(root);
const rationales = new Map(
	dispositions.cases.map(function byIdentity(entry) {
		return [normalizedIdentityKey(entry), entry.rationale];
	}),
);
function rationaleOf(test) {
	const rationale = rationales.get(normalizedIdentityKey(test));
	if (!rationale) throw new Error(`unreviewed upstream skip: ${test.file} :: ${test.fullName}`);
	return rationale;
}
const pristineInventory = inventoryFromIdentities(pristine.identities, {
	project: 'zag-pristine',
	roots: ['packages/zag/upstream'],
	rationaleOf,
});
writeInventory('packages/zag/audit/pristine-runtime.json', pristineInventory);

const adaptedRoot = 'packages/zag/tests/upstream';
const adaptedInventory = inventoryFromIdentities(
	(await collectVitestTests(root, 'zag'))
		.map(function mapCollected(test) {
			return {
				file: toPortablePath(relative(root, test.file)),
				fullName: test.name.replaceAll(' > ', ' '),
				status: test.mode === 'run' ? 'passed' : 'skipped',
			};
		})
		.filter(function keepAdapted(test) {
			return test.file.startsWith(`${adaptedRoot}/`);
		}),
	{ project: 'zag', roots: [adaptedRoot], rationaleOf },
);
writeInventory('packages/zag/audit/adapted-runtime.json', adaptedInventory);

const wrapperListed = JSON.parse(
	execFileSync(
		process.execPath,
		['node_modules/vitest/vitest.mjs', 'list', '--project', 'zag-pristine', '--json'],
		{ cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
	),
);
const wrapperTests = wrapperListed
	.map(function mapListed(test) {
		const relativeFile = toPortablePath(relative(root, test.file));
		const fullName = test.name.replaceAll(' > ', ' ');
		return {
			id: `runtime:${createHash('sha256')
				.update(`${relativeFile}\0${fullName}`)
				.digest('hex')
				.slice(0, 16)}`,
			file: relativeFile,
			fullName,
		};
	})
	.sort(compareTestIdentities);
writeInventory('packages/zag/audit/pristine-wrapper-runtime.json', {
	schemaVersion: 1,
	project: 'zag-pristine',
	roots: ['packages/zag/tests'],
	files: [
		...new Set(
			wrapperTests.map(function fileOf(test) {
				return test.file;
			}),
		),
	],
	tests: wrapperTests,
});

const crosswalk = assertPristineAdaptedCrosswalk({
	pristine: pristineInventory,
	adapted: adaptedInventory,
	dispositions,
});
console.log('runtimeCrosswalk', JSON.stringify(crosswalk, null, 2));
console.log(
	'adaptedRuntimeSummary',
	JSON.stringify(summarizeRuntimeInventories([adaptedInventory]), null, 2),
);

const { config: typeConfig, inventory: typeInventory } = renderTypeInventories(root);
for (const side of ['upstream', 'adapted']) {
	const destination = typeConfig.inventories[side];
	const absolute = resolve(root, destination);
	mkdirSync(dirname(absolute), { recursive: true });
	writeFileSync(absolute, `${JSON.stringify(typeInventory[side], null, 2)}\n`);
	console.log(`${destination}: ${typeInventory[side].length} files`);
}
