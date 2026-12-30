import { describe, expect, it } from 'vitest';
import { compile } from '../../src/compiler/compile.js';
import { slotHooks } from '../../src/compiler/slot-hooks.js';
import { compileToVolarMappings } from '../../src/compiler/volar.js';

const RENDER_IMPURE_CALL = 'OCTANE_STRONG_RENDER_IMPURE_CALL';
const RENDER_LOCALE_FORMAT = 'OCTANE_STRONG_RENDER_LOCALE_FORMAT';
const RENDER_STATE_UPDATE = 'OCTANE_STRONG_RENDER_STATE_UPDATE';
const RENDER_REF_READ = 'OCTANE_STRONG_RENDER_REF_READ';
const RENDER_SIDE_EFFECT = 'OCTANE_STRONG_RENDER_SIDE_EFFECT';
const RENDER_AMBIENT_READ = 'OCTANE_STRONG_RENDER_AMBIENT_READ';
const IMPURE_UPDATER = 'OCTANE_STRONG_IMPURE_UPDATER';

const IMPORTS = "import { useEffect, useLayoutEffect, useRef, useState } from 'octane';\n";
const MODES = [
	{ mode: 'client', dev: true },
	{ mode: 'client', dev: false },
	{ mode: 'server', dev: true },
	{ mode: 'server', dev: false },
] as const;

function errors(source: string, filename: string) {
	return compileToVolarMappings(source, filename).diagnostics.filter(
		(diagnostic: { severity: string }) => diagnostic.severity === 'error',
	);
}

/** Compatibility mode accepts the module; Strong rejects it everywhere with `code`. */
function expectStrongError(source: string, filename: string, code: string) {
	expect(() => compile(source, filename)).not.toThrow();
	const strong = `"use strong";\n${source}`;
	expect(() => compile(strong, filename)).toThrow(code);
	for (const options of MODES) {
		expect(() => compile(source, filename, { ...options, strong: true } as any)).toThrow(code);
	}
	expect(errors(strong, filename)).toContainEqual(
		expect.objectContaining({ code, severity: 'error' }),
	);
}

function expectStrongValid(source: string, filename: string) {
	const strong = `"use strong";\n${source}`;
	expect(() => compile(strong, filename)).not.toThrow();
	expect(errors(strong, filename)).toEqual([]);
}

function messageOf(source: string, filename: string, code: string): string {
	const diagnostic = errors(`"use strong";\n${source}`, filename).find(
		(entry: { code: string }) => entry.code === code,
	);
	expect(diagnostic).toBeDefined();
	return diagnostic!.message;
}

describe('Strong render calls through aliases', () => {
	it('rejects a local clock alias at the call that computes a key', () => {
		const source = `export function App() {
  const read = Date.now;
  return <p key={read()} />;
}`;
		expectStrongError(source, '/src/App.tsrx', RENDER_IMPURE_CALL);
		expect(messageOf(source, '/src/App.tsrx', RENDER_IMPURE_CALL)).toContain('stable ID');
	});

	it.each(['Math.random', "performance['now']", 'crypto.randomUUID'])(
		'follows a module alias of %s through a local copy',
		(method) => {
			expectStrongError(
				`export function App() {
  const read = sample;
  return <p>{read()}</p>;
}
const sample = ${method};`,
				'/src/App.tsrx',
				RENDER_IMPURE_CALL,
			);
		},
	);

	it('resolves hoisted module bindings before classifying aliases', () => {
		expectStrongValid(
			`if (true) { var Date = { now: () => 1 }; }
const read = Date.now;
export function App() { return <p>{read()}</p>; }`,
			'/src/App.tsrx',
		);
	});

	it('allows lazy and deferred calls, shadowing and reassignment', () => {
		expectStrongValid(
			`${IMPORTS}const read = Date.now;
export function App({ Math }) {
  const [time, setTime] = useState(() => read());
  const sample = Math.random;
  let clock = Date.now;
  clock = () => 1;
  return <button onClick={() => setTime(read())}>{time}{sample()}{clock()}</button>;
}
export function Other({ read }) { return <p>{read()}</p>; }`,
			'/src/App.tsrx',
		);
	});
});

