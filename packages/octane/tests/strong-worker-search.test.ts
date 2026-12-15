// The window search for a Strong site's region (#3479) skips windows that
// cannot both move and have work. It must skip only those: the region it
// returns is the one a scan of every window would.
import { describe, expect, it } from 'vitest';
import { parseModule } from '#octane/compiler-parser';
import { analyzeStrongHookBindings } from '../src/compiler/hook-deps.js';
import { analyzeStrongWorker } from '../src/compiler/strong-worker.js';

// A seeded generator of handlers: values, lets and writes to them, local and
// outer helpers, recursion, loops, sorts, JSON, returns, blocks, and
// statements that cannot move, in random order.
function random(seed: number) {
	let state = seed >>> 0 || 1;
	return () => {
		state = (Math.imul(state ^ (state >>> 15), 2246822519) + 0x9e3779b9) >>> 0;
		return (state ^ (state >>> 13)) / 4294967296 + 0.5;
	};
}

function program(seed: number, size: number) {
	const next = random(seed);
	const int = (count: number) => Math.floor(next() * count) % count;
	const pick = <T>(items: T[]) => items[int(items.length)];
	let ids = 0;
	const id = (prefix: string) => `${prefix}${ids++}`;
	const helpers: string[] = [];
	const outer: string[] = [];
	for (let index = int(4); index > 0; index--) {
		const name = id('help');
		const body = [
			`return k < 2 ? k : ${name}(k - 1) + ${name}(k - 2);`,
			'let t = 0; for (let j = 0; j < k; j++) t += j; return t;',
			`return ${helpers.length ? pick(helpers) : 'Math.abs'}(k) + 1;`,
			'return props.rows.map((x) => x.length).length + k;',
			'return JSON.stringify({ k }).length;',
			'return props.n + k;',
		][int(6)];
		helpers.push(name);
		outer.push(`function ${name}(k: number): number { ${body} }`);
	}
	const values: string[] = [];
	const lets: string[] = [];
	const functions: string[] = [];
	const arrays: string[] = [];
	const expression = () =>
		pick([
			() => `props.n + ${int(5)}`,
			() => (values.length ? `${pick(values)} + ${int(4)}` : '1'),
			() => (lets.length ? `${pick(lets)} + 1` : '2'),
			() => (helpers.length ? `${pick(helpers)}(${values.length ? pick(values) : '3'})` : '3'),
			() => (functions.length ? `${pick(functions)}(props.n)` : '4'),
			() => 'props.rows.length',
		])();
	const statement = (depth: number): string => {
		const kind = pick([
			'value',
			'value',
			'value',
			'filler',
			'filler',
			'let',
			'assign',
			'assign',
			'function',
			'function',
			'recursive',
			'loop',
			'map',
			'sort',
			'json',
			'array',
			'push',
			'call',
			'setter',
			'return',
			'outerWrite',
			'document',
			'closure',
			'mutual',
			'block',
			'if',
			'counted',
		]);
		switch (kind) {
			case 'value': {
				const name = id('c');
				values.push(name);
				return `const ${name} = ${expression()};`;
			}
			case 'filler': {
				const name = id('a');
				values.push(name);
				return `const ${name} = (props.n * ${int(50)}) % 7;`;
			}
			case 'let': {
				const name = id('l');
				lets.push(name);
				return `let ${name} = ${expression()};`;
			}
			case 'assign':
				return lets.length ? `${pick(lets)} = ${expression()};` : 'props.n;';
			case 'function': {
				const name = id('f');
				functions.push(name);
				const body = [
					`return k + ${int(4)};`,
					'let t = 0; for (let j = 0; j < k; j++) t += j; return t;',
					helpers.length ? `return ${pick(helpers)}(k);` : 'return k;',
					lets.length ? `return k + ${pick(lets)};` : 'return k;',
				][int(4)];
				return `function ${name}(k: number): number { ${body} }`;
			}
			case 'recursive': {
				const name = id('rec');
				functions.push(name);
				return `function ${name}(k: number): number { return k < 1 ? 0 : ${name}(k - 1) + 1; }`;
			}
			case 'loop': {
				const name = id('t');
				lets.push(name);
				return `let ${name} = 0; for (const r of props.rows) ${name} += r.length;`;
			}
			case 'map': {
				const name = id('m');
				values.push(name);
				return `const ${name} = props.rows.map((r) => r.length).length;`;
			}
			case 'sort': {
				const name = id('s');
				arrays.push(name);
				return `const ${name} = props.rows.slice().sort((a, b) => a.length - b.length);`;
			}
			case 'json': {
				const name = id('j');
				values.push(name);
				return `const ${name} = JSON.stringify(props.rows).length;`;
			}
			case 'array': {
				const name = id('r');
				arrays.push(name);
				return `const ${name}: number[] = [];`;
			}
			case 'push':
				return arrays.length ? `${pick(arrays)}.push(${expression()});` : 'props.n;';
			case 'call':
				return helpers.length ? `${pick(helpers)}(${expression()});` : 'Math.max(1, 2);';
			case 'setter':
				return `setValue(${expression()});`;
			case 'return':
				return `if (${expression()} > 3) return;`;
			case 'outerWrite':
				return `outerCount = ${expression()};`;
			case 'document':
				return `const ${id('d')} = document.title;`;
			case 'closure': {
				const name = id('cl');
				functions.push(name);
				return `const ${name} = (k: number): number => k + ${lets.length ? pick(lets) : 'props.n'};`;
			}
			case 'mutual': {
				const a = id('ma');
				const b = id('mb');
				functions.push(a);
				return `function ${a}(k: number): number { return k > 0 ? ${b}(k - 1) : 0; }\nfunction ${b}(k: number): number { return k > 0 ? ${a}(k - 1) : 1; }`;
			}
			// A value and a helper that read each other: classifying the value runs the
			// helper, which classifies the value again.
			case 'cycleA': {
				const f = id('cf');
				const a = id('ca');
				functions.push(f);
				values.push(a);
				return `const ${f} = (n: number): number => (n ? ${a} + ${f}(n - 1) : 0), ${a} = ${f}(0);`;
			}
			case 'cycleB': {
				const g = id('cg');
				const v = id('cv');
				functions.push(g);
				values.push(v);
				return `function ${g}(n: number): number { return n ? ${v} + ${g}(n - 1) : 0; }\nconst ${v} = ${g}(${int(3)});`;
			}
			case 'use':
				return functions.length && values.length
					? `${pick(functions)}(1), ${pick(values)};`
					: 'props.n;';
			case 'counted': {
				const name = id('ct');
				lets.push(name);
				return `let ${name} = 0; for (let i = 0; i < props.n; i++) ${name} += i;`;
			}
			default: {
				if (depth > 1) return 'props.n;';
				const inner = Array.from({ length: int(3) + 1 }, () => statement(depth + 1));
				return kind === 'if'
					? `if (${expression()} > 1) {\n${inner.join('\n')}\n}`
					: `{\n${inner.join('\n')}\n}`;
			}
		}
	};
	const body = Array.from({ length: size }, () => statement(0));
	// A call to a function before its declaration, and a declaration moved late.
	if (int(4) === 0 && body.length > 3) body.push(body.splice(int(body.length), 1)[0]);
	return `'use strong';
import { useState, useEffect } from 'octane';
let outerCount = 0;
${outer.join('\n')}
export function C(props: { n: number; rows: string[] }) @{
	const [value, setValue] = useState(0);
	useEffect(() => {
${Array.from({ length: int(5) + 1 }, () => statement(1)).join('\n')}
	}, []);
	<input onInput={(e) => {
${body.join('\n')}
	}} />
}
`;
}

