// Lists every general effect hook left in example source. The trial's goal is
// zero outside `examples/_shared/`. Modules that import React are React code and
// are skipped.
//
//   node examples/_shared/scoped-effects/check.mjs [example...]

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const names = process.argv.slice(2);
const roots = names.length > 0 ? names.map((name) => `examples/${name}`) : ['examples'];
const pattern = String.raw`\b(useEffect|useLayoutEffect|useInsertionEffect|useEffectEvent)\b`;

let output = '';
try {
	output = execFileSync('git', ['grep', '-n', '-P', pattern, '--', ...roots], {
		encoding: 'utf8',
	});
} catch (error) {
	if (error.status !== 1) throw error;
}

const isReact = new Map();
const lines = output
	.split('\n')
	.filter(Boolean)
	.filter((line) => /^examples\/[^/_][^/]*\/src\//.test(line))
	.filter((line) => {
		const file = line.slice(0, line.indexOf(':'));
		if (!isReact.has(file)) {
			isReact.set(file, /\bfrom\s+['"]react(\/[^'"]*)?['"]/.test(readFileSync(file, 'utf8')));
		}
		return !isReact.get(file);
	});
for (const line of lines) console.log(line);
console.log(`${lines.length} general effect reference(s) left`);
process.exitCode = lines.length > 0 ? 1 : 0;