describe('Strong render-phase array callbacks', () => {
	it.each([
		['map', 'items.map((item) => item.value * Math.random())'],
		['filter', 'items.filter(() => Math.random() > 0.5)'],
		['forEach', 'items.forEach((item) => seen.push(Math.random()))'],
		['reduce', 'items.reduce((sum) => sum + Math.random(), 0)'],
		['reduceRight', 'items.reduceRight((sum) => sum + Date.now(), 0)'],
		['flatMap', 'items.flatMap(() => [Math.random()])'],
		['some', 'items.some(() => Math.random() > 0.5)'],
		['every', 'items.every(() => performance.now() > 0)'],
		['find', 'items.find(() => Math.random() > 0.5)'],
		['findIndex', 'items.findIndex(() => Math.random() > 0.5)'],
		['findLast', 'items.findLast(() => Math.random() > 0.5)'],
		['sort', '[...items].sort(() => Math.random() - 0.5)'],
		['toSorted', 'items.toSorted(() => Math.random() - 0.5)'],
		['Array.from', 'Array.from(items, () => Math.random())'],
		['replace', 'String(items).replace(/a/g, () => String(Math.random()))'],
		['replaceAll', 'String(items).replaceAll(/a/g, () => String(Date.now()))'],
		[
			'replace with a RegExp object',
			"String(items).replace(new RegExp('a'), () => String(Math.random()))",
		],
		[
			'replace with a spread pattern',
			'String(items).replace(...[/a/g], () => String(Math.random()))',
		],
		['optional calls', 'items?.map?.(() => Math.random())'],
		['computed method names', "items['map'](() => Math.random())"],
	])('rejects nondeterminism in a %s callback', (_label, call) => {
		const source = `export function App({ items }) {
  const seen = [];
  const value = ${call};
  return <p>{String(value)}{seen.length}</p>;
}`;
		expectStrongError(source, '/src/App.tsrx', RENDER_IMPURE_CALL);
	});

	it('rejects random row-root keys and row children in @for', () => {
		const key = `export function A({ items }) @{ <ul>@for (const i of items) { <li key={Math.random()}>{i.name as string}</li> }</ul> }`;
		const child = `export function A({ items }) @{ <ul>@for (const i of items; key i.id) { <li>{String(Math.random())}</li> }</ul> }`;
		expectStrongError(key, '/src/App.tsrx', RENDER_IMPURE_CALL);
		expectStrongError(child, '/src/App.tsrx', RENDER_IMPURE_CALL);
		expect(messageOf(key, '/src/App.tsrx', RENDER_IMPURE_CALL)).toContain(
			'stable ID from the item',
		);
		expect(messageOf(child, '/src/App.tsrx', RENDER_IMPURE_CALL)).toContain(
			'Read time or randomness outside render',
		);
	});

	it('follows callbacks passed by reference and applies the other render rules', () => {
		expectStrongError(
			`export function App({ items }) {
  const label = (item) => item.name + Date.now();
  return <p>{items.map(label).join(', ')}</p>;
}`,
			'/src/App.tsrx',
			RENDER_IMPURE_CALL,
		);
		expectStrongError(
			`${IMPORTS}export function App({ items }) {
  const [selected, setSelected] = useState(null);
  items.forEach(setSelected);
  return <p>{selected}</p>;
}`,
			'/src/App.tsrx',
			RENDER_STATE_UPDATE,
		);
		expectStrongError(
			`${IMPORTS}export function App({ items }) {
  const widths = useRef({});
  return <p>{items.map((item) => widths.current[item.id]).join(', ')}</p>;
}`,
			'/src/App.tsrx',
			RENDER_REF_READ,
		);
	});

	it('checks a replacement function with a RegExp pattern as render, through a const alias too', () => {
		expectStrongError(
			`${IMPORTS}export function App({ text }) {
  const [hits, setHits] = useState(0);
  const marked = text.replace(/a/g, (match) => { setHits(hits + 1); return match; });
  return <p>{marked}{hits}</p>;
}`,
			'/src/App.tsrx',
			RENDER_STATE_UPDATE,
		);
		expectStrongError(
			`const TOKEN = /\\{(\\w+)\\}/g;
export function App({ template }) {
  const local = new RegExp('x', 'g');
  const filled = template.replace(TOKEN, () => String(Math.random())).replace(local, 'y');
  return <p>{filled}</p>;
}`,
			'/src/App.tsrx',
			RENDER_IMPURE_CALL,
		);
		expectStrongError(
			`export function App({ text }) {
  const local = new RegExp('x', 'g');
  return <p>{text.replaceAll(local, () => String(Date.now()))}</p>;
}`,
			'/src/App.tsrx',
			RENDER_IMPURE_CALL,
		);
	});

	it('leaves other replace calls, and replacement functions outside render, to their existing rules', () => {
		expectStrongValid(
			`${IMPORTS}const registry = { replace: (_key, callback) => callback };
const pattern = { [Symbol.replace]: (text) => text };
export function App({ text }) {
  const [hits, setHits] = useState(0);
  const plain = text.replace(/a/g, 'b').replaceAll('c', 'd');
  const later = registry.replace('clock', () => Date.now());
  const custom = text.replace(pattern, () => String(Math.random()));
  const spread = text.replace(...[/a/, 'b'], () => String(Math.random()));
  return <button onClick={() => { later(); text.replace(/a/g, () => { setHits(hits + 1); return ''; }); }}>{plain}{custom}{spread}{hits}</button>;
}`,
			'/src/App.tsrx',
		);
	});

	it('checks data mapping in .tsrx, @for rows, and plain custom-hook modules', () => {
		expectStrongError(
			`export function App({ items }) @{
  const labels = items.map((item) => item.name + Math.random());
  <p>{labels.join(', ') as string}</p>
}`,
			'/src/App.tsrx',
			RENDER_IMPURE_CALL,
		);
		expectStrongError(
			`export function App({ groups }) @{
  <ul>
    @for (const group of groups; key group.id) {
      <li>{group.items.filter(() => Math.random() > 0.5).length as number}</li>
    }
  </ul>
}`,
			'/src/App.tsrx',
			RENDER_IMPURE_CALL,
		);
		expect(() =>
			slotHooks(
				'"use strong"; export function useShuffled(items) { return items.toSorted(() => Math.random() - 0.5); }',
				'/src/useShuffled.ts',
			),
		).toThrow(RENDER_IMPURE_CALL);
	});

	it('still checks a generator passed to an array method, whose body runs later', () => {
		const source = `import * as Octane from 'octane';
export function App({ items }) {
  const steps = items.map(function* () { Octane.unstable_batchedUpdates(() => {}); });
  return <p>{steps.length}</p>;
}`;
		expectStrongError(source, '/src/App.tsrx', 'OCTANE_STRONG_COMPAT_IMPORT');
		expectStrongValid(
			source.replace('Octane.unstable_batchedUpdates(() => {});', 'yield Math.random();'),
			'/src/App.tsrx',
		);
	});

	it('keeps deferred, lazy, deterministic, and shadowed callbacks legal', () => {
		expectStrongValid(
			`${IMPORTS}const Math = { random: () => 0.5 };
export function App({ items, request }) {
  const [seeds, _setSeeds] = useState(() => items.map(() => globalThis.Math.random()));
  const [picked, setPicked] = useState(null);
  useEffect(() => { items.forEach(() => console.log(Date.now())); });
  const doubled = items.map((item) => item.value * 2);
  const stable = items.map((item) => item.value * Math.random());
  request.then(() => Date.now());
  return <button onClick={() => items.forEach((item) => setPicked(item.id + Date.now()))}>{String(seeds.length + doubled.length + stable.length)}{picked}</button>;
}`,
			'/src/App.tsrx',
		);
	});
});

