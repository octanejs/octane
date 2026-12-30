// The "Move to module worker" action (#3479): the rewritten module runs the
// moved code in its worker block and keeps what the code it replaced did,
// though that code now waits for the worker.
import { afterEach, describe, expect, it } from 'vitest';
import { compile, moveToWorker } from 'octane/compiler';
import { prerender } from 'octane/static';
import { compileWorkerChunk } from '../src/compiler/compile.js';
import { act, flushEffects, mount } from './_helpers.js';
import { evaluateCompiledFixtureCode, loadCompiledFixtureSource } from './_server-fixture.js';

const id = '/src/App.tsrx';
type Modules = Record<string, Record<string, unknown>>;

function move(source: string, at: string, name?: string) {
	const offset = source.indexOf(at);
	expect(offset, at).not.toBe(-1);
	return moveToWorker(source, id, offset, name ? { name } : undefined);
}

/** The module with the move applied, which Strong accepts. */
function moved(source: string, at: string, name?: string) {
	const result = move(source, at, name);
	expect(result?.edits, result?.message).toBeDefined();
	let text = source;
	for (const edit of [...result!.edits!].sort((a, b) => b.start - a.start))
		text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
	expect(() => compile(text, id, { dev: true })).not.toThrow();
	return text;
}

/** The block's exports, as its worker runs them. */
function workerExports(text: string, modules: Modules = {}) {
	return evaluateCompiledFixtureCode<Record<string, (...args: unknown[]) => unknown>>(
		compileWorkerChunk(text, id).code,
		id,
		'client',
		modules,
	);
}

type Call = {
	name: string;
	args: unknown[];
	resolve(value: unknown): void;
	reject(error: unknown): void;
};

/** The page, whose worker calls wait for the test to settle them. */
function loadPage<T extends Record<string, any>>(text: string, modules: Modules = {}) {
	const calls: Call[] = [];
	const page = loadCompiledFixtureSource<T>(text, {
		id,
		mode: 'client',
		runtimeModules: {
			...modules,
			'octane/internal/worker-rpc': {
				__workerCall(_url: string, name: string, args: unknown[]) {
					const { promise, resolve, reject } = Promise.withResolvers();
					calls.push({ name, args, resolve, reject });
					return promise;
				},
			},
			'./App.tsrx?octane-worker-url': { default: '/App.worker.js' },
		},
	});
	return { page, calls };
}

/** The text a module renders on the server, where worker calls run in place. */
async function render(text: string, component: string, props: object) {
	const module = loadCompiledFixtureSource(text, { id, mode: 'server' });
	const container = document.createElement('div');
	container.innerHTML = (await prerender(module[component], props)).html;
	return container.querySelector('p')!.textContent;
}

let view: ReturnType<typeof mount> | null = null;
afterEach(() => {
	view?.unmount();
	view = null;
});

const WORD_COUNT = `'use strong';
import { useState } from 'octane';

const WEIGHT = 2;

function weigh(line: string): number {
	return line.split(' ').length * WEIGHT;
}

export function WordCount() @{
	const [presses, setPresses] = useState(0);
	const [last, setLast] = useState('');
	<label>
		{\`\${presses} \${last}\`}
		<textarea
			onKeyDown={(event) => {
				let sum = 0;
				for (const line of event.currentTarget.value.split('\\n')) sum += weigh(line);
				event.preventDefault();
				setPresses((count) => count + 1);
				setLast(\`\${event.key}:\${event.currentTarget.value.length}:\${sum}\`);
			}}
		/>
	</label>
}
`;

const SIMULATION = `'use strong';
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

// A module that already has a block, and imports from it.
const TREE = `'use strong';
import { use, useMemo } from 'octane';
import { count } from 'worker';

type Row = { id: number; parent: number; n: number };

module worker {
	export function count(rows: Row[]) {
		return rows.length;
	}
}

