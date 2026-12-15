// #3479 Phase 1: a development build times each delegated handler, effect body
// and cleanup, and component render, and warns once per call site whose self
// time passes the 50 ms long-task threshold.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, useEffect, useState, type ComponentBody, type OctaneNode } from 'octane';
import { flushEffects, mount, type MountResult } from './_helpers';
import { clock, resetClock, work } from './_fixtures/long-task-clock';
import {
	Brightness,
	FirstRows,
	Gaps,
	HandleBeside,
	HookedSimulation,
	MeasureRows,
	SearchRows,
	SelectedRows,
	Simulation,
	SnapshotBeside,
	SortRows,
	SpaceCount,
	SpreadButton,
	StoreBeside,
	TagInput,
	TrackedSnapshotBeside,
	TreeTotals,
	TwoEffects,
	WordCount,
} from './_fixtures/worker-notes.tsrx';

const FILE = '/packages/octane/tests/long-task-warning.test.tsrx';
// The octane-prod project compiles without dev, which stamps no locations.
const dev = process.env['OCTANE_TEST_COMPILE_MODE'] !== 'prod';
const lines = readFileSync(`.${FILE}`, 'utf8').split('\n');

// `file:line:col` of the first line holding `marker`, at the marker.
function loc(marker: string): string {
	const index = lines.findIndex((line) => line.includes(marker));
	return `${FILE}:${index + 1}:${lines[index].indexOf(marker)}`;
}

function SlowButton(props: { ms: number }) @{
	<button onClick={() => work(props.ms)}>go</button>
}

function SlowEffect(props: { ms: number; cleanupMs: number }) @{
	useEffect(() => {
		work(props.ms);
		return () => work(props.cleanupMs);
	});
	<p>{String(props.ms)}</p>
}

function SlowRender(props: { ms: number }) @{
	const [count] = useState(0);
	work(props.ms);
	<p>{String(count)}</p>
}

function SlowLite(props: { ms: number }) @{
	work(props.ms);
	<i>lite</i>
}

function LiteParent() @{
	<section>
		<SlowLite ms={90} />
	</section>
}

// The handler's own work is short; the render it flushes is slow.
function FlushingButton() @{
	const [count, setCount] = useState(0);
	work(count === 0 ? 0 : 60);
	<button
		onClick={() => {
			work(10);
			flushSync(() => setCount(1));
		}}
	>
		{String(count)}
	</button>
}

// Text that takes `ms` to compute.
function slowText(ms: number): string {
	work(ms);
	return String(ms);
}

function Card(props: { title: string; children?: OctaneNode }) @{
	<div title={props.title}>{props.children}</div>
}

// Element children render inside <Card>, from the template that passes them.
function CardChildren() @{
	<>
		<Card title="handler">
			<button onClick={() => work(60)}>open</button>
		</Card>
		<Card title="first">
			<b>{slowText(70)}</b>
		</Card>
		<Card title="second">
			<i>{slowText(80)}</i>
		</Card>
	</>
}

function SlowMountEffect() @{
	useEffect(() => work(70), []);
	<p>effect</p>
}

function SlowMountRender() @{
	const [count] = useState(0);
	work(count === 0 ? 70 : 0);
	<p>render</p>
}

function FlushCounter() @{
	const [count, setCount] = useState(0);
	<button onClick={() => flushSync(() => setCount(count + 1))}>{String(count)}</button>
}

let warn: ReturnType<typeof vi.spyOn>;
const nodeEnv = process.env.NODE_ENV;

function warnings(): string[] {
	return warn.mock.calls.map((call: unknown[]) => String(call[0]));
}

beforeEach(() => {
	// Test environments are silent; this suite stands in for a dev server's page.
	process.env.NODE_ENV = 'development';
	resetClock();
	vi.spyOn(Date, 'now').mockImplementation(() => clock);
	warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
	process.env.NODE_ENV = nodeEnv;
	vi.restoreAllMocks();
});