describe('Strong random IDs during render', () => {
	it.each([
		['randomUUID', 'crypto.randomUUID()'],
		['getRandomValues', 'crypto.getRandomValues(new Uint8Array(4))[0]'],
		['optional chains', 'crypto?.randomUUID?.()'],
		['computed members', "crypto['randomUUID']()"],
		['const aliases', '(() => { const c = crypto; return c.randomUUID(); })()'],
	])('rejects %s and suggests useId', (_label, call) => {
		const source = `export function App() { const id = ${call}; return <p id={String(id)} />; }`;
		expectStrongError(source, '/src/App.tsrx', RENDER_IMPURE_CALL);
		expect(messageOf(source, '/src/App.tsrx', RENDER_IMPURE_CALL)).toContain('useId()');
	});

	it('rejects random @for row-root and header keys with the key replacement', () => {
		const list = `export function App({ items }) @{ <ul>@for (const item of items) { <li key={crypto.randomUUID()}>{item.name as string}</li> }</ul> }`;
		const row = `export function App({ items }) @{
  <ul>
    @for (const item of items; key crypto.randomUUID()) {
      <li>{item.name as string}</li>
    }
  </ul>
}`;
		expectStrongError(list, '/src/App.tsrx', RENDER_IMPURE_CALL);
		expect(messageOf(list, '/src/App.tsrx', RENDER_IMPURE_CALL)).toContain(
			'stable ID from the item',
		);
		expectStrongError(row, '/src/App.tsrx', RENDER_IMPURE_CALL);
		expect(messageOf(row, '/src/App.tsrx', RENDER_IMPURE_CALL)).toContain(
			'stable ID from the item',
		);
	});

	it('keeps event, lazy-initializer, shadowed, and non-random crypto use legal', () => {
		expectStrongValid(
			`${IMPORTS}export function App({ crypto: provided }) {
  const [draftId, _setDraftId] = useState(() => crypto.randomUUID());
  const [id, setId] = useState('');
  const subtle = crypto.subtle;
  return <button onClick={() => setId(crypto.randomUUID())}>{draftId}{id}{String(Boolean(subtle))}{provided.randomUUID()}</button>;
}
export function Shadowed({ crypto }) { return <p>{crypto.randomUUID()}</p>; }`,
			'/src/App.tsrx',
		);
	});
});

