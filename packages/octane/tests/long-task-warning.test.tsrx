// #3479 Phase 1: a development build times each delegated handler, effect body
// and cleanup, and component render, and warns once per call site whose self
// time passes the 50 ms long-task threshold.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, useEffect, useState } from 'octane';
import { flushEffects, mount } from './_helpers';

const FILE = '/packages/octane/tests/long-task-warning.test.tsrx';
// The octane-prod project compiles without dev, which stamps no locations.
const dev = process.env['OCTANE_TEST_COMPILE_MODE'] !== 'prod';
const lines = readFileSync(`.${FILE}`, 'utf8').split('\n');

// `file:line:col` of the first line holding `marker`, at the marker.
function loc(marker: string): string {
	const index = lines.findIndex((line) => line.includes(marker));
	return `${FILE}:${index + 1}:${lines[index].indexOf(marker)}`;
}

// Main-thread work, as the development clock (`Date.now()`) sees it.
let clock = 0;
function work(ms: number): void {
	clock += ms;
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

let warn: ReturnType<typeof vi.spyOn>;
const nodeEnv = process.env.NODE_ENV;

function warnings(): string[] {
	return warn.mock.calls.map((call: unknown[]) => String(call[0]));
}

beforeEach(() => {
	// Test environments are silent; this suite stands in for a dev server's page.
	process.env.NODE_ENV = 'development';
	clock = 0;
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
