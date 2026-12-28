import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

// @ts-expect-error pristine runner is plain ESM without declaration emit
import { runPristineUpstreamSuite } from '../../../scripts/react-parity/zag-pristine-runtime.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

type Identity = { file: string; fullName: string; status?: string };

function identity({ file, fullName }: Identity) {
	return { file, fullName };
}

// @parity-case pristine:zag-original-suite
it('runs the pinned @zag-js/react 2.0.0-next.9 suite unchanged', function runsPinnedZagSuite() {
	const inventory = JSON.parse(
		readFileSync(resolve(repoRoot, 'packages/zag/audit/pristine-runtime.json'), 'utf8'),
	) as { tests: Identity[]; skippedTests: Identity[] };
	const result = runPristineUpstreamSuite({ repoRoot }) as {
		status: number | null;
		stdout: string;
		stderr: string;
		identities: Identity[];
	};
	const output = `${result.stdout}\n${result.stderr}`;
	expect(result.status, output).toBe(0);
	const identitiesWith = function identitiesWith(status: string) {
		return result.identities
			.filter(function matches(test: Identity) {
				return test.status === status;
			})
			.map(identity);
	};
	expect(identitiesWith('passed')).toEqual(inventory.tests.map(identity));
	expect(identitiesWith('skipped')).toEqual(inventory.skippedTests.map(identity));
	expect(result.identities).toHaveLength(inventory.tests.length + inventory.skippedTests.length);
}, 120_000);