describe('Strong locale and time-zone formatting during render', () => {
	it.each([
		['toLocaleString', 'new Date(t).toLocaleString()'],
		['toLocaleDateString', 'new Date(t).toLocaleDateString()'],
		['toLocaleTimeString', 'new Date(t).toLocaleTimeString()'],
		['a locale without a time zone', "new Date(t).toLocaleDateString('en-US')"],
		[
			'visible options without a time zone',
			"new Date(t).toLocaleDateString('en-US', { month: 'short' })",
		],
		['an empty locale list', "new Date(t).toLocaleString([], { timeZone: 'UTC' })"],
		['an undefined locale', "new Date(t).toLocaleString(undefined, { timeZone: 'UTC' })"],
		['an undefined time zone', "new Date(t).toLocaleString('en-US', { timeZone: undefined })"],
		['toString', 'new Date(t).toString()'],
		['toTimeString', 'new Date(t).toTimeString()'],
		['Date aliases', '(() => { const date = new Date(t); return date.toLocaleDateString(); })()'],
		['Intl.DateTimeFormat calls', 'Intl.DateTimeFormat().format(t)'],
		['new Intl.DateTimeFormat without a time zone', "new Intl.DateTimeFormat('en-US').format(t)"],
		['new Intl.NumberFormat', 'new Intl.NumberFormat().format(t)'],
		['Intl.RelativeTimeFormat', "new Intl.RelativeTimeFormat().format(t, 'day')"],
		['the probe with new Date()', 'new Intl.DateTimeFormat().format(new Date())'],
	])('rejects %s', (_label, expression) => {
		const source = `export function App({ t }) { return <p>{${expression}}</p>; }`;
		expectStrongError(source, '/src/App.tsrx', RENDER_LOCALE_FORMAT);
	});

	it('names explicit locale and time-zone replacements', () => {
		const date = `export function App({ t }) { return <p>{new Date(t).toLocaleString()}</p>; }`;
		const intl = `export function App({ n }) { return <p>{new Intl.NumberFormat().format(n)}</p>; }`;
		expect(messageOf(date, '/src/App.tsrx', RENDER_LOCALE_FORMAT)).toContain(
			"toLocaleString('en-US', { timeZone: 'UTC' })",
		);
		expect(messageOf(intl, '/src/App.tsrx', RENDER_LOCALE_FORMAT)).toContain(
			"new Intl.NumberFormat('en-US')",
		);
	});

	it('rejects rendering with module-level formatters that lack a locale or time zone', () => {
		expectStrongError(
			`const format = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium' });
export function App({ t }) { return <p>{format.format(t)}</p>; }`,
			'/src/App.tsrx',
			RENDER_LOCALE_FORMAT,
		);
		expectStrongError(
			`export function App({ n }) { return <p>{numbers.format(n)}</p>; }
const numbers = new Intl.NumberFormat();`,
			'/src/App.tsrx',
			RENDER_LOCALE_FORMAT,
		);
		expectStrongError(
			`const format = new Intl.DateTimeFormat();
export function App({ t }) { const local = format; const again = local; return <p>{again.format(t)}</p>; }`,
			'/src/App.tsrx',
			RENDER_LOCALE_FORMAT,
		);
	});

	it('leaves locale formatting in updaters and reducers to the updater checks', () => {
		// Updaters and reducers run on the client after an event, and a replay on
		// the same client formats the same way, so locale formatting there is
		// stable. Randomness is not, and still reports as an impure updater.
		expectStrongValid(
			`${IMPORTS}import { useReducer } from 'octane';
const format = new Intl.DateTimeFormat();
function stamp(log, t) { return [...log, new Date(t).toLocaleString(), format.format(t)]; }
export function App({ t }) {
  const [log, setLog] = useState([]);
  const [last, record] = useReducer((current, next) => new Date(next).toLocaleTimeString(), '');
  return <button onClick={() => { setLog((current) => stamp(current, t)); record(t); }}>{log.length}{last}</button>;
}`,
			'/src/App.tsrx',
		);
		expectStrongError(
			`${IMPORTS}export function App() {
  const [ids, setIds] = useState([]);
  return <button onClick={() => setIds((current) => [...current, crypto.randomUUID()])}>{ids.length}</button>;
}`,
			'/src/App.tsrx',
			'OCTANE_STRONG_IMPURE_UPDATER',
		);
	});

	it('checks .tsrx @for rows and plain custom-hook modules', () => {
		expectStrongError(
			`export function Posts({ posts }) @{
  <ul>
    @for (const post of posts; key post.id) {
      <li>{new Date(post.at).toLocaleDateString() as string}</li>
    }
  </ul>
}`,
			'/src/Posts.tsrx',
			RENDER_LOCALE_FORMAT,
		);
		expect(() =>
			slotHooks(
				'"use strong"; export function useLabel(t) { return new Date(t).toLocaleString(); }',
				'/src/useLabel.ts',
			),
		).toThrow(RENDER_LOCALE_FORMAT);
	});

	it('keeps explicit, opaque, deferred, deterministic, and shadowed formatting legal', () => {
		expectStrongValid(
			`${IMPORTS}const utc = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', dateStyle: 'medium' });
const count = new Intl.NumberFormat('en-US');
export function App({ t, n, date, locale, timeZone, options, args, rest }) {
  const [label, _setLabel] = useState(() => new Date(t).toLocaleString());
  const [clicked, setClicked] = useState('');
  useEffect(() => { console.log(new Date(t).toLocaleString()); });
  return (
    <button onClick={() => setClicked(new Date(t).toString())}>
      {new Date(t).toLocaleString('en-US', { timeZone: 'UTC' })}
      {new Date(t).toLocaleDateString(locale, { timeZone })}
      {new Date(t).toLocaleDateString('en-US', options)}
      {new Date(t).toLocaleString(...args)}{new Date(t).toLocaleString('en-US', ...rest)}
      {new Intl.DateTimeFormat(...args).format(t)}{Intl.NumberFormat(...args).format(n)}
      {new Date(t).toISOString()}{new Date(t).toUTCString()}{new Date(t).getTime()}
      {new Date(2024, 0, 1).toDateString()}
      {new Intl.DateTimeFormat(locale, { timeZone, month: 'long' }).format(t)}
      {utc.format(t)}{count.format(n)}{date.toLocaleString()}{n.toLocaleString()}
      {label}{clicked}
    </button>
  );
}
export function Shadowed({ Date, Intl, t }) {
  return <p>{new Date(t).toLocaleString()}{new Intl.NumberFormat().format(t)}</p>;
}`,
			'/src/App.tsrx',
		);
	});

	it('keeps valid Strong output unchanged', () => {
		const source = `export function Stamp({ t }) {
  return <time>{new Date(t).toLocaleString('en-US', { timeZone: 'UTC' })}</time>;
}`;
		for (const mode of ['client', 'server'] as const) {
			const standard = compile(source, '/src/Stamp.tsrx', { mode });
			const strong = compile(source, '/src/Stamp.tsrx', { mode, strong: true } as any);
			expect(strong.code).toBe(standard.code);
		}
	});
});

