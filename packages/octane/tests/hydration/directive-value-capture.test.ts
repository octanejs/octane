import { describe, expect, it, vi } from 'vitest';
import { act, createRoot, flushSync, hydrateRoot } from '../../src/index.js';
import * as ServerRT from 'octane/server';
import { loadCompiledFixtureSource } from '../_server-fixture.js';

// A directive used as a value reads its inputs where it is written, like the
// plain JSX in the first case, so a later assignment in setup cannot change it.
const N = '<b>{String(n)}</b>';
const CASES: [name: string, setup: string, text: string][] = [
	['plain JSX', `const v = ${N}; n = 1;`, '0'],
	['@if', `const v = @if (props.on) { ${N} }; n = 1;`, '0'],
	['@else', `const v = @if (!props.on) { <i>then</i> } @else { ${N} }; n = 1;`, '0'],
	[
		'an @if condition',
		`let on = true; const v = @if (on) { <b>then</b> } @else { <i>else</i> }; on = false;`,
		'then',
	],
	[
		'an @if condition read from an object',
		`const o = { on: true }; const v = @if (o.on) { <b>then</b> } @else { <i>else</i> }; o.on = false;`,
		'then',
	],
	[
		'an @if condition setup reads the effect of',
		`const next = () => ++n; const v = @if (next()) { <b>then</b> }; const after = [<i key="n">{String(n)}</i>, v];`,
		'1then',
	],
	[
		'@switch and its cases',
		`let k = 'a', a = 'a'; const v = @switch (k) { @case a: { ${N} } @default: { <i>default</i> } }; n = 1; a = k = 'b';`,
		'0',
	],
	[
		'@for',
		`let xs = [1, 2]; const v = @for (const x of xs; key x) { <b>{String(n + x)}</b> } @empty { <i>empty</i> }; n = 5; xs = [];`,
		'12',
	],
	[
		'@try and its @catch',
		`const fail = () => { throw new Error('!'); }; const v = [@try { ${N} } @catch { <i>catch</i> }, @try { <b>{fail()}</b> } @catch (e) { <i>{String(n) + (e as Error).message}</i> }]; n = 1;`,
		'00!',
	],
	[
		'a component tag',
		`let Tag = One; const v = @if (props.on) { <Tag n={n} /> }; Tag = Two; n = 1;`,
		'one 0',
	],
	[
		'a value written on each pass of a loop',
		`const v: unknown[] = []; for (const id of ['a', 'b']) { n++; v.push(@if (props.on) { <b key={id}>{id + n}</b> }); }`,
		'a1b2',
	],
	[
		'a value in the setup of another arm',
		`const v = @if (props.on) { let m = n; const inner = @if (m === 0) { <b>{String(m)}</b> } @else { <i>else</i> }; m = 1; <p>{inner}</p> }; n = 1;`,
		'0',
	],
	[
		'a value in the setup of a @switch arm',
		`const v = @switch (props.on) { @case true: { let m = n; const inner = @if (m === 0) { <b>{String(m)}</b> } @else { <i>else</i> }; m = 1; <p>{inner}</p> } }; n = 1;`,
		'0',
	],
	[
		'a local of a @switch arm that is assigned again',
		`const v = @switch (props.on) { @case true: { let m = 0; m = 5; <p>{String(m)}</p> } };`,
		'5',
	],
	[
		'a local declared later, read by an arm that does not render',
		`const v = @if (!props.on) { <b>{later}</b> }; const later = 'later';`,
		'',
	],
	[
		'a local declared later and assigned again, read by an arm that does not render',
		`const v = @if (!props.on) { <b>{later}</b> }; let later = 'later'; later = 'last';`,
		'',
	],
	[
		'a var declared again later',
		`var m = 'first'; const v = @if (props.on) { <b>{m}</b> }; var m = 'again';`,
		'first',
	],
	[
		'the var of a loop',
		`const v: unknown[] = []; for (var id of ['a', 'b']) v.push(@if (props.on) { <b key={id}>{id}</b> });`,
		'ab',
	],
	// The arm shares `n` with its handler, so it reads the binding when it renders.
	[
		'a local the arm writes',
		`const v = @if (props.on) { <button onClick={() => { n++; }}>{String(n)}</button> }; n = 1;`,
		'1',
	],
];

describe.each([false, true])('directive value captures (dev=%s)', (dev) => {
	it.each(CASES)(
		'agrees on the client, the server and in hydration: %s',
		async (_, setup, text) => {
			const source = `function One(props: { n: number }) @{ <b>{'one ' + props.n}</b> }
		function Two(props: { n: number }) @{ <i>{'two ' + props.n}</i> }
		export function App(props: { on: boolean }) @{
			let n = 0;
			${setup}
			<div>{${setup.includes('const after') ? 'after' : 'v'}}</div>
		}`;
			const options = { id: 'directive-value-capture.tsrx', compileOptions: { dev } };
			const client = loadCompiledFixtureSource<any>(source, { ...options, mode: 'client' });
			const server = loadCompiledFixtureSource<any>(source, { ...options, mode: 'server' });
			const props = { on: true };
			const container = document.createElement('div');
			const hydration = document.createElement('div');
			document.body.append(container, hydration);
			const root = createRoot(container);
			const error = vi.spyOn(console, 'error').mockImplementation(() => {});
			try {
				flushSync(() => root.render(client.App, props));
				expect(container.textContent).toBe(text);
				hydration.innerHTML = ServerRT.renderToString(server.App, props).html;
				expect(hydration.textContent).toBe(text);
				const recoverable: unknown[] = [];
				const hydrated = hydrateRoot(hydration, client.App, props, {
					onRecoverableError: (err) => recoverable.push(err),
				});
				try {
					await act(() => {});
					expect(hydration.textContent).toBe(text);
					expect(recoverable).toEqual([]);
					expect(error.mock.calls.flat().join(' ')).not.toMatch(/hydration mismatch/i);
				} finally {
					hydrated.unmount();
				}
			} finally {
				root.unmount();
				error.mockRestore();
				container.remove();
				hydration.remove();
			}
		},
	);
});
