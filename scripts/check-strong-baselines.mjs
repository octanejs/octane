// Runs `octane analyze` in every package that records an octane-strong-baseline.json.
// A baseline covers the whole package, including the adapted upstream suites that
// vitest materializes, so materialize them first: the check then sees the same files
// in CI as in a checkout that has run the tests.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { ensureMaterializedUpstream } from './react-port/ensure-materialized.mjs';

const root = path.resolve(import.meta.dirname, '..');
const cli = path.join(root, 'packages/cli/src/bin/octane.js');
ensureMaterializedUpstream(root);
for (const name of readdirSync(path.join(root, 'packages')).sort()) {
	const directory = path.join(root, 'packages', name);
	if (!existsSync(path.join(directory, 'octane-strong-baseline.json'))) continue;
	const { status } = spawnSync(process.execPath, [cli, 'analyze'], {
		cwd: directory,
		stdio: 'inherit',
	});
	if (status !== 0) process.exitCode = 1;
}