describe('Strong scheduling during render', () => {
	const codes = (source: string, filename = '/src/App.tsrx') =>
		errors(`"use strong";\n${source}`, filename).map((entry: { code: string }) => entry.code);

	it.each([
		['setTimeout', 'setTimeout(() => notify(), 100);'],
		['setInterval', 'setInterval(notify, 1000);'],
		['queueMicrotask', 'queueMicrotask(notify);'],
		['requestAnimationFrame', 'requestAnimationFrame(() => notify());'],
		['requestIdleCallback', 'requestIdleCallback(notify);'],
		['a kept timer id', 'const timer = setTimeout(notify, 0);'],
		['an optional call', 'setTimeout?.(notify, 0);'],
		['a conditional call', 'if (enabled) setTimeout(notify, 0);'],
		['a logical call', 'enabled && queueMicrotask(notify);'],
		['a module alias', 'later(notify, 0);'],
		['a local alias', 'const schedule = requestAnimationFrame; schedule(notify);'],
		['a synchronous helper', 'scheduleNotify(notify);'],
		['a local closure', 'const run = () => setTimeout(notify, 0); run();'],
		['a known array callback', 'items.forEach((item) => queueMicrotask(item));'],
	])('rejects %s', (_label, setup) => {
		const source = `const later = setTimeout;
function scheduleNotify(callback) { setTimeout(callback, 0); }
export function Tick({ notify, enabled, items }) {
  ${setup}
  return <div>Ready</div>;
}`;
		expectStrongError(source, '/src/App.tsrx', RENDER_SIDE_EFFECT);
	});

	it('names the scheduler at its authored location', () => {
		const source = `export function Tick({ notify }) {
  requestAnimationFrame(notify);
  return <div />;
}`;
		const [diagnostic] = errors(`"use strong";\n${source}`, '/src/App.tsrx');
		expect(diagnostic).toMatchObject({
			code: RENDER_SIDE_EFFECT,
			start: { line: 3, column: 2 },
			end: { line: 3, column: 23 },
		});
		expect(diagnostic.message).toContain('`requestAnimationFrame()` during render');
		expect(diagnostic.message).toContain('effect that cancels it in cleanup');
	});

	it('rejects eager factories for effects and event props', () => {
		const factories = `function makeSetup(notify) { setTimeout(notify, 0); return () => {}; }
function makeHandler(notify) { queueMicrotask(notify); return () => notify(); }`;
		expectStrongError(
			`${IMPORTS}${factories}
export function Effect({ notify }) {
  useEffect(makeSetup(notify), [notify]);
  return <div />;
}`,
			'/src/App.tsrx',
			RENDER_SIDE_EFFECT,
		);
		expectStrongError(
			`${factories}
export function Button({ notify }) {
  return <button onClick={makeHandler(notify)}>Notify</button>;
}`,
			'/src/App.tsrx',
			RENDER_SIDE_EFFECT,
		);
	});

	it('rejects scheduling in lazy initializers, which may still capture a clock', () => {
		expectStrongValid(
			`${IMPORTS}export function App() {
  const [startedAt, _setStartedAt] = useState(() => Date.now());
  return <time>{startedAt}</time>;
}`,
			'/src/App.tsrx',
		);
		for (const initializer of [
			'useState(() => { setTimeout(() => {}, 0); return 0; })',
			'useState(initial)',
			'useReducer((value) => value, 0, (value) => { queueMicrotask(() => {}); return value; })',
		]) {
			expectStrongError(
				`${IMPORTS}import { useReducer } from 'octane';
function initial() { requestIdleCallback(() => {}); return 0; }
export function App() {
  const [value] = ${initializer};
  return <div>{value}</div>;
}`,
				'/src/App.tsrx',
				RENDER_SIDE_EFFECT,
			);
		}
		// A lazy initializer may read browser globals, so only the scheduling reports.
		expect(
			codes(`${IMPORTS}export function App() {
  const [value, _setValue] = useState(() => { window.setTimeout(() => {}, 0); return globalThis['queueMicrotask'](() => {}); });
  return <div>{value}</div>;
}`),
		).toEqual([RENDER_SIDE_EFFECT, RENDER_SIDE_EFFECT]);
	});

	it('reports a global-object scheduler alongside the browser read during render', () => {
		expect(
			codes(`export function App({ notify }) {
  window.setTimeout(notify, 0);
  return <div />;
}`),
		).toEqual([RENDER_AMBIENT_READ, RENDER_SIDE_EFFECT]);
	});

	it('leaves scheduling in updaters and reducers to the updater check', () => {
		expect(
			codes(`${IMPORTS}export function App() {
  const [count, setCount] = useState(0);
  return <button onClick={() => setCount((current) => { setTimeout(() => {}, 0); return current + 1; })}>{count}</button>;
}`),
		).toEqual([IMPURE_UPDATER]);
	});

	it('checks .tsrx components and plain custom-hook modules', () => {
		expectStrongError(
			`export function Tick({ notify }) @{
  setTimeout(() => notify(), 100);
  <div>Ready</div>
}`,
			'/src/Tick.tsrx',
			RENDER_SIDE_EFFECT,
		);
		expect(() =>
			slotHooks(
				'"use strong"; export function useTick(notify) { setTimeout(notify, 0); }',
				'/src/useTick.ts',
			),
		).toThrow(RENDER_SIDE_EFFECT);
		expect(() =>
			slotHooks(
				'"use strong"; export function useTick(notify) { return () => setTimeout(notify, 0); }',
				'/src/useTick.ts',
			),
		).not.toThrow();
	});

	it('keeps events, effects, deferred bodies, unused helpers, and other names legal', () => {
		expectStrongValid(
			`${IMPORTS}import { useImperativeHandle } from 'octane';
setTimeout(() => {}, 0);
function scheduleLater() { setTimeout(() => {}, 0); }
function unused(notify) { queueMicrotask(notify); }
export function App({ notify, timers, ref, enabled }) {
  const box = useRef(null);
  const later = () => setTimeout(notify, 0);
  useEffect(() => {
    const timer = setTimeout(() => { setTimeout(notify, 0); }, 100);
    return () => clearTimeout(timer);
  });
  useLayoutEffect(() => {
    const frame = requestAnimationFrame(() => box.current.classList.add('in'));
    return () => cancelAnimationFrame(frame);
  });
  useImperativeHandle(ref, () => ({ ping: () => queueMicrotask(notify) }));
  timers.setTimeout(notify, 0);
  if (false) setTimeout(notify, 0);
  let swap = setTimeout;
  swap = (callback) => callback();
  swap(() => {});
  return (
    <div ref={box}>
      <button onClick={() => setTimeout(notify, 0)}>Later</button>
      <button onClick={later}>Closure</button>
      <button onClick={scheduleLater}>Helper</button>
    </div>
  );
}
export function Shadowed({ setTimeout, requestAnimationFrame, notify }) {
  setTimeout(notify, 0);
  requestAnimationFrame(notify);
  return <div />;
}`,
			'/src/App.tsrx',
		);
	});

	it('keeps valid Strong output unchanged', () => {
		const source = `import { useEffect } from 'octane';
export function Tick({ notify }) {
  useEffect(() => {
    const timer = setTimeout(() => notify(), 100);
    return () => clearTimeout(timer);
  }, [notify]);
  return <button onClick={() => queueMicrotask(notify)}>Ready</button>;
}`;
		for (const mode of ['client', 'server'] as const) {
			const standard = compile(source, '/src/Tick.tsrx', { mode });
			const strong = compile(source, '/src/Tick.tsrx', { mode, strong: true } as any);
			expect(strong.code).toBe(standard.code);
		}
	});
});

