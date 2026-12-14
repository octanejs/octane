// "Move to module worker" (#3479): the checks on what the author or an agent
// passes in. A requested name must be one the move can declare, a file with
// CRLF line endings stays CRLF, a position that two handlers share still moves
// the one a worker can take, and a type-only page import does not reach the
// built page.
import { describe, expect, it } from 'vitest';
import { compile, moveToWorker } from 'octane/compiler';

const id = '/src/App.tsrx';

const HANDLER = `'use strong';
import { useState } from 'octane';
export function Counter(props: { n: number }) @{
	const [total, setTotal] = useState(0);
	<button onClick={async (event) => {
		let sum = 0;
		for (let i = 0; i < props.n * 1000; i++) sum += i % 7;
		setTotal(sum);
	}}>{String(total)}</button>
}
`;

const EFFECT = `'use strong';
import { useEffect } from 'octane';
import { record } from './log.ts';

export function Simulation(props: { steps: number }) @{
	useEffect(() => {
		let x = 0;
		for (let i = 0; i < props.steps; i++) x = (x * 31 + i) % 1000003;
		record(x);
	});
	<p>{String(props.steps)}</p>
}
`;

const MEMO = `'use strong';
import { useMemo } from 'octane';

export function Totals(props: { rows: number[] }) @{
	const total = useMemo(() => {
		let sum = 0;
		for (const a of props.rows) for (const b of props.rows) sum += a * b;
		return sum;
	}, [props.rows]);
	<p>{String(total)}</p>
}
`;

const RENDER = `'use strong';

export function Longest(props: { text: string }) @{
	let longest = 0;
	for (const line of props.text.split('\\n')) longest = Math.max(longest, line.length);
	<p>{String(longest)}</p>
}
`;

function move(source: string, at: string, name?: string) {
	const offset = source.indexOf(at);
	expect(offset, at).not.toBe(-1);
	return moveToWorker(source, id, offset, name ? { name } : undefined);
}

function apply(source: string, edits: { start: number; end: number; text: string }[]) {
	let text = source;
	for (const edit of [...edits].sort((a, b) => b.start - a.start))
		text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
	return text;
}

function moved(source: string, at: string, name?: string) {
	const result = move(source, at, name);
	expect(result?.edits, result?.message).toBeDefined();
	return apply(source, result!.edits!);
}

describe('Move to module worker: the export name', () => {
	const cases: [string, string, string][] = [
		['handler', HANDLER, 'onClick'],
		['effect', EFFECT, 'useEffect('],
		['memo', MEMO, 'useMemo('],
		['render', RENDER, 'export function Longest'],
	];

	it('moves each kind with a name it can declare', () => {
		for (const [kind, source, at] of cases) {
			const text = moved(source, at, 'heavyWork');
			expect(text, kind).toContain('export function heavyWork(');
			expect(() => compile(text, id, { dev: true }), kind).not.toThrow();
		}
	});

	it('refuses a name that is not an ASCII identifier (the worker proxy exports no other), and says so', () => {
		for (const name of ['', '1a', 'a-b', 'a b', 'x.y', '`x`', 'a;b', '@x', 'π', 'café']) {
			const result = move(HANDLER, 'onClick', name || ' ');
			expect(result?.edits, `name ${JSON.stringify(name)}`).toBeUndefined();
			expect(result?.message).toContain('is not a name a function can have');
		}
	});

	it('refuses keywords and the words strict mode and modules reserve', () => {
		const words = [
			'delete',
			'class',
			'default',
			'function',
			'null',
			'true',
			'await',
			'yield',
			'let',
			'static',
			'implements',
			'interface',
			'package',
			'private',
			'protected',
			'public',
			'enum',
			'eval',
			'arguments',
			'undefined',
		];
		for (const name of words) {
			const result = move(HANDLER, 'onClick', name);
			expect(result?.edits, name).toBeUndefined();
			expect(result?.message, name).toContain(`\`${name}\` is not a name a function can have`);
		}
	});

	it('refuses the name of what the move itself imports', () => {
		// The hook the call site needs: `useRef` for a handler that waits, `use`
		// for a memo or render region, and the block's `WorkerCallContext` for an
		// effect.
		for (const [source, at, name] of [
			[HANDLER, 'onClick', 'useRef'],
			[MEMO, 'useMemo(', 'use'],
			[RENDER, 'export function Longest', 'use'],
			[EFFECT, 'useEffect(', 'WorkerCallContext'],
		]) {
			const result = move(source, at, name);
			expect(result?.edits, name).toBeUndefined();
			expect(result?.message, name).toContain(`\`${name}\` is not a name the module leaves free`);
		}
	});

	it('refuses a name the page or the worker block already declares', () => {
		const withBlock = HANDLER.replace(
			'export function Counter',
			'module worker {\n\texport function taken(n: number) {\n\t\treturn n;\n\t}\n}\n\nexport function Counter',
		);
		for (const name of ['Counter', 'useState', 'props', 'taken']) {
			const result = move(withBlock, 'onClick', name);
			expect(result?.edits, name).toBeUndefined();
			expect(result?.message, name).toContain('is not a name the module leaves free');
		}
	});

	it('keeps a name that the other kinds import free for this kind', () => {
		// `use` is not imported by a handler move, and `useRef` is not by a memo.
		expect(() => compile(moved(HANDLER, 'onClick', 'use'), id, { dev: true })).not.toThrow();
		expect(() => compile(moved(MEMO, 'useMemo(', 'useRef'), id, { dev: true })).not.toThrow();
	});
});