export function TreeTotals(props: { rows: Row[] }) @{
	const totals = useMemo(() => {
		const sums = new Map<number, number>();
		for (const row of props.rows) {
			let sum = 0;
			for (const other of props.rows) if (other.parent === row.id) sum += other.n;
			sums.set(row.id, sum);
		}
		return sums;
	}, [props.rows]);
	const size = use(count(props.rows));
	<p>{\`\${size}: \${[...totals].map(([id, sum]) => \`\${id}=\${sum}\`).join(',')}\`}</p>
}

export function Longest(props: { text: string }) @{
	let longest = 0;
	for (const line of props.text.split('\\n')) longest = Math.max(longest, line.length);
	<p>{String(longest)}</p>
}
`;

// A handler that awaits its own work after the slow part.
const SAVED = `'use strong';
import { useState } from 'octane';
import { log, save } from './log.ts';

export function Saved() @{
	const [total, setTotal] = useState(0);
	<label>
		{String(total)}
		<textarea
			onKeyDown={async (event) => {
				let sum = 0;
				for (const line of event.currentTarget.value.split('\\n')) sum += line.split(' ').length;
				log('a');
				await save();
				log('b');
				setTotal(sum);
			}}
		/>
	</label>
}
`;

const rows = [
	{ id: 1, parent: 0, n: 1 },
	{ id: 2, parent: 1, n: 2 },
	{ id: 3, parent: 1, n: 3 },
	{ id: 4, parent: 2, n: 4 },
];

describe('Move to module worker', () => {
	it('moves a handler’s work with its helpers, deciding the event before the call and keeping only the latest result', async () => {
		const text = moved(WORD_COUNT, 'onKeyDown', 'countWords');
		// The helper and the constant it reads move with the code into a new block.
		expect(workerExports(text).countWords('a b\nc')).toBe(6);
		expect(text.slice(0, text.indexOf('module worker'))).not.toContain('function weigh');

		const { page, calls } = loadPage<{ WordCount: () => unknown }>(text);
		view = mount(page.WordCount);
		const area = view.find('textarea') as HTMLTextAreaElement;
		const press = (value: string, key: string) => {
			area.value = value;
			const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
			area.dispatchEvent(event);
			return event;
		};
		// `preventDefault()` only counts while the event dispatches, so it runs
		// before the call, and the event's values are read then too.
		expect(press('a b\nc', 'Enter').defaultPrevented).toBe(true);
		expect(press('a', 'x').defaultPrevented).toBe(true);
		area.value = 'later';
		expect(calls.map(({ name, args }) => [name, args])).toEqual([
			['countWords', ['a b\nc']],
			['countWords', ['a']],
		]);
		// What does not use the result runs before the call, for every event.
		await act(async () => {});
		expect(view.find('label').textContent).toBe('2 ');
		// The later call resolves first. The earlier one lands after it, and is
		// ignored, so a slow call cannot overwrite a newer result.
		await act(async () => calls[1].resolve(2));
		expect(view.find('label').textContent).toBe('2 x:1:2');
		await act(async () => calls[0].resolve(6));
		expect(view.find('label').textContent).toBe('2 x:1:2');
	});

	it.each(['() =>', 'async (event: MouseEvent) =>'])(
		'moves an arrow handler’s expression body (%s), which then sets its result',
		async (arrow) => {
			const text = moved(
				`'use strong';
import { useState } from 'octane';

export function LongLines(props: { text: string }) @{
	const [total, setTotal] = useState(0);
	<button onClick={${arrow} setTotal(props.text.split('\\n').filter((line) => line.length > 3).length)}>
		{String(total)}
	</button>
}
`,
				'onClick',
				'countLong',
			);
			expect(workerExports(text).countLong('abcd\nab\nabcde')).toBe(2);
			const { page, calls } = loadPage<{ LongLines: (props: { text: string }) => unknown }>(text);
			view?.unmount();
			view = mount(page.LongLines, { text: 'abcd' });
			view.click('button');
			expect(calls.map(({ name, args }) => [name, args])).toEqual([['countLong', ['abcd']]]);
			await act(async () => calls[0].resolve(1));
			expect(view.find('button').textContent).toBe('1');
		},
	);

	it('waits only with the code that uses the result, and refuses code a replaced call would skip', () => {
		// Code that uses the result through a name it declares waits with it.
		moved(
			WORD_COUNT.replace(
				'setLast(`${event.key}:${event.currentTarget.value.length}:${sum}`);',
				'const doubled = sum * 2;\n\t\t\t\tsetLast(`${event.key}:${doubled}`);',
			),
			'onKeyDown',
		);
		// Code that does not, after code that does, would be skipped.
		const after = move(
			WORD_COUNT.replace('setPresses((count) => count + 1);\n\t\t\t\t', '').replace(
				'${sum}`);',
				'${sum}`);\n\t\t\t\tsetPresses((count) => count + 1);',
			),
			'onKeyDown',
		);
		expect(after?.message).toContain("Line 21 does not use the worker's result");
		expect(after?.message).toContain('Move it above line 20 first.');
		expect(after?.edits).toBeUndefined();
	});

	it('lets a press that returns before using the result leave an earlier call to land', async () => {
		const text = moved(
			WORD_COUNT.replace(
				'setPresses((count) => count + 1);',
				"setPresses((count) => count + 1);\n\t\t\t\tif (event.key === 'Shift') return;",
			),
			'onKeyDown',
		);
		const { page, calls } = loadPage<{ WordCount: () => unknown }>(text);
		view = mount(page.WordCount);
		const area = view.find('textarea') as HTMLTextAreaElement;
		for (const [value, key] of [
			['a b\nc', 'Enter'],
			['a', 'Shift'],
		]) {
			area.value = value;
			area.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
		}
		await act(async () => calls[0].resolve(6));
		expect(view.find('label').textContent).toBe('2 Enter:5:6');
	});

	it('keeps an async handler’s later code in order around its own await', async () => {
		const text = moved(SAVED, 'let sum');
		const order: string[] = [];
		let saved!: () => void;
		const { page, calls } = loadPage<{ Saved: () => unknown }>(text, {
			'./log.ts': {
				log: (step: string) => order.push(`${step} after ${calls.length} call`),
				save: () => new Promise<void>((resolve) => (saved = resolve)),
			},
		});
		view = mount(page.Saved);
		const area = view.find('textarea') as HTMLTextAreaElement;
		area.value = 'a b\nc';
		area.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }));
		expect(order).toEqual(['a after 1 call']);
		await act(async () => calls[0].resolve(3));
		expect(order).toEqual(['a after 1 call']);
		expect(view.find('label').textContent).toBe('0');
		await act(async () => saved());
		expect(order).toEqual(['a after 1 call', 'b after 1 call']);
		expect(view.find('label').textContent).toBe('3');
	});

	it('lands the call whose later code the handler ran last before the move', async () => {
		const text = moved(SAVED, 'let sum');
		const saves: Array<() => void> = [];
		const { page, calls } = loadPage<{ Saved: () => unknown }>(text, {
			'./log.ts': {
				log() {},
				save: () => new Promise<void>((resolve) => saves.push(resolve)),
			},
		});
		view = mount(page.Saved);
		const area = view.find('textarea') as HTMLTextAreaElement;
		for (const value of ['a b c', 'a']) {
			area.value = value;
			area.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }));
		}
		// The second save finishes first, so the first event sets its total
		// last, as it did before the move.
		await act(async () => saves[1]());
		await act(async () => saves[0]());
		await act(async () => {
			calls[0].resolve(3);
			calls[1].resolve(1);
		});
		expect(view.find('label').textContent).toBe('3');
	});

	it('moves the value an assignment stores, unless the assignment reads what another event can change', async () => {
		const source = (operator: string) => `'use strong';
let latest = 0;

export function last() {
	return latest;
}

export function LongLines(props: { text: string }) @{
	<button
		onClick={() => {
			latest ${operator} props.text.split('\\n').filter((line) => line.length > 3).length;
		}}
	>
		{props.text}
	</button>
}
`;
		const text = moved(source('='), 'onClick');
		const { page, calls } = loadPage<{
			LongLines: (props: { text: string }) => unknown;
			last: () => number;
		}>(text);
		view = mount(page.LongLines, { text: 'abcd' });
		view.click('button');
		await act(async () => calls[0].resolve(1));
		expect(page.last()).toBe(1);

		const compound = move(source('+='), 'onClick');
		expect(compound?.message).toContain('evaluates `latest`');
		expect(compound?.edits).toBeUndefined();

		// A cast does not hide the object a member target evaluates first.
		const cast = move(
			source('=')
				.replace('let latest = 0;', 'let latest = { count: 0 };')
				.replace('return latest;', 'return latest.count;')
				.replace('latest = props', '(latest.count as number) = props')
				.replace(
					'export function last()',
					'export function reset() {\n\tlatest = { count: 0 };\n}\n\nexport function last()',
				),
			'onClick',
		);
		expect(cast?.message).toContain('evaluates `latest.count as number`');
		expect(cast?.edits).toBeUndefined();
	});

	it('refuses a handler whose latest call the component cannot keep track of', () => {
		const handler = `(event: KeyboardEvent & { currentTarget: HTMLTextAreaElement }) => {
	let sum = 0;
	for (const line of event.currentTarget.value.split('\\n')) sum += line.split(' ').length;
	record(sum);
}`;
		const outside = move(
			`'use strong';
import { record } from './log.ts';

const onKey = ${handler};

export function WordCount() @{
	<textarea onKeyDown={onKey} />
}
`,
			'let sum',
		);
		expect(outside?.message).toContain('declared outside `WordCount`');
		expect(outside?.edits).toBeUndefined();

		const expressionBody = move(
			`'use strong';
import { record } from './log.ts';

export const WordCount = () => <textarea onKeyDown={${handler}} />;
`,
			'let sum',
		);
		expect(expressionBody?.message).toContain('no block body');
		expect(expressionBody?.edits).toBeUndefined();
	});

	it('moves an argument only when what its statement evaluates first keeps its value', async () => {
		const source = (first: string) => `'use strong';
import { record, show } from './log.ts';

export function LongLines(props: { text: string }) @{
	<button
		onClick={() => {
			show(${first}, props.text.split('\\n').filter((line) => line.length > 3).length);
		}}
	>
		{props.text}
	</button>
}
`;
		const refused = move(source('record(props.text)'), 'onClick');
		expect(refused?.message).toContain('`record(props.text)`');
		expect(refused?.edits).toBeUndefined();

		const text = moved(source('props'), 'onClick');
		const shown: unknown[][] = [];
		const { page, calls } = loadPage<{ LongLines: (props: { text: string }) => unknown }>(text, {
			'./log.ts': { record() {}, show: (...args: unknown[]) => shown.push(args) },
		});
		view = mount(page.LongLines, { text: 'abcd' });
		view.click('button');
		await act(async () => calls[0].resolve(1));
		expect(shown).toEqual([[{ text: 'abcd' }, 1]]);

		// The handler's own names keep their value while it waits, even ones it
		// assigns.
		moved(
			`'use strong';
import { useRef } from 'octane';
import { show } from './log.ts';

export function Widths(props: { text: string }) @{
	const box = useRef<HTMLButtonElement>(null);
	<button
		ref={box}
		onClick={() => {
			let width = box.current!.offsetWidth;
			width *= 2;
			show(width, props.text.split('\\n').filter((line) => line.length > 3).length);
		}}
	>
		{props.text}
	</button>
}
`,
			'onClick',
		);
	});

	it('moves a constant’s import with it', () => {
		const text = moved(
			`'use strong';
import { useState } from 'octane';
import { marked } from 'marked';

const HEADING = marked.parse('# x');

function weigh(line: string): number {
	return line.split(' ').length * HEADING.length;
}

export function WordCount() @{
	const [total, setTotal] = useState(0);
	<textarea
		value={String(total)}
		onKeyDown={(event) => {
			let sum = 0;
			for (const line of event.currentTarget.value.split('\\n')) sum += weigh(line);
			setTotal(sum);
		}}
	/>
}
`,
			'onKeyDown',
			'countWords',
		);
		const marked = { parse: (text: string) => `<h1>${text.slice(2)}</h1>` };
		expect(workerExports(text, { marked: { marked } }).countWords('a b')).toBe(20);
		expect(text.slice(0, text.indexOf('module worker'))).not.toContain('marked');
	});

	it.each(['useLayoutEffect', 'useInsertionEffect'])(
		'refuses %s, which has to finish before paint',
		(hook) => {
			const result = move(SIMULATION.replaceAll('useEffect', hook), `${hook}(`);
			expect(result?.message).toContain(`\`${hook}\` finishes before the browser paints`);
			expect(result?.edits).toBeUndefined();
		},
	);

	it('moves an effect’s work into a call its cleanup aborts, and ignores the result once aborted', async () => {
		const text = moved(SIMULATION, 'useEffect(', 'simulate');
		const expected = (steps: number) => {
			let x = 0;
			for (let i = 0; i < steps; i++) x = (x * 31 + i) % 1000003;
			return x;
		};
		expect(workerExports(text).simulate(50, { signal: new AbortController().signal })).toBe(
			expected(50),
		);

		const log: number[] = [];
		const { page, calls } = loadPage<{ Simulation: (props: { steps: number }) => unknown }>(text, {
			'./log.ts': { record: (x: number) => log.push(x) },
		});
		const signal = (index: number) => (calls[index].args[1] as { signal: AbortSignal }).signal;
		view = mount(page.Simulation, { steps: 5 });
		flushEffects();
		expect(calls.map(({ name, args }) => [name, args[0]])).toEqual([['simulate', 5]]);
		expect(signal(0).aborted).toBe(false);

		// A call that resolved just before the cleanup ran lands after it.
		calls[0].resolve(1);
		view.update(page.Simulation, { steps: 6 });
		flushEffects();
		expect(signal(0).aborted).toBe(true);
		await act(async () => calls[1].resolve(2));
		expect(log).toEqual([2]);

		// Unmounting aborts the call in flight, and the rejection that follows
		// is not an error.
		view.update(page.Simulation, { steps: 7 });
		flushEffects();
		view.unmount();
		view = null;
		expect(signal(2).aborted).toBe(true);
		await act(async () => calls[2].reject(signal(2).reason));
		expect(log).toEqual([2]);
	});

	it('moves a useMemo callback into an existing block, read with use()', async () => {
		const text = moved(TREE, 'useMemo(');
		const before = await render(TREE, 'TreeTotals', { rows });
		expect(before).toBe('4: 1=5,2=4,3=0,4=0');
		expect(await render(text, 'TreeTotals', { rows })).toBe(before);
		// The block keeps its export, and nothing reads `useMemo` now.
		expect(Object.keys(workerExports(text))).toContain('count');
		expect(text).not.toContain('useMemo');
	});

	it('moves a region of the render, read with use()', async () => {
		const text = moved(TREE, 'export function Longest');
		const props = { text: 'ab\nabcd\nabc' };
		const before = await render(TREE, 'Longest', props);
		expect(before).toBe('4');
		expect(await render(text, 'Longest', props)).toBe(before);
	});

	it('refuses a handler whose event decision depends on the work', () => {
		const result = move(
			`'use strong';
import { useState } from 'octane';

export function Lines() @{
	const [total, setTotal] = useState(0);
	<input
		value={String(total)}
		onKeyDown={(event) => {
			let sum = 0;
			for (const line of event.currentTarget.value.split('\\n')) sum += line.length;
			if (sum > 10) event.preventDefault();
			setTotal(sum);
		}}
	/>
}
`,
			'onKeyDown',
		);
		expect(result?.message).toContain('`event.preventDefault()`');
		expect(result?.edits).toBeUndefined();
	});

	it('names the alternative where a worker would not help, and moves nothing', () => {
		const lose = move(
			`'use strong';
import { useState } from 'octane';

type Row = { id: number; n: number };

export function SortRows(props: { rows: Row[] }) @{
	const [sorted, setSorted] = useState(() => props.rows);
	<button onClick={() => setSorted([...props.rows].sort((a, b) => a.n - b.n))}>
		{String(sorted.length)}
	</button>
}
`,
			'onClick',
		);
		expect(lose?.message).toContain('would not help');
		expect(lose?.edits).toBeUndefined();

		const index = move(
			`'use strong';
import { useState } from 'octane';

type Row = { id: number; n: number };

export function SelectedRows(props: { rows: Row[]; ids: number[] }) @{
	const [count, setCount] = useState(0);
	<button
		onClick={() => {
			let hits = 0;
			for (const row of props.rows) if (props.ids.includes(row.id)) hits++;
			setCount(hits);
		}}
	>
		{String(count)}
	</button>
}
`,
			'onClick',
		);
		expect(index?.message).toContain('`Set`');
		expect(index?.edits).toBeUndefined();
	});

	it('offers nothing for code that cannot leave the page', () => {
		// The handler reads layout, which only the page has.
		const source = `'use strong';
import { useRef, useState } from 'octane';

export function Measure(props: { rows: number[] }) @{
	const box = useRef<HTMLDivElement>(null);
	const [width, setWidth] = useState(0);
	<div ref={box}>
		<button
			onClick={() => {
				let total = 0;
				for (const n of props.rows) total += n * box.current!.offsetWidth;
				setWidth(total);
			}}
		>
			{String(width)}
		</button>
	</div>
}
`;
		expect(move(source, 'onClick')).toBe(null);
		// Nor where nothing is selected, or in a module that is not Strong.
		expect(move(source, '<div')).toBe(null);
		expect(move(WORD_COUNT.replace(`'use strong';\n`, ''), 'onKeyDown')).toBe(null);
	});

	it('refuses an export name the module already uses', () => {
		const result = move(WORD_COUNT, 'onKeyDown', 'weigh');
		expect(result?.message).toContain('`weigh`');
		expect(result?.edits).toBeUndefined();
	});

	// The action searches every window of a long handler. The development
	// notes narrow their search past a budget, but a request to move does not.
	it('moves a call to a local recursive helper in a long handler', () => {
		const filler = Array.from(
			{ length: 80 },
			(_, index) => `\t\t\tconst v${index} = (props.n * ${index + 1}) % 7;`,
		).join('\n');
		const source = `'use strong';
import { useState } from 'octane';
export function Fib(props: { n: number }) @{
	const [value, setValue] = useState(0);
	<button
		onClick={() => {
${filler}
			function fib(k: number): number {
				return k < 2 ? k : fib(k - 1) + fib(k - 2);
			}
			let answer = 0;
			answer = fib(props.n);
			setValue(answer);
		}}
	>
		{String(value)}
	</button>
}
`;
		const text = moved(source, 'answer = fib');
		expect(text).toContain('module worker');
		expect(text).toContain('fib(');
	});

	// The search skips windows that cannot move or have no work, so a handler of
	// hundreds of statements takes milliseconds, not the seconds that scanning
	// every window cost (about 10 s for 400 statements). The bound is far above
	// the time it takes, so a slow runner does not fail it.
	// Classifying `total` runs `weigh`, which reads `total`. What the search
	// finds there must not depend on which windows it scans.
	it('moves a call in a handler whose value and helper read each other', () => {
		const source = `'use strong';
import { useState } from 'octane';
export function Mutual(props: { n: number }) @{
	const [value, setValue] = useState(0);
	<button
		onClick={() => {
			const weigh = (k: number): number => (k ? total + weigh(k - 1) : 0),
				total = weigh(0);
			weigh(props.n), total;
			setValue(total);
		}}
	>
		{String(value)}
	</button>
}
`;
		const text = moved(source, 'weigh(props.n)');
		expect(text).toContain('module worker');
	});

	it('moves a region of four statements in a handler of 400 statements', () => {
		const filler = Array.from(
			{ length: 400 },
			(_, index) => `\t\t\tconst v${index} = (props.n * ${index + 1}) % 7;`,
		).join('\n');
		const source = `'use strong';
import { useState } from 'octane';
export function Fib(props: { n: number }) @{
	const [value, setValue] = useState(0);
	<button
		onClick={() => {
${filler}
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
}
`;
		const start = performance.now();
		const result = move(source, 'answer = fib');
		expect(performance.now() - start).toBeLessThan(3000);
		expect(result?.edits).toBeDefined();
	});

	it('finds no region in a handler of 400 statements without work, in a moment', () => {
		const filler = Array.from(
			{ length: 400 },
			(_, index) => `\t\t\tconst v${index} = (props.n * ${index + 1}) % 7;`,
		).join('\n');
		const source = `'use strong';
import { useState } from 'octane';
export function Plain(props: { n: number }) @{
	const [value, setValue] = useState(0);
	<button
		onClick={() => {
${filler}
			setValue(v0);
		}}
	>
		{String(value)}
	</button>
}
`;
		const start = performance.now();
		expect(move(source, 'onClick')).toBe(null);
		expect(performance.now() - start).toBeLessThan(3000);
	});

	it('moves a region of four statements in a long handler', () => {
		const filler = Array.from(
			{ length: 80 },
			(_, index) => `\t\t\tconst v${index} = (props.n * ${index + 1}) % 7;`,
		).join('\n');
		const source = `'use strong';
import { useState } from 'octane';
export function Fib(props: { n: number }) @{
	const [value, setValue] = useState(0);
	<button
		onClick={() => {
${filler}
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
}
`;
		const text = moved(source, 'answer = fib');
		expect(text).toContain('module worker');
		expect(text).toContain('fib(');
	});
});