describe('development long-task warning', () => {
	it('names a slow handler and its element once per call site', () => {
		const first = mount(SlowButton, { ms: 60 });
		const second = mount(SlowButton, { ms: 70 });
		try {
			first.click('button');
			first.click('button');
			// Another element from the same template line is the same call site.
			second.click('button');
			expect(warnings()).toEqual([
				`Octane: ${
					dev
						? `The \`click\` handler on <button> at ${loc('<button onClick={() => work(props.ms)}>')} in <SlowButton>`
						: // Without the dev stamps an element names neither its line nor its component.
							'A `click` handler on <button>'
				} took 60 ms. The page cannot respond to input during a task over 50 ms. Make the work cheaper, split it up, or move it into a \`module worker\` block. This warns once per call site.`,
			]);
		} finally {
			first.unmount();
			second.unmount();
		}
	});

	it('names a slow effect body and its cleanup by their component', () => {
		const mounted = mount(SlowEffect, { ms: 70, cleanupMs: 80 });
		const component = dev ? ` (${loc('function SlowEffect(')})` : '';
		try {
			flushEffects();
			// A changed prop runs the cleanup and the body again: no second warning.
			mounted.root.render(SlowEffect, { ms: 75, cleanupMs: 80 });
			flushEffects();
		} finally {
			mounted.unmount();
		}
		flushEffects();
		expect(warnings().map((message) => message.slice(0, message.indexOf(' ms.') + 4))).toEqual([
			`Octane: A \`useEffect\` in <SlowEffect>${component} took 70 ms.`,
			`Octane: A \`useEffect\` cleanup in <SlowEffect>${component} took 80 ms.`,
		]);
	});

	it.each([
		['a component Block', SlowRender, 'SlowRender', 80],
		['a hookless component', LiteParent, 'SlowLite', 90],
	])('names the slow render of %s', (_, App, name, ms) => {
		const mounted = mount(App as typeof SlowRender, { ms });
		mounted.unmount();
		expect(warnings().map((message) => message.slice(0, message.indexOf(' ms.') + 4))).toEqual([
			`Octane: ${dev ? `The render of <${name}> at ${loc(`function ${name}(`)}` : `A render of <${name}>`} took ${ms} ms.`,
		]);
	});

	it('names element children by the component they render in, at each element passing them', () => {
		const mounted = mount(CardChildren);
		try {
			mounted.click('button');
		} finally {
			mounted.unmount();
		}
		const subjects = warnings().map((message) => message.slice(0, message.indexOf(' ms.') + 4));
		if (dev)
			expect(subjects).toEqual([
				`Octane: The render of the children of <Card> at ${loc('<Card title="first">')} took 70 ms.`,
				`Octane: The render of the children of <Card> at ${loc('<Card title="second">')} took 80 ms.`,
				`Octane: The \`click\` handler on <button> at ${loc('<button onClick={() => work(60)}>open')} in the children of <Card> took 60 ms.`,
			]);
		// Without the dev stamps, the children of one component are one call site.
		else expect(subjects[0]).toBe('Octane: A render of the children of <Card> took 70 ms.');
	});

	it('counts nested work once, against the call that did it', () => {
		const mounted = mount(FlushingButton);
		try {
			mounted.container.querySelector('button')!.click();
		} finally {
			mounted.unmount();
		}
		expect(warnings()).toHaveLength(1);
		expect(warnings()[0]).toMatch(/^Octane: \w+ render of <FlushingButton>.* took 60 ms\./);
	});

	// The warning is logged in the timed call's finally, before the runtime
	// restores its render and effect state.
	it.each([
		['effect', SlowMountEffect],
		['render', SlowMountRender],
	])('restores the runtime when console.warn throws after a slow %s', async (_, Slow) => {
		const thrown = new Error('warnings are errors here');
		warn.mockImplementationOnce(() => {
			throw thrown;
		});
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const queueMicrotask = globalThis.queueMicrotask;
		const uncaught: unknown[] = [];
		vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((callback) =>
			queueMicrotask(() => {
				try {
					callback();
				} catch (err) {
					uncaught.push(err);
				}
			}),
		);
		const slow = mount(Slow);
		try {
			flushEffects();
		} finally {
			slow.unmount();
		}
		await new Promise((resolve) => setTimeout(resolve, 0));
		// The console's error surfaces later, as an uncaught error.
		expect(uncaught).toEqual([thrown]);
		const counter = mount(FlushCounter);
		try {
			counter.click('button');
			expect(counter.container.textContent).toBe('1');
		} finally {
			counter.unmount();
		}
		expect(error).not.toHaveBeenCalled();
	});

	it('stays silent at the threshold', () => {
		const mounted = mount(SlowButton, { ms: 50 });
		try {
			mounted.click('button');
		} finally {
			mounted.unmount();
		}
		expect(warnings()).toEqual([]);
	});

	it.each(['production', 'test'])('stays silent when NODE_ENV is %s', (env) => {
		process.env.NODE_ENV = env;
		const mounted = mount(SlowButton, { ms: 60 });
		const effect = mount(SlowEffect, { ms: 70, cleanupMs: 80 });
		const render = mount(SlowRender, { ms: 80 });
		try {
			mounted.click('button');
			flushEffects();
		} finally {
			mounted.unmount();
			effect.unmount();
			render.unmount();
			flushEffects();
		}
		expect(warnings()).toEqual([]);
	});
});