describe('Move to module worker: line endings', () => {
	it('uses the file’s CRLF for every new line, and leaves LF files alone', () => {
		for (const [source, at] of [
			[HANDLER, 'onClick'],
			[EFFECT, 'useEffect('],
			[MEMO, 'useMemo('],
			[RENDER, 'export function Longest'],
		] as const) {
			const lf = moved(source, at);
			expect(lf, at).not.toContain('\r');
			const crlf = moved(source.replaceAll('\n', '\r\n'), at);
			expect(crlf.replace(/\r\n/g, '\n'), at).toBe(lf);
			expect(crlf.match(/(?<!\r)\n/g), at).toBeNull();
			expect(() => compile(crlf, id, { dev: true }), at).not.toThrow();
		}
	});

	it('removes a moved statement’s line, with a blank line, in a CRLF file', () => {
		const source = `'use strong';
import { useState } from 'octane';

const SCALE = 7;

export function Counter(props: { n: number }) @{
	const [total, setTotal] = useState(0);
	<button onClick={() => {
		let sum = 0;
		for (let i = 0; i < props.n * 1000; i++) sum += (i % SCALE);
		setTotal(sum);
	}}>{String(total)}</button>
}
`;
		const lf = moved(source, 'onClick');
		const crlf = moved(source.replaceAll('\n', '\r\n'), 'onClick');
		expect(crlf.replace(/\r\n/g, '\n')).toBe(lf);
		expect(crlf.match(/(?<!\r)\n/g)).toBeNull();
	});
});

describe('Move to module worker: handlers that share an element', () => {
	const two = (focus: string) => `'use strong';
import { useState } from 'octane';
export function Field(props: { n: number }) @{
	const [t, setT] = useState(0);
	<input
		value={String(t)}
		onFocus={${focus}}
		onInput={() => {
			let s = 0;
			for (let i = 0; i < props.n * 1000; i++) s += i % 7;
			setT(s);
		}}
	/>
}
`;

	it('moves the one handler with work when the others have none', () => {
		const source = two('() => setT(1)');
		const text = moved(source, '<input');
		expect(text).toContain('export function ');
		expect(text).toContain('onFocus={() => setT(1)}');
		expect(text).toMatch(/onInput=\{async \(\)/);
		expect(() => compile(text, id, { dev: true })).not.toThrow();
	});

	it('still refuses when two handlers on the element could move, and says how to pick one', () => {
		const source = two(
			'() => { let s = 0; for (let i = 0; i < props.n * 1000; i++) s += i % 5; setT(s); }',
		);
		const result = move(source, '<input');
		expect(result?.edits).toBeUndefined();
		expect(result?.message).toContain('onFocus');
		expect(result?.message).toContain('onInput');
		expect(result?.message).toContain(
			'share this position. Point inside the one to move: at its function',
		);
		// Pointing inside one handler's function picks it.
		const second = moved(source, 'for (let i = 0; i < props.n * 1000; i++) s += i % 7');
		expect(second).toContain('onFocus={() => { let s = 0;');
	});

	it('answers null where no handler on the element has work to move', () => {
		const source = `'use strong';
import { useState } from 'octane';
export function Field() @{
	const [t, setT] = useState(0);
	<input
		value={String(t)}
		onFocus={() => setT(1)}
		onInput={() => setT(2)}
	/>
}
`;
		expect(move(source, '<input')).toBeNull();
	});
});

describe('Move to module worker: type-only page imports', () => {
	it('leaves no import of the package in the page the compiler builds', () => {
		// `import { type Token }` stays in the authored text when the move drops
		// the value specifiers, but the compiler strips it: the built page does
		// not load the package.
		const source = HANDLER.replace(
			"import { useState } from 'octane';",
			"import { useState } from 'octane';\nimport { type Token } from 'marked';",
		).replace('props: { n: number }', 'props: { n: number; token?: Token }');
		const text = moved(source, 'onClick');
		expect(text).toContain("import { type Token } from 'marked';");
		expect(compile(text, id, { dev: false }).code).not.toContain('marked');
		expect(compile(text, id, { dev: true }).code).not.toContain('marked');
	});
});