function search(source: string) {
	const ast = parseModule(source, '/x/App.tsrx');
	const { analysis, callNames } = analyzeStrongHookBindings(ast, {});
	const { components } = analyzeStrongWorker({
		ast,
		analysis,
		callNames,
		searchBudget: Infinity,
		// Scan each window the search skips, and throw if one can move and has work.
		checkWindows: true,
	});
	return components.flatMap(({ sites }) =>
		sites.map((site) =>
			site.region === null
				? null
				: [site.region.nodes[0].start, site.region.nodes.at(-1)!.end, site.text],
		),
	);
}

describe('the window search for a Strong site', () => {
	it('skips no window a scan of every window would choose', () => {
		let regions = 0;
		for (let seed = 1; seed <= 240; seed++) {
			const source = program(seed, 2 + (seed % 15));
			regions += search(source).filter(Boolean).length;
		}
		// The programs give the search regions to find.
		expect(regions).toBeGreaterThan(150);
	}, 60_000);

	// The search looks only at statements that can move. One that cannot, after
	// chains of thousands of constants and helpers, must not make it walk them.
	it('does not walk the chains an immovable statement reads', () => {
		const values = Array.from({ length: 3000 }, (_, index) =>
			index === 0 ? 'const v0 = 0;' : `const v${index} = v${index - 1};`,
		);
		const helpers = Array.from({ length: 6000 }, (_, index) =>
			index === 0
				? 'function f0() { return 0; }'
				: `function f${index}() { return f${index - 1}(); }`,
		);
		const source = `'use strong';
${values.join('\n')}
${helpers.join('\n')}
export function Chains() @{
	<button
		onClick={() => {
			0;
			0;
			document.title + v2999 + f5999();
		}}
	/>
}`;
		expect(search(source)).toEqual([null, null]);
	});
});