const RENDER_PROP_MUTATION = 'OCTANE_STRONG_RENDER_PROP_MUTATION';
const RENDER_MODULE_STATE_WRITE = 'OCTANE_STRONG_RENDER_MODULE_STATE_WRITE';

describe('Strong prop mutation during render', () => {
	it.each([
		['direct property assignment', 'props.item.name = "changed";'],
		['top-level prop assignment', 'props.name = "changed";'],
		['const alias mutation', 'const item = props.item; item.name = "changed";'],
		[
			'chained alias mutation',
			'const item = props.item; const alias = item; alias.name = "changed";',
		],
		['destructured prop mutation', 'const { item } = props; item.name = "changed";'],
		['compound assignment', 'const item = props.item; item.count += 1;'],
		['update expression', 'const item = props.item; item.count++;'],
		['property deletion', 'const item = props.item; delete item.name;'],
		['destructuring target write', '[props.item.name] = ["changed"];'],
		['Object.assign mutation', 'Object.assign(props.item, { name: "changed" });'],
		['Reflect.set mutation', 'Reflect.set(props.item, "name", "changed");'],
		['array mutator on prop', 'props.items.push("next");'],
		['array sort on prop alias', 'const list = props.items; list.sort();'],
		['fallback alias mutation', 'const item = props.item ?? { name: "" }; item.name = "changed";'],
		[
			'synchronous helper mutation',
			'function rename(target) { target.name = "changed"; } rename(props.item);',
		],
	])('rejects %s during render', (_label, mutation) => {
		const source = `export function Card(props) @{
  ${mutation}
  <p>{props.item.name as string}</p>
}`;
		expectStrongError(source, '/src/Card.tsrx', RENDER_PROP_MUTATION);
		expect(messageOf(source, '/src/Card.tsrx', RENDER_PROP_MUTATION)).toContain('local copy');
	});

	it('rejects mutating a destructured parameter prop during render', () => {
		const source = `export function Card({ item }) @{
  item.name = "changed";
  <p>{item.name as string}</p>
}`;
		expectStrongError(source, '/src/Card.tsrx', RENDER_PROP_MUTATION);
	});

	it('allows mutating fresh local copies, rest copies, and event/effect prop updates', () => {
		expectStrongValid(
			`${IMPORTS}export function Card(props) @{
  const copy = { ...props.item };
  copy.name = "changed";
  const cloned = Object.assign({}, props.item);
  cloned.name = "changed";
  const { ...rest } = props.item;
  rest.name = "changed";
  const sorted = [...props.items].sort();
  const sliced = props.items.slice();
  sliced.push("next");
  useEffect(() => {
    props.onReady?.();
  });
  <button onClick={() => { props.item.name = "changed"; }}>
    {copy.name as string}{sorted.length as string}{sliced.length as string}
  </button>
}`,
			'/src/Card.tsrx',
		);
	});
});

