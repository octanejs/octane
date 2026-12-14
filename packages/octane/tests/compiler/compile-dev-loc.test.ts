import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { compile } from 'octane/compiler';

// P1 of the hydration-mismatch feature: the compiler emits dev-only source-location
// metadata (a per-component `__s.locs` table of `{ slotIndex: [line, column] }` plus
// `__s.locFile`) used later by hydration-mismatch warnings and reusable by a future
// DevTools element→source layer. It MUST be strictly dev-gated so PRODUCTION output is
// byte-identical (zero runtime cost). These tests pin both halves of that contract.

const dev = (src: string): string => compile(src, 'App.tsrx', { dev: true, autoMemo: false }).code;
const prod = (src: string): string => compile(src, 'App.tsrx', { autoMemo: false }).code;

// The `__s.locs = { … }` table, independent of statement layout: everything
// between the assignment and its closing `};`.
const locsTableOf = (out: string): string => {
	const start = out.indexOf('__s.locs = ');
	expect(start).toBeGreaterThan(-1);
	const end = out.indexOf(';', start);
	return out.slice(start, end);
};

describe('dev hydration source-LOC plumbing (P1)', () => {
	const WITH_CONSTRUCTS = `export function App(props) @{
  <div>
    @if (props.show) { <span>{("a")}</span> }
    @for (const x of props.xs; key x.id) { <li>{x.name as string}</li> }
  </div>
}`;

	it('emits a structured __s.locs table + __s.locFile in dev', () => {
		const out = dev(WITH_CONSTRUCTS);
		expect(out).toContain('__s.locs =');
		expect(out).toContain('__s.locFile = "App.tsrx"');
		// @if is the first construct (slot 1, line 3), @for the second (slot 2, line 4).
		const locTable = locsTableOf(out);
		expect(locTable).toMatch(/1: \[3, \d+\]/);
		expect(locTable).toMatch(/2: \[4, \d+\]/);
		// Set once per scope instance, before any slot calls.
		expect(out).toContain('if (__s.locs === undefined)');
	});

	it('emits NOTHING in production (byte-identical to pre-feature output)', () => {
		const out = prod(WITH_CONSTRUCTS);
		expect(out).not.toContain('__s.locs');
		expect(out).not.toContain('__s.locFile');
		expect(out).not.toContain('__oct_loc');
	});

	it('prod output == dev output with the dev-only LOC artifacts removed', () => {
		// The ONLY differences dev introduces are: the `__s.locs`/`__s.locFile` table, the
		// per-element `__oct_loc` stamps, the `clone(tpl, "loc")` structural-mismatch loc
		// argument, the per-template `stampSources` call (#3132), and source-aware
		// HTML-nesting import/calls — all strictly dev-gated.
		// Normalize those exact diagnostics away and the outputs must be byte-identical,
		// proving production carries neither LOC nor nesting overhead.
		// Strip is statement-shaped, not line-shaped: the locs stash prints as one
		// (possibly multi-line) `if (__s.locs === undefined) { … }` statement, and
		// statement presence can shift the printer's blank-line placement — so
		// blank lines are normalized away on both sides too.
		const strip = (s: string) => {
			// The binding-level `__oct_loc` stamps are try/catch STATEMENTS whose
			// layout is printer-defined — remove them statement-shaped, not
			// line-shaped, so the strip is insensitive to one-line vs multi-line
			// printing of the same guarded assignment.
			const withoutLocStamps = s.replace(
				/try\s*\{[^{}]*__oct_loc[^{}]*\}\s*catch\s*\{[^{}]*\}/g,
				'',
			);
			const lines = withoutLocStamps.split('\n');
			const kept: string[] = [];
			let skippingDepth = 0;
			for (const l of lines) {
				if (skippingDepth > 0) {
					skippingDepth += (l.match(/\{/g) || []).length - (l.match(/\}/g) || []).length;
					continue;
				}
				if (l.includes('if (__s.locs === undefined)')) {
					skippingDepth = (l.match(/\{/g) || []).length - (l.match(/\}/g) || []).length;
					continue;
				}
				if (
					l.includes('__s.locs') ||
					l.includes('__oct_loc') ||
					/^\s*devHtmlNesting as _\$devHtmlNesting,\s*$/.test(l) ||
					/^\s*_\$devHtmlNesting\([^;]*\);\s*$/.test(l) ||
					/^\s*stampSources as _\$stampSources,\s*$/.test(l) ||
					/^\s*_\$stampSources\([^;]*\);\s*$/.test(l)
				)
					continue;
				if (l.trim() === '') continue;
				kept.push(l);
			}
			return kept.join('\n').replace(/clone\((_t\$\d+), "[^"]*"\)/g, 'clone($1)');
		};
		const development = dev(WITH_CONSTRUCTS);
		const production = prod(WITH_CONSTRUCTS);
		expect(development).toContain('devHtmlNesting as _$devHtmlNesting');
		expect(development).toContain('_$devHtmlNesting("li", [], "App.tsrx:4:43")');
		expect(production).not.toContain('devHtmlNesting');
		expect(development).toContain('_$stampSources(_root, "App.tsrx", [[[], 2, 2]]);');
		expect(production).not.toContain('stampSources');
		// Components carry the full-path location devtools sourceFor() reports.
		expect(development).toMatch(/\.__oct_src = "App\.tsrx:\d+:\d+";/);
		expect(production).not.toContain('__oct_src');
		expect(strip(production)).toBe(strip(development));
	});

	it('omits the table entirely for a component with no located constructs', () => {
		// A pure static template has no if/for/switch/try/component/child constructs →
		// nothing to attribute → no dev emission even in dev (keeps output lean).
		const out = dev(`export function App() @{ <div class="x">hi</div> }`);
		expect(out).not.toContain('__s.locs');
	});

	it('preserves the original expression loc through .tsx fragment extraction', () => {
		// A `.tsx` host element with a dynamic child is extracted into a synthetic fragment
		// sub-component; the child is threaded as a `props.hN` hole. The hole node MUST carry
		// the ORIGINAL `{expr}` position (memberProps copies `.loc`) — otherwise the dev LOC
		// would silently degrade to the host element's position. Regression for that drop.
		const out = dev(`export function C(props) {
  return <span id="c">{props.n}</span>;
}`);
		// The childTextHole construct's slot LOC must point at the `{props.n}` hole (line 2),
		// not be absent.
		expect(out).toContain('__s.locs =');
		expect(locsTableOf(out)).toMatch(/\[2, \d+\]/);
	});

	it('attributes component + child-hole constructs too', () => {
		const out = dev(`export function App(props) @{
  <div>
    <Child a={props.a} />
    {props.node}
  </div>
}`);
		expect(out).toContain('__s.locs =');
		// Child component (line 3) + renderable child hole (line 4) each get a slot LOC.
		const locTable = locsTableOf(out);
		expect(locTable).toMatch(/\[3, \d+\]/);
		expect(locTable).toMatch(/\[4, \d+\]/);
	});

	it('preserves anonymous default-export function identity while embedding root LOC', () => {
		const arrow = dev('export default () => null;');
		expect(arrow).toMatch(/export default \(\) => \{/);
		expect(arrow).toContain('__octane_loc:');
		expect(arrow).not.toContain('__component');

		const declaration = dev('export default function() { return null; }');
		expect(declaration).toMatch(/export default function\s*\(\)\s*\{/);
		expect(declaration).toContain('__octane_loc:');
		expect(declaration).not.toContain('export default (');
	});

	// #3479: the long-task warning's advice for a Strong module's slow calls.
	it('carries Strong movability notes only in a development client', () => {
		const source = readFileSync('packages/octane/tests/_fixtures/worker-notes.tsrx', 'utf8');
		const note = 'a `module worker` export';
		const out = (options: { dev?: boolean; mode?: 'server' }) =>
			compile(source, 'App.tsrx', options).code;
		expect(out({ dev: true })).toContain(note);
		expect(out({})).not.toContain(note);
		expect(out({ dev: true, mode: 'server' })).not.toContain(note);
	});
	it('does not move synchronous page predicates across the worker callback boundary', () => {
		const compilesWithNote = (bind: string, check: string) => {
			const source = `'use strong';
				import { useState } from 'octane';
				function selectLines(text: string, matches?: (s: string) => boolean) {
					return text.split('\\n').filter((s) => matches ? matches(s) : true).length;
				}
				export function LineCount(props: { keep: (line: string) => boolean }) @{
					const [count, setCount] = useState(0);
					<label>
						<textarea onInput={(e) => {
							${bind}
							${check}
							setCount(total);
						}} />
						{String(count)}
					</label>
				}`;
			return dev(source).includes('registerWorkerNotes');
		};
		const filter = "const total = e.currentTarget.value.split('\\n').filter(keep).length;";
		const loop =
			"let total = 0; for (const line of e.currentTarget.value.split('\\n')) if (keep(line)) total++;";
		for (const check of [filter, loop]) {
			expect(compilesWithNote('const keep = props.keep;', check)).toBe(false);
			expect(compilesWithNote('const { keep } = props;', check)).toBe(false);
			expect(compilesWithNote('const keep = (s: string) => s.length > 0;', check)).toBe(true);
		}
		const call = (arg: string) =>
			compilesWithNote('', `const total = selectLines(e.currentTarget.value, ${arg});`);
		const check = 'const total = selectLines(e.currentTarget.value, keep);';
		expect(compilesWithNote('const keep = (s: string) => s.length > 0;', check)).toBe(true);
		expect(compilesWithNote('const keep = props.keep;', check)).toBe(false);
		expect(call('props.keep')).toBe(false);
		expect(call('e.currentTarget.value ? (s: string) => s.length > 0 : undefined')).toBe(true);
	});

	it('checks the predicate on recursive calls, not just the first call', () => {
		function withNote(next: string, arrow: boolean) {
			const args =
				'(text: string, keep: (s: string) => boolean, other: (s: string) => boolean, n: number): number';
			return dev(`'use strong';
				import { useState } from 'octane';
				${arrow ? 'const count = ' + args + ' =>' : 'function count' + args} {
					if (n < 0) throw new RangeError(count.name);
					if (n > 0) return count(text, ${next}, other, n - 1);
					return text.split(' ').filter(keep).length;
				}
				export function Lines(props: { keep: (s: string) => boolean }) @{
					const [total, setTotal] = useState(0);
					<label><textarea onInput={e => {
						const value = count(e.currentTarget.value, s => !!s, props.keep, 1);
						setTotal(value);
					}} />{String(total)}</label>
				}`).includes('registerWorkerNotes');
		}
		for (const arrow of [false, true]) {
			expect(withNote('other', arrow)).toBe(false);
			expect(withNote('keep', arrow)).toBe(true);
		}
	});

	it('does not pass the active helper as an unchecked Array.from mapper', () => {
		const code = dev(`'use strong';
			import { useState } from 'octane';
			function count(keep: (s: string) => boolean, index: number, other?: (s: string) => boolean): number {
				if (other) return Array.from([other], count)[0] ?? 0;
				return 'apple pear apricot'.split(' ').filter(keep).length;
			}
			export function Lines(props: { keep: (s: string) => boolean }) @{
				const [total, setTotal] = useState(0);
				<label><textarea onInput={e => {
					const n = count(s => !!s, e.currentTarget.value.length, props.keep);
					setTotal(n);
				}} />{String(total)}</label>
			}`);
		expect(code).not.toContain('a `module worker` export');
	});

	it('checks synchronous callbacks in the second argument of builtins', () => {
		function withNote(body: string, format: string) {
			return dev(`'use strong';
				import { useState } from 'octane';
				export function Labels(props: {format: (s: string) => string}) @{
					const [text, setText] = useState('');
					<><textarea onInput={(e) => {
						const token = '#';
						const rows = e.currentTarget.value.split(' ');
						const result = ${body.replace('FORMAT', format)};
						setText(result);
					}} /><output>{text}</output></>
				}`).includes('registerWorkerNotes');
		}
		const replace = "rows.map(s => s.replace(/[a-z]+/g, FORMAT)).join('/')";
		const json = 'JSON.stringify(rows, FORMAT)';
		for (const body of [
			"Array.from(rows, FORMAT).sort().join('/')",
			"JSON.parse(rows.join(''), FORMAT)",
			json,
			replace,
			replace.replace('replace(', 'replaceAll('),
		]) {
			expect(withNote(body, 'props.format')).toBe(false);
			expect(withNote(body, '(s: string) => s.toUpperCase()')).toBe(true);
		}
		expect(withNote(replace, "'#'")).toBe(true);
		expect(withNote(replace, 'token')).toBe(true);
		expect(withNote(replace, 'e.currentTarget.value')).toBe(true);
		expect(withNote(json, '["title"]')).toBe(true);
		expect(withNote(json, 'null')).toBe(true);
	});

	it('allows helper metadata but not the helper itself in a worker result', () => {
		function withNote(field: string) {
			const code = dev(`'use strong';
				import { useState } from 'octane';
				function summarize(text: string) {
					return { total: text.split(' ').filter(s => !!s).length, source: ${field} };
				}
				export function Lines() @{
					const [summary, setSummary] = useState<{total: number, source: unknown} | null>(null);
					<label><textarea onInput={e => {
						const value = summarize(e.currentTarget.value);
						setSummary(value);
					}} />{String(summary?.total)}</label>
				}`);
			return code.includes('a `module worker` export');
		}
		expect(withNote('summarize')).toBe(false);
		expect(withNote('summarize.name')).toBe(true);
		expect(withNote('summarize.length')).toBe(true);
	});

	it('distinguishes page callbacks from built-in methods on local receivers', () => {
		function withNote(bind: string, receiver: string, method = 'test') {
			return dev(`'use strong';
				import { useState } from 'octane';
				export function Lines(props: { test: (s: string) => boolean }) @{
					const [total, setTotal] = useState(0);
					<label><textarea onInput={e => {
						${bind}
						const n = e.currentTarget.value.split(' ').filter(s => ${receiver}.${method}(s)).length;
						setTotal(n);
					}} />{String(total)}</label>
				}`).includes('a `module worker` export');
		}
		expect(withNote('const matcher = { test: props.test };', 'matcher')).toBe(false);
		expect(withNote('const m = { test: props.test }; const matcher = m;', 'matcher')).toBe(false);
		expect(
			withNote('const matcher = e.currentTarget.value ? /^a/ : { test: props.test };', 'matcher'),
		).toBe(false);
		expect(withNote('', 'props')).toBe(false);
		expect(withNote('const matcher = { has: props.test };', 'matcher', 'has')).toBe(false);
		expect(withNote('const matcher = { get: props.test };', 'matcher', 'get')).toBe(false);
		expect(withNote("const words = new Set(['a']);", 'words', 'has')).toBe(true);
		expect(withNote('const matcher = /^a/;', 'matcher')).toBe(true);
		expect(withNote("const matcher = { test: (s: string) => s.startsWith('a') };", 'matcher')).toBe(
			true,
		);
	});

	it('rechecks a helper replacing its RegExp with a page callback', () => {
		function withNote(next: string) {
			return dev(`'use strong';
				import { useState } from 'octane';
				function count(text: string, matcher: { test: (s: string) => boolean },
						other: (s: string) => boolean, n: number): number {
					if (n > 0) return count(text, ${next}, other, n - 1);
					return text.split(' ').filter(s => matcher.test(s)).length;
				}
				export function Lines(props: { keep: (s: string) => boolean }) @{
					const [total, setTotal] = useState(0);
					<label><textarea onInput={e => {
						const n = count(e.currentTarget.value, /^a/, props.keep, 1);
						setTotal(n);
					}} />{String(total)}</label>
				}`).includes('a `module worker` export');
		}
		expect(withNote('{ test: other }')).toBe(false);
		expect(withNote('matcher')).toBe(true);
	});

	it('keeps recursive data fields separate from actual method calls', () => {
		function withNote(next: string, before: boolean) {
			const read = "const hits = text.split(' ').filter(s => matcher.test(s)).length;";
			const code = dev(`'use strong';
				import { useState } from 'octane';
				type Matcher = { test: (s: string) => boolean, map?: number };
				function count(text: string, matcher: Matcher, data: { test: number },
						keep: (s: string) => boolean, n: number): number {
					${before ? read : ''}
					if (n > 0) return count(text, ${next}, { test: data.test + 1 }, keep, n - 1);
					${before ? '' : read}
					return hits + data.test;
				}
				export function Lines(props: { keep: (s: string) => boolean }) @{
					const [total, setTotal] = useState(0);
					<label><textarea onInput={e => {
						const n = count(e.currentTarget.value, /^a/, { test: 0 }, props.keep, 1);
						setTotal(n);
					}} />{String(total)}</label>
				}`);
			return code.includes('a `module worker` export');
		}
		for (const before of [false, true]) {
			expect(withNote('matcher', before)).toBe(true);
			expect(withNote('{ test: s => !!s, map: 1 }', before)).toBe(true);
			expect(withNote('{ test: keep }', before)).toBe(false);
		}
	});

	// A shorter run of statements can have work a longer one lacks: without the
	// helper's declaration, the call reaches the helper's recursive body.
	it('notes a call to a local recursive helper', () => {
		const source = `'use strong';
export function App(props: { n: number }) @{
	const fib = (n: number): number => (n < 2 ? n : fib(n - 1) + fib(n - 2));
	const answer = fib(props.n);
	<p>{String(answer)}</p>
}`;
		expect(compile(source, 'App.tsrx', { dev: true }).code).toContain(
			'The code at line 4 reads only `props.n`, and can move, with `fib`, to a `module worker` export that takes `(n)`',
		);
	});

	// A run long enough to use up the site's search budget still notes a call
	// to a local recursive helper that is a statement of its own.
	it('notes a call to a local recursive helper after a long run of statements', () => {
		const filler = Array.from(
			{ length: 120 },
			(_, index) => `\tconst v${index} = props.n * ${index};`,
		);
		const source = `'use strong';
export function App(props: { n: number }) @{
${filler.join('\n')}
	const fib = (n: number): number => (n < 2 ? n : fib(n - 1) + fib(n - 2));
	const answer = fib(props.n);
	<p>{String(answer)}</p>
}`;
		expect(compile(source, 'App.tsrx', { dev: true }).code).toContain(
			`The code at line ${filler.length + 4} reads only \`props.n\`, and can move, with \`fib\`, to a \`module worker\` export that takes \`(n)\``,
		);
	});

	// A region of several statements after a long run has work only in windows
	// that start after the helper's declaration and keep the `let` it writes.
	// The search finds it without scanning every window, however long the run.
	it('notes a four-statement region after a long run of statements', () => {
		const filler = Array.from(
			{ length: 300 },
			(_, index) => `\t\t\tconst v${index} = (props.n * ${index + 1}) % 7;`,
		);
		const source = `'use strong';
import { useState } from 'octane';
export function Fib(props: { n: number }) @{
	const [value, setValue] = useState(0);
	<button
		onClick={() => {
${filler.join('\n')}
			function fib(k: number): number {
				return k < 2 ? k : fib(k - 1) + fib(k - 2);
			}
			let answer = props.n;
			answer *= 2;
			answer += 1;
			answer = fib(answer);
			setValue(answer);
		}}
	>
		{String(value)}
	</button>
}`;
		const line = filler.length + 10;
		expect(compile(source, 'Fib.tsrx', { dev: true }).code).toContain(
			`The code at lines ${line}\u2013${line + 3} in the \`onClick\` handler reads only \`props.n\`, and can move, with \`fib\`, to a \`module worker\` export that takes \`(n)\``,
		);
	});

	// Scanning every window of a long run of statements without work cost the
	// cube of its length: a handler of 400 took 12 seconds to compile in
	// development and 60 ms in production. The test compares the two on one
	// machine, so a slow or loaded runner slows both. At 200 statements the
	// development compile took 37 times as long when it scanned every window, and
	// takes about twice as long with the search budget.
	it('keeps the development compile of a long Strong handler near the production one', () => {
		const names = Array.from({ length: 200 }, (_, index) => `v${index}`);
		const source = `'use strong';
import { useState } from 'octane';
export function Big(props: { a: number; b: number }) @{
	const [total, setTotal] = useState(0);
	<button
		onClick={() => {
${names.map((name, index) => `\t\t\tconst ${name} = props.a * ${index} + props.b;`).join('\n')}
			setTotal([${names.join(', ')}].length);
		}}
	>
		{String(total)}
	</button>
}`;
		const time = (dev: boolean) => {
			const start = performance.now();
			compile(source, 'Big.tsrx', { dev });
			return performance.now() - start;
		};
		// Time the analysis, not the compiler's first-use setup.
		compile(`'use strong';\nexport function Warm() @{\n\t<p />\n}`, 'Warm.tsrx', { dev: true });
		time(false);
		// The fastest of three interleaved rounds, so one stall cannot decide it.
		let development = Infinity;
		let production = Infinity;
		for (let round = 0; round < 3; round++) {
			production = Math.min(production, time(false));
			development = Math.min(development, time(true));
		}
		expect(development / production).toBeLessThan(6);
	}, 60_000);
});
