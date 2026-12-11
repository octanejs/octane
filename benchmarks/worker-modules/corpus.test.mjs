import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const CORPUS = path.join(import.meta.dirname, 'corpus.mjs');

/** What `corpus.mjs` reports for one module, by the line each finding starts on. */
function findings(t, source) {
	const root = mkdtempSync(path.join(tmpdir(), 'octane-worker-corpus-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	writeFileSync(path.join(root, 'Rows.tsx'), source);
	const out = path.join(root, 'findings.json');
	execFileSync(process.execPath, [CORPUS, `--json=${out}`, root], { stdio: 'ignore' });
	const { findings } = JSON.parse(readFileSync(out, 'utf8'));
	return Object.fromEntries(
		findings.map((finding) => [
			finding.line,
			`${finding.kind}, depth ${finding.depth}${finding.candidate ? ', candidate' : ''}`,
		]),
	);
}

test('a loop that counts down to a number runs once per row, as one counting up does', (t) => {
	const source = `import { useMemo } from 'octane';

export function Rows({ rows }) {
	const up = useMemo(() => {
		let pairs = 0;
		for (let i = 0; i < rows.length; i++)
			for (const other of rows) if (other.author === rows[i].author) pairs++;
		return pairs;
	}, [rows]);
	const down = useMemo(() => {
		let pairs = 0;
		for (let i = rows.length - 1; i >= 0; i--)
			for (const other of rows) if (other.author === rows[i].author) pairs++;
		return pairs;
	}, [rows]);
	return up + down;
}
`;
	assert.deepEqual(findings(t, source), {
		6: 'nested, depth 2, candidate',
		12: 'nested, depth 2, candidate',
	});
});

test('a loop between two numbers adds no level', (t) => {
	const source = `import { useMemo } from 'octane';

export function Rows({ rows }) {
	return useMemo(() => {
		let sum = 0;
		for (let d = -1; d <= 1; d++) {
			for (const row of rows) sum += row.price * d;
		}
		for (let i = 3; i > 0; i--) {
			for (const row of rows) sum -= row.price;
		}
		let i, n;
		for (i = 0, n = 2; i < 3; i += 1) {
			for (const row of rows) sum += row.price * n;
		}
		for (let k = 0; k < 4; k = k + 1) {
			for (const row of rows) sum -= row.price;
		}
		return sum;
	}, [rows]);
}
`;
	assert.deepEqual(findings(t, source), {
		7: '1 pass, depth 1',
		10: '1 pass, depth 1',
		14: '1 pass, depth 1',
		17: '1 pass, depth 1',
	});
});

test('a loop that starts or steps by data adds a level, whatever its bound', (t) => {
	const source = `import { useMemo } from 'octane';

export function Rows({ rows }) {
	return useMemo(() => {
		let sum = 0;
		let i = rows.length;
		for (i -= 1; i > -1; i--) {
			for (const row of rows) sum += row.price;
		}
		for (let at = 0; at > -1; at = rows[at].next) {
			for (const row of rows) sum -= row.price;
		}
		for (let j = 0, n = (j = rows.length); j > -1; j--) {
			for (const row of rows) sum += row.price * n;
		}
		return sum;
	}, [rows]);
}
`;
	assert.deepEqual(findings(t, source), {
		7: 'nested, depth 2, candidate',
		10: 'nested, depth 2, candidate',
		13: 'nested, depth 2, candidate',
	});
});
