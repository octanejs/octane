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
function workerExports(text: string) {
	return evaluateCompiledFixtureCode<Record<string, (...args: unknown[]) => unknown>>(
		compileWorkerChunk(text, id).code,
		id,
		'client',
		{},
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
	const [total, setTotal] = useState(0);
	const [last, setLast] = useState('');
	<label>
		{\`\${total} \${last}\`}
		<textarea
			onKeyDown={(event) => {
				let sum = 0;
				for (const line of event.currentTarget.value.split('\\n')) sum += weigh(line);
				event.preventDefault();
				setLast(\`\${event.key}:\${event.currentTarget.value.length}\`);
				setTotal(sum);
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
		// The later call resolves first. The earlier one lands after it, and is
		// ignored, so a slow call cannot overwrite a newer result.
		await act(async () => calls[1].resolve(2));
		expect(view.find('label').textContent).toBe('2 x:1');
		await act(async () => calls[0].resolve(6));
		expect(view.find('label').textContent).toBe('2 x:1');
	});

	it('moves an arrow handler’s expression body, which then sets its result', async () => {
		const text = moved(
			`'use strong';
import { useState } from 'octane';

export function LongLines(props: { text: string }) @{
	const [total, setTotal] = useState(0);
	<button onClick={() => setTotal(props.text.split('\\n').filter((line) => line.length > 3).length)}>
		{String(total)}
	</button>
}
`,
			'onClick',
			'countLong',
		);
		expect(workerExports(text).countLong('abcd\nab\nabcde')).toBe(2);
		const { page, calls } = loadPage<{ LongLines: (props: { text: string }) => unknown }>(text);
		view = mount(page.LongLines, { text: 'abcd' });
		view.click('button');
		expect(calls.map(({ name, args }) => [name, args])).toEqual([['countLong', ['abcd']]]);
		await act(async () => calls[0].resolve(1));
		expect(view.find('button').textContent).toBe('1');
	});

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
});