describe('Strong module-level variable writes during render', () => {
	it.each([
		['write-only let assignment', 'let lastId = "";', 'lastId = props.id;'],
		['write-only var assignment', 'var lastId = "";', 'lastId = props.id;'],
		['destructuring assignment to module let', 'let lastId = "";', '[lastId] = [props.id];'],
		['for-of assignment to module let', 'let lastId = "";', 'for (lastId of props.ids) {}'],
		[
			'property assignment on module object',
			'const cache = { last: "" };',
			'cache.last = props.id;',
		],
		['property deletion on module object', 'const cache = { last: "" };', 'delete cache.last;'],
		['property update on module object', 'const stats = { count: 0 };', 'stats.count++;'],
		[
			'Object.assign on module object',
			'const cache = {};',
			'Object.assign(cache, { last: props.id });',
		],
		['push on module array', 'const seen = [];', 'seen.push(props.id);'],
		['set on module Map', 'const cache = new Map();', 'cache.set(props.id, true);'],
		['add on module Set', 'const seen = new Set();', 'seen.add(props.id);'],
		[
			'write through synchronous module helper',
			'let lastId = ""; function record(id) { lastId = id; }',
			'record(props.id);',
		],
	])('rejects %s during render even without reading it back', (_label, moduleDecl, renderStmt) => {
		const source = `${moduleDecl}
export function App(props) @{
  ${renderStmt}
  <p>{props.id as string}</p>
}`;
		expectStrongError(source, '/src/App.tsrx', RENDER_MODULE_STATE_WRITE);
		expect(messageOf(source, '/src/App.tsrx', RENDER_MODULE_STATE_WRITE)).toContain(
			'module-level variable during render',
		);
	});

	it('allows module initialization, local writes, shadowed writes, and event/effect module updates', () => {
		expectStrongValid(
			`${IMPORTS}let lastId = "";
lastId = "init";
const log = [];
function record(id) {
  lastId = id;
  log.push(id);
}
export function App(props) @{
  let local = 0;
  local = 1;
  let lastId = "";
  lastId = props.id;
  const items = [];
  items.push(props.id);
  useEffect(() => {
    record(props.id);
  });
  <button onClick={() => record(props.id)}>{lastId as string}{local as string}{items.length as string}</button>
}`,
			'/src/App.tsrx',
		);
	});
});

