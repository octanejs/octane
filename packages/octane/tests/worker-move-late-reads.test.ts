// The "Move to module worker" action (#3479) keeps what a handler does around
// the call it moves. Code that waits for the result reads late, and code that
// leaves the handler early must not leave the call unawaited.
import { afterEach, describe, expect, it } from 'vitest';
import { compile, moveToWorker } from 'octane/compiler';
import { act, mount } from './_helpers.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

const id = '/src/App.tsrx';

function move(source: string, at: string, name?: string) {
	const offset = source.indexOf(at);
	expect(offset, at).not.toBe(-1);
	return moveToWorker(source, id, offset, name ? { name } : undefined);
}

function moved(source: string, at: string, name?: string) {
	const result = move(source, at, name);
	expect(result?.edits, result?.message).toBeDefined();
	let text = source;
	for (const edit of [...result!.edits!].sort((a, b) => b.start - a.start))
		text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
	expect(() => compile(text, id, { dev: true })).not.toThrow();
	return text;
}

type Call = { name: string; args: unknown[]; resolve(v: unknown): void; reject(e: unknown): void };

function loadPage<T extends Record<string, any>>(
	text: string,
	modules: Record<string, Record<string, unknown>> = {},
) {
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

let muted = false;
let view: ReturnType<typeof mount> | null = null;
afterEach(() => {
	muted = false;
	view?.unmount();
	view = null;
});

/** A handler whose slow loop is followed by `tail`. */
const handler = (head: string, tail: string) => `'use strong';
import { useState, useRef } from 'octane';
${head}
export function A(props: { n: number }) @{
	const [total, setTotal] = useState(0);
	const bonus = useRef(0);
	<button onClick={() => {
		let sum = 0;
		for (let i = 0; i < props.n * 1000; i++) sum += i % 7;
		${tail}
	}}>{String(total)}</button>
}
`;

describe('Move to module worker: code that waits for the result', () => {
	it.each([
		['a ref’s current', '', 'setTotal(sum + bonus.current);', 'bonus.current'],
		[
			'a module let that something assigns',
			'let counter = 0;\nexport function bump() { counter++; }',
			'setTotal(sum + counter);',
			'counter',
		],
		['the scroll position', '', 'setTotal(sum + scrollY);', 'scrollY'],
		[
			'a read in a nested expression',
			'',
			'setTotal(sum + [1].map((x) => x + bonus.current)[0]);',
			'bonus.current',
		],
	])('refuses a move that reads %s after the call', (_label, top, tail, read) => {
		const result = move(handler(top, tail), 'onClick');
		expect(result?.edits).toBeUndefined();
		expect(result?.message).toContain(`reads \`${read}`);
		expect(result?.message).toContain('Read it into a `const` above this code first.');
	});

	it.each([
		['a computed ref read', "setTotal(sum + bonus['current']);", "bonus['current']"],
		[
			'a ref reached through a handler local',
			'const local = bonus;\n\t\tsetTotal(sum + local.current);',
			'local.current',
		],
		['a template-literal member', 'setTotal(sum + bonus[`current`]);', 'bonus[`current`]'],
		[
			'a ref destructured',
			'if (sum > 0) {\n\t\t\tconst { current } = bonus;\n\t\t\tsetTotal(sum + current);\n\t\t}',
			'{ current } = bonus',
		],
		[
			'a default parameter that runs on the spot',
			'setTotal([undefined].map((x = bonus.current) => x + sum)[0]);',
			'bonus.current',
		],
		[
			'a cast function called on the spot',
			'setTotal(sum + ((() => bonus.current) as () => number)());',
			'bonus.current',
		],
		[
			'a call back that runs on the spot',
			'setTotal([sum].map((x) => x + bonus.current)[0]);',
			'bonus.current',
		],
		['the scroll position through window', 'setTotal(sum + window.scrollY);', 'window.scrollY'],
		[
			'a default nested in a destructured parameter',
			'setTotal([{}].map(({ x = bonus.current }) => x + sum)[0]);',
			'bonus.current',
		],
		[
			'a function called through .call',
			'setTotal(sum + (() => bonus.current).call(null));',
			'bonus.current',
		],
		[
			'a ref destructured in a loop header',
			'for (const { current } of [bonus]) setTotal(sum + current);',
			'{ current }',
		],
		[
			'a ref reached through a reassigned local',
			'let local = { current: 0 };\n\t\tlocal = bonus;\n\t\tsetTotal(sum + local.current);',
			'local.current',
		],
		[
			'a ref destructured by a callback parameter',
			'setTotal([bonus].map(({ current }) => current + sum)[0]);',
			'{ current }',
		],
		[
			'a ref destructured by a for-of assignment',
			'let current = 0;\n\t\tfor ({ current } of [bonus]) setTotal(sum + current);',
			'{ current }',
		],
		[
			'a callback chosen by a conditional',
			'setTotal(sum + [0].map(sum > 1 ? (x) => x + bonus.current : (x) => x)[0]);',
			'bonus.current',
		],
		[
			'a callback chosen by a logical expression',
			'setTotal(sum + [0].map(props.f ?? ((x) => x + bonus.current))[0]);',
			'bonus.current',
		],
		[
			'the scroll position through an alias of window',
			'const w = window;\n\t\tsetTotal(sum + w.scrollY);',
			'w.scrollY',
		],
		[
			'a ref destructured through a quoted key',
			"if (sum > 0) {\n\t\t\tconst { 'current': c } = bonus;\n\t\t\tsetTotal(sum + c);\n\t\t}",
			"{ 'current': c } = bonus",
		],
		[
			'a ref destructured in a nested pattern',
			'if (sum > 0) {\n\t\t\tconst { r: { current } } = { r: bonus };\n\t\t\tsetTotal(sum + current);\n\t\t}',
			'{ r: { current } } = { r: bonus }',
		],
		[
			'a ref pulled out of an object literal',
			'const { r } = { r: bonus };\n\t\tsetTotal(sum + r.current);',
			'r.current',
		],
	])('refuses %s', (_label, tail, read) => {
		const result = move(handler('', tail), 'onClick');
		expect(result?.message).toContain(`reads \`${read}`);
	});

	it('refuses a scroll position its statement reads before a moved expression', () => {
		const result = move(
			`'use strong';
import { log } from './log.ts';
export function L(props: { text: string }) @{
	<button onClick={() => {
		log(scrollY, props.text.split('\\n').filter((line) => line.length > 3).length);
	}}>{props.text}</button>
}
`,
			'onClick',
		);
		expect(result?.edits).toBeUndefined();
		expect(result?.message).toContain('evaluates `scrollY`');
	});

	it('sees a module let that is assigned through a pattern or a for-of', () => {
		for (const write of [
			'[counter] = [1];',
			'for (counter of [1]) {}',
			'({ counter } = { counter: 1 });',
		]) {
			const result = move(
				handler(
					`let counter = 0;\nexport function bump() { ${write} }`,
					'setTotal(sum + counter);',
				),
				'onClick',
			);
			expect(result?.message, write).toContain('reads `counter`');
		}
	});

	it('leaves safe reads that look like unsafe ones', () => {
		// A prop named `current`, a callback parameter named like a global, and
		// a function the code stores without calling.
		const prop = handler('', 'setTotal(sum + props.current);').replace(
			'{ n: number }',
			'{ n: number; current: number }',
		);
		moved(prop, 'onClick');
		moved(
			handler(
				'',
				'const out = { current: 0 };\n\t\tout.current += sum;\n\t\tsetTotal(out.current);',
			),
			'onClick',
		);
		moved(
			handler('', 'for (const { current } of [{ current: sum }]) setTotal(current);'),
			'onClick',
		);
		moved(handler('', 'setTotal([sum].map((document) => document + 1)[0]);'), 'onClick');
		moved(
			handler(
				'',
				'const later = { value: sum, read: () => bonus.current };\n\t\tsetTotal(later.value);',
			),
			'onClick',
		);
		// A choice of function the code stores, not calls, and a page write
		// through an alias of the page.
		moved(
			handler(
				'',
				'const pick = sum > 1 ? () => bonus.current : null;\n\t\tsetTotal(pick ? sum : 0);',
			),
			'onClick',
		);
		moved(
			handler('', 'const w = window;\n\t\tw.name = String(sum);\n\t\tsetTotal(sum);'),
			'onClick',
		);
		// A function an `&&` only tests, so never calls.
		moved(
			handler('', 'setTotal(sum + [0].map((() => bonus.current) && ((x) => x))[0]);'),
			'onClick',
		);
	});

	it('moves code that writes to the page or reads the clock after the work', () => {
		// The page's objects stay the same objects, and the clock reads after the
		// work in the original too.
		moved(handler('', 'setTotal(sum);\n\t\tdocument.title = String(sum);'), 'onClick');
		const timed = `'use strong';
import { useState } from 'octane';
import { log } from './log.ts';
export function A(props: { n: number }) @{
	const [total, setTotal] = useState(0);
	<button onClick={() => {
		const t0 = performance.now();
		let sum = 0;
		for (let i = 0; i < props.n * 1000; i++) sum += i % 7;
		setTotal(sum);
		log(sum, performance.now() - t0);
	}}>{String(total)}</button>
}
`;
		moved(timed, 'onClick');
	});

	it('still reads before an await the handler had, as a read in that statement', () => {
		const source = (tail: string) => `'use strong';
import { useState, useRef } from 'octane';
import { save } from './log.ts';
export function A(props: { n: number }) @{
	const [total, setTotal] = useState(0);
	const bonus = useRef(0);
	<button onClick={async () => {
		let sum = 0;
		for (let i = 0; i < props.n * 1000; i++) sum += i % 7;
		${tail}
	}}>{String(total)}</button>
}
`;
		// Read when the handler calls `save`, before it suspends.
		const before = move(source('await save(sum + bonus.current);\n\t\tsetTotal(sum);'), 'onClick');
		expect(before?.message).toContain('reads `bonus.current`');
		// An await that may not run leaves later code as early as it was.
		const maybe = move(
			source('if (sum > 5) await save();\n\t\tsetTotal(sum + bonus.current);'),
			'onClick',
		);
		expect(maybe?.message).toContain('reads `bonus.current`');
	});

	it('refuses a read that sits in a statement that uses a name the waiting code declares', () => {
		const result = move(
			handler('', 'const doubled = sum * 2;\n\t\tsetTotal(doubled + bonus.current);'),
			'onClick',
		);
		expect(result?.message).toContain('reads `bonus.current`');
	});

	it('moves reads that cannot change while the call runs', async () => {
		// Props, state values, locals, the result, a ref that is only written, and a
		// module constant.
		const text = moved(
			handler(
				'const STEP = 3;',
				'bonus.current = sum;\n\t\tsetTotal((t) => t + sum * STEP + props.n);',
			),
			'onClick',
		);
		const { page, calls } = loadPage<{ A: (props: { n: number }) => unknown }>(text);
		view = mount(page.A, { n: 1 });
		view.click('button');
		await act(async () => calls[0].resolve(10));
		expect(view.find('button').textContent).toBe('31');
	});

	it('reads a ref once the call has resolved when the read is written above the call', async () => {
		// The author's fix the message asks for: read into a const first.
		const above = `'use strong';
import { useState, useRef } from 'octane';
export function A(props: { n: number }) @{
	const [total, setTotal] = useState(0);
	const bonus = useRef(0);
	<button onClick={() => {
		const extra = bonus.current;
		let sum = 0;
		for (let i = 0; i < props.n * 1000; i++) sum += i % 7;
		setTotal(sum + extra);
	}}>{String(total)}</button>
}
`;
		const fixed = moved(above, 'onClick');
		const { page, calls } = loadPage<{ A: (props: { n: number }) => unknown }>(fixed);
		view?.unmount();
		view = mount(page.A, { n: 1 });
		view.click('button');
		await act(async () => calls[0].resolve(7));
		expect(view.find('button').textContent).toBe('7');
	});

	it('reads the event before the call when the statement that awaits reads it', async () => {
		// `await save(…, event.currentTarget.value)` reads the target before it
		// suspends, so the moved handler must too: by the time the worker call
		// resolves, the event's dispatch is over and `currentTarget` is null.
		const text = moved(
			`'use strong';
import { useState } from 'octane';
import { save } from './log.ts';
export function A(props: { n: number }) @{
	const [total, setTotal] = useState(0);
	<input data-total={String(total)} onInput={async (event) => {
		let sum = 0;
		for (let i = 0; i < props.n * 1000; i++) sum += i % 7;
		await save(sum, event.currentTarget.value);
		setTotal(sum);
	}} />
}
`,
			'onInput',
		);
		const saved: unknown[][] = [];
		const { page, calls } = loadPage<{ A: (props: { n: number }) => unknown }>(text, {
			'./log.ts': { save: async (...args: unknown[]) => void saved.push(args) },
		});
		view = mount(page.A, { n: 1 });
		const input = view.find('input') as HTMLInputElement;
		input.value = 'typed';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		await act(async () => calls[0].resolve(5));
		expect(saved).toEqual([[5, 'typed']]);
		expect(input.dataset.total).toBe('5');
	});

	it.each([
		['an await inside what it awaits', 'await save(sum, await other(sum), event.target.value);'],
		[
			'a default its pattern reads once the await resolves',
			'const { value = event.target.value } = await other(sum);\n\t\tawait save(sum, {}, value);',
		],
	])('reads the event where the handler did after %s', async (_, statements) => {
		// The statement suspends at `other` before it reads `event.target.value`,
		// so the handler reads the input as it is once `other` resolves.
		const text = moved(
			`'use strong';
import { useState } from 'octane';
import { other, save } from './log.ts';
export function A(props: { n: number }) @{
	const [total, setTotal] = useState(0);
	<input data-total={String(total)} onInput={async (event) => {
		let sum = 0;
		for (let i = 0; i < props.n * 1000; i++) sum += i % 7;
		${statements}
		setTotal(sum);
	}} />
}
`,
			'onInput',
		);
		const saved: unknown[][] = [];
		let release!: () => void;
		const { page, calls } = loadPage<{ A: (props: { n: number }) => unknown }>(text, {
			'./log.ts': {
				other: () => new Promise<object>((resolve) => (release = () => resolve({}))),
				save: async (...args: unknown[]) => void saved.push(args),
			},
		});
		view = mount(page.A, { n: 1 });
		const input = view.find('input') as HTMLInputElement;
		input.value = 'typed';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		await act(async () => calls[0].resolve(5));
		input.value = 'typed more';
		await act(async () => release());
		expect(saved).toEqual([[5, {}, 'typed more']]);
		expect(input.dataset.total).toBe('5');
	});

	it('keeps an event decision after an await that may run where it is', () => {
		// When `save` is awaited, the original decides after the browser is done
		// with the event; hoisting the decision would change what that press does.
		const result = move(
			`'use strong';
import { useState } from 'octane';
import { save } from './log.ts';
export function A(props: { n: number }) @{
	const [total, setTotal] = useState(0);
	<form data-total={String(total)} onSubmit={async (event) => {
		let sum = 0;
		for (let i = 0; i < props.n * 1000; i++) sum += i % 7;
		if (props.n > 5) await save(sum);
		event.preventDefault();
		setTotal(sum);
	}} />
}
`,
			'onSubmit',
		);
		expect(result?.edits).toBeUndefined();
	});

	it('does not refuse a read in code that already ran after an await of the handler', () => {
		moved(
			`'use strong';
import { useState, useRef } from 'octane';
import { save } from './log.ts';
export function A(props: { n: number }) @{
	const [total, setTotal] = useState(0);
	const bonus = useRef(0);
	<button onClick={async () => {
		let sum = 0;
		for (let i = 0; i < props.n * 1000; i++) sum += i % 7;
		await save();
		setTotal(sum + bonus.current);
	}}>{String(total)}</button>
}
`,
			'onClick',
		);
	});
});

const EARLY = (leave: string, extra = '') => `'use strong';
import { useState } from 'octane';
import { mute } from './log.ts';
export function E(props: { n: number }) @{
	const [total, setTotal] = useState(0);
	<button onClick={(event) => {
		let sum = 0;
		for (let i = 0; i < props.n * 1000; i++) sum += i % 7;
		${leave}
		${extra}
		setTotal(sum);
	}}>{String(total)}</button>
}
`;

describe('Move to module worker: a handler that leaves early', () => {
	it.each([
		['a return with a value', 'if (mute()) return 1;'],
		['a throw', "if (mute()) throw new Error('no');"],
	])('keeps the call awaited by not moving above %s', (_label, leave) => {
		const result = move(EARLY(leave), 'onClick');
		expect(result?.edits).toBeUndefined();
		expect(result?.message).toContain('can leave the handler before the call is awaited');
	});

	it('moves a labeled break that stays inside its label', () => {
		moved(EARLY('outer: { if (mute()) break outer; }'), 'onClick');
	});

	it('blames code that waits for the result, not an early exit, for a statement after it', () => {
		const result = move(EARLY('', 'setTotal(sum);\n\t\tif (mute()) return 1;'), 'onClick');
		expect(result?.edits).toBeUndefined();
		expect(result?.message).not.toContain('can leave the handler');
		expect(result?.message).toContain('does not use the worker');
	});

	it('keeps a worker failure with the try that held the code', async () => {
		const text = moved(
			`'use strong';
import { useState } from 'octane';
import { mute, report } from './log.ts';
export function T(props: { n: number }) @{
	const [total, setTotal] = useState(0);
	<button onClick={() => {
		try {
			let sum = 0;
			for (let i = 0; i < props.n * 1000; i++) sum += i % 7;
			if (mute()) return;
			setTotal(sum);
		} catch (error) {
			report(error);
		}
	}}>{String(total)}</button>
}
`,
			'onClick',
		);
		const caught: unknown[] = [];
		muted = true;
		const { page, calls } = loadPage<{ T: (props: { n: number }) => unknown }>(text, {
			'./log.ts': { mute: () => muted, report: (error: unknown) => caught.push(error) },
		});
		view = mount(page.T, { n: 1 });
		view.click('button');
		await act(async () => calls[0].reject(new Error('worker failed')));
		expect(caught.map((error) => (error as Error).message)).toEqual(['worker failed']);
	});

	it('does not await the call inside a try the code did not have', () => {
		const result = move(
			EARLY('try {\n\t\t\tif (mute()) return;\n\t\t} catch (error) {\n\t\t\tmute();\n\t\t}'),
			'onClick',
		);
		expect(result?.message).toContain('can leave the handler before the call is awaited');
	});

	it('lands nothing for a press that returns early', async () => {
		const text = moved(EARLY('if (mute()) return;'), 'onClick');
		const { page, calls } = loadPage<{ E: (props: { n: number }) => unknown }>(text, {
			'./log.ts': { mute: () => muted },
		});
		view = mount(page.E, { n: 1 });
		muted = true;
		view.click('button');
		expect(calls).toHaveLength(1);
		await act(async () => calls[0].resolve(9));
		expect(view.find('button').textContent).toBe('0');
	});

	it('still lands a result for a press that does not return', async () => {
		const text = moved(EARLY('if (mute()) return;'), 'onClick');
		const { page, calls } = loadPage<{ E: (props: { n: number }) => unknown }>(text, {
			'./log.ts': { mute: () => muted },
		});
		view = mount(page.E, { n: 1 });
		view.click('button');
		await act(async () => calls[0].resolve(9));
		expect(view.find('button').textContent).toBe('9');
	});
});

describe('Move to module worker: a moved useMemo', () => {
	it('suspends on every change of its inputs, so the nearest Suspense boundary shows its fallback again', async () => {
		const text = moved(
			`'use strong';
import { Suspense, useMemo } from 'octane';
export function Total(props: { n: number }) @{
	const total = useMemo(() => {
		let sum = 0;
		for (let i = 0; i < props.n * 1000; i++) sum += (i * i) % 7;
		return sum;
	}, [props.n]);
	<p>{String(total)}</p>
}
export function Wrap(props: { n: number }) @{
	<Suspense fallback={<i>loading</i>}><Total n={props.n} /></Suspense>
}
`,
			'useMemo(',
		);
		const { page, calls } = loadPage<{ Wrap: (props: { n: number }) => unknown }>(text);
		view = mount(page.Wrap, { n: 1 });
		expect(view.find('i').textContent).toBe('loading');
		await act(async () => calls[0].resolve(11));
		expect(view.find('p').textContent).toBe('11');
		view.update(page.Wrap, { n: 2 });
		expect(view.find('i').textContent).toBe('loading');
		await act(async () => calls.at(-1)!.resolve(22));
		expect(view.find('p').textContent).toBe('22');
	});
});