// A Strong module also carries the movability analysis (#3479 Phase 2): the
// warning names the region of the slow call that a `module worker` export could
// run, with the export's parameters, and says whether moving it would help.
describe('development long-task warning in a Strong module', () => {
	const FIXTURE = './packages/octane/tests/_fixtures/worker-notes.tsrx';
	const fixture = readFileSync(FIXTURE, 'utf8').split('\n');
	// The 1-based line of the first line holding `marker` after `component`'s declaration.
	function at(component: string, marker: string): number {
		const start = fixture.findIndex((text) => text.includes(`function ${component}(`));
		return fixture.findIndex((text, index) => index > start && text.includes(marker)) + 1;
	}
	function span(component: string, first: string, last = first): string {
		const [from, to] = [at(component, first), at(component, last)];
		return from === to ? `line ${from}` : `lines ${from}–${to}`;
	}
	const GENERIC = 'Make the work cheaper, split it up, or move it into a `module worker` block.';
	// A note where a worker helps offers the move.
	const MOVE = "The `octane_move_to_worker` tool in Octane's MCP server makes this move.";
	const rows = [
		{ id: 1, parent: 0, name: 'a', n: 1 },
		{ id: 2, parent: 1, name: 'ab', n: 2 },
	];
	const click = (mounted: MountResult) => mounted.click('button');
	// Type into the first `selector` and dispatch a bubbling `type` event at it.
	const fire = (selector: string, type: string) => (mounted: MountResult) => {
		const field = mounted.container.querySelector<HTMLInputElement>(selector)!;
		field.value = 'one two\nthree';
		field.dispatchEvent(new Event(type, { bubbles: true }));
	};

	it.each([
		[
			'a lookup nested in a loop, which an index fixes',
			SelectedRows,
			{ rows, ids: [2] },
			click,
			`The code at ${span('SelectedRows', 'let hits', 'for (const row')} in the \`onClick\` handler scans \`props.ids\` once for each item of \`props.rows\`, so its work grows with the product of their sizes. Index it once in a \`Set\` or \`Map\` before the loop, which makes the work one pass.`,
		],
		[
			'text work on an event value, which a worker helps',
			WordCount,
			undefined,
			fire('textarea', 'input'),
			`The code at ${span('WordCount', 'let total', 'for (const line')} in the \`onInput\` handler reads only \`event.currentTarget.value\`, and can move to a \`module worker\` export that takes \`(value)\`. A worker helps here: text costs little to copy, so the work outweighs the copy. ${MOVE}`,
		],
		[
			'a loop over an event value',
			SpaceCount,
			undefined,
			fire('textarea', 'input'),
			`The code at ${span('SpaceCount', 'let total', 'for (const char')} in the \`onInput\` handler reads only \`event.currentTarget.value\`, and can move to a \`module worker\` export that takes \`(value)\`. A worker helps here: text costs little to copy, so the work outweighs the copy. ${MOVE}`,
		],
		[
			'a sort of object rows, which a worker does not help',
			SortRows,
			{ rows },
			click,
			`The code at ${span('SortRows', 'setSorted([')} in the \`onClick\` handler reads only \`props.rows\`, and could move to a \`module worker\` export that takes \`(rows)\`, but a worker would not help: copying object rows to a worker costs the page more than sorting them. Make the work cheaper or split it up.`,
		],
		[
			'one pass over rows with a query, whose rows can stay in the worker',
			SearchRows,
			{ rows, query: 'a' },
			click,
			`The code at ${span('SearchRows', 'const ranked')} in the \`onClick\` handler reads only \`props.rows\` and \`props.query\`, and could move, with \`WEIGHT\` and \`score\`, to a \`module worker\` export that takes \`(rows, query)\`, but a worker would not help: copying object rows to a worker costs the page more than one pass over them. Keep \`props.rows\` in the worker instead, in the module state of a block that is not \`pooled\`, so each call sends only \`props.query\`.`,
		],
		[
			'an indexed walk over rows to their length less one',
			Gaps,
			{ rows },
			click,
			`The code at ${span('Gaps', 'let widest', 'widest = Math.max(')} in the \`onClick\` handler reads only \`props.rows\`, and could move to a \`module worker\` export that takes \`(rows)\`, but a worker would not help: copying object rows to a worker costs the page more than one pass over them. Make the work cheaper or split it up.`,
		],
		[
			'an indexed walk over rows to a number, whose rows can stay in the worker',
			FirstRows,
			{ rows, limit: 2 },
			click,
			`The code at ${span('FirstRows', 'let sum', 'for (let i')} in the \`onClick\` handler reads only \`props.limit\` and \`props.rows\`, and could move to a \`module worker\` export that takes \`(limit, rows)\`, but a worker would not help: copying object rows to a worker costs the page more than one pass over them. Keep \`props.rows\` in the worker instead, in the module state of a block that is not \`pooled\`, so each call sends only \`props.limit\`.`,
		],
		[
			'bytes, which move with transfer()',
			Brightness,
			{ pixels: new Uint8ClampedArray(8) },
			click,
			`The code at ${span('Brightness', 'const copy', 'for (let i')} in the \`onClick\` handler reads only \`props.pixels\`, and can move to a \`module worker\` export that takes \`(pixels)\`. A worker helps here: pass the buffers with \`transfer()\` from \`octane/worker\` so they move instead of being copied. ${MOVE}`,
		],
		[
			'a loop nested in useMemo, which use() reads from a worker',
			TreeTotals,
			{ rows },
			() => {},
			`The \`useMemo\` callback at ${span('TreeTotals', 'useMemo(', '}, [props.rows])')} reads only \`props.rows\`, and can move to a \`module worker\` export that takes \`(rows)\`, read with \`use()\` in place of \`useMemo\`. A worker helps here: the work grows faster than its input, so it outweighs the copy. ${MOVE}`,
		],
		[
			'an effect computing from a number',
			Simulation,
			{ steps: 10 },
			() => {},
			`The code at ${span('Simulation', 'let x', 'for (let i')} in the \`useEffect\` callback reads only \`props.steps\`, and can move to a \`module worker\` export that takes \`(steps)\`. A worker helps here: its input is a number, so the work outweighs the copy. ${MOVE}`,
		],
		// A handler that reads a ref, beside one that could move, and calls the
		// warning cannot tell from a movable one, keep the generic advice: a
		// handler sharing its element with another, or with a spread, and an
		// effect beside another effect, a custom hook's, or a built-in hook's
		// that runs the callback it is passed.
		['a handler reading layout', MeasureRows, { rows }, click, GENERIC],
		['a handler beside a movable one', TagInput, undefined, fire('input', 'keydown'), GENERIC],
		[
			'a spread handler beside a movable one',
			SpreadButton,
			{ rows, extra: { onKeyDown: () => work(60) } },
			fire('button', 'keydown'),
			GENERIC,
		],
		['one of two effects', TwoEffects, { steps: 10 }, () => {}, GENERIC],
		['an effect beside a custom hook', HookedSimulation, { steps: 10 }, () => {}, GENERIC],
		['an effect beside a layout snapshot', SnapshotBeside, { steps: 10 }, () => {}, GENERIC],
		[
			'an effect beside a tracked layout snapshot',
			TrackedSnapshotBeside,
			{ steps: 10 },
			() => {},
			GENERIC,
		],
		['an effect beside an external store', StoreBeside, { steps: 10 }, () => {}, GENERIC],
		[
			'an effect beside an imperative handle',
			HandleBeside,
			{ steps: 10, handle: { current: null } },
			() => {},
			GENERIC,
		],
	] as const)('explains %s', (_, App, props, act, expected) => {
		const mounted = mount(App as ComponentBody<unknown>, props);
		try {
			act(mounted);
			flushEffects();
		} finally {
			mounted.unmount();
		}
		const advice = warnings().map((message) =>
			message.slice(message.indexOf('50 ms. ') + 7, message.lastIndexOf(' This warns')),
		);
		if (dev) expect(advice).toEqual([expected]);
		// A production compile carries no notes. Nor does it locate a handler, so
		// one warning covers every `click` handler on a <button>.
		else expect(advice.filter((text) => text !== GENERIC)).toEqual([]);
	});
});