describe('Strong Promise executors', () => {
	it('checks inline and named executors during render', () => {
		expectStrongError(
			`export function App() {
  new Promise(resolve => setTimeout(resolve, 100));
  return <p />;
}`,
			'/src/App.tsrx',
			RENDER_SIDE_EFFECT,
		);
		expectStrongError(
			`${IMPORTS}export function App() {
  const [count, setCount] = useState(0);
  const run = resolve => { setCount(1); resolve(); };
  new Promise(run);
  return <p>{count}</p>;
}`,
			'/src/App.tsrx',
			RENDER_STATE_UPDATE,
		);
	});

	it('supplies both resolver functions and allows synchronous local assignments', () => {
		expectStrongValid(
			`export function App() {
  let value = 0;
  const run = (resolve, reject = Date.now()) => { value++; resolve(); };
  function start() { return new Promise(run); }
  start();
  new Promise((resolve = Date.now()) => { value++; resolve(); });
  return <p>{value}</p>;
}`,
			'/src/App.tsrx',
		);
	});

	it('recognizes only the result of a compound expression as the synchronous executor', () => {
		const source = `export function App({ flag, fallback, register }) {
  let count = 0;
  function run(resolve) { count++; resolve(); }
  new Promise(flag ? run : fallback ?? (0, resolve => { count++; resolve(); }));
  return <p>{count}</p>;
}`;
		expectStrongValid(source, '/src/App.tsrx');
		expectStrongError(
			source.replace('(0,', '(register(run),'),
			'/src/App.tsrx',
			'OCTANE_STRONG_LOCAL_REASSIGNMENT',
		);
		expectStrongError(
			source.replace('resolve => { count++;', 'resolve => { Date.now();'),
			'/src/App.tsrx',
			RENDER_IMPURE_CALL,
		);
	});

	it('does not move deferred work, events or shadowed constructors into render', () => {
		expectStrongValid(
			`export function App({ request }) {
  new Promise(resolve => resolve(1)).then(() => Date.now());
  new Promise(async resolve => { await request; resolve(Date.now()); });
  return <button onClick={() => new Promise(resolve => resolve(Date.now()))} />;
}
export function Other({ Promise }) {
  new Promise(() => Date.now());
  return <p />;
}`,
			'/src/App.tsrx',
		);
	});
});
