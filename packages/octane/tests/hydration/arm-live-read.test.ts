import { describe, expect, it, vi } from 'vitest';
import { act, createRoot, flushSync, hydrateRoot } from '../../src/index.js';
import { compile } from 'octane/compiler';
import * as ServerRT from 'octane/server';
import { loadCompiledFixtureSource } from '../_server-fixture.js';

describe.each([false, true])('directive arm live reads (dev=%s)', (dev) => {
	it.each([
		['assignment', 'let n = 0; const next = () => ++n;', 'next()', '@if (props.on) { OUTPUT }'],
		[
			'transitive call',
			'let n = 0; const next = () => ++n; const invoke = () => next();',
			'invoke()',
			'@if (props.on) { OUTPUT }',
		],
		[
			'switch case',
			'let n = 0; const next = () => ++n;',
			'next()',
			'@switch (props.on) { @case true: { OUTPUT } }',
		],
		[
			'for item',
			'let n = 0; const next = () => ++n;',
			'next()',
			'@for (const item of [1]; key item) { OUTPUT }',
		],
	])('reads the updated binding after a call (%s)', async (_, setup, call, arm) => {
		const source = `export function App(props: { on: boolean }) @{
			${setup}
			<div>${arm.replace('OUTPUT', `<p><b>{String(${call})}</b><i>{String(n)}</i></p>`)}</div>
		}`;
		const options = { id: 'arm-live-read.tsrx', compileOptions: { dev } };
		const client = loadCompiledFixtureSource(source, { ...options, mode: 'client' });
		const server = loadCompiledFixtureSource(source, { ...options, mode: 'server' });
		const props = { on: true };
		const ssr = ServerRT.renderToString(server.App, props).html;
		const container = document.createElement('div');
		const hydration = document.createElement('div');
		document.body.append(container, hydration);
		const root = createRoot(container);
		try {
			flushSync(() => root.render(client.App, props));
			expect(container.textContent).toBe('11');
			hydration.innerHTML = ssr;
			expect(hydration.textContent).toBe('11');
			const error = vi.spyOn(console, 'error').mockImplementation(() => {});
			const recoverable: unknown[] = [];
			const serverElement = hydration.querySelector('i');
			const hydrated = hydrateRoot(hydration, client.App, props, {
				onRecoverableError: (err) => recoverable.push(err),
			});
			try {
				await act(() => {});
				expect(hydration.textContent).toBe('11');
				expect(hydration.querySelector('i')).toBe(serverElement);
				expect(recoverable).toEqual([]);
				expect(error.mock.calls.flat().join(' ')).not.toMatch(/hydration mismatch/i);
			} finally {
				hydrated.unmount();
				error.mockRestore();
			}
		} finally {
			root.unmount();
			container.remove();
			hydration.remove();
		}
	});
	it('keeps a read-only arm hoisted when the captured local is written by an event', () => {
		const source = `export function App(props: { on: boolean }) @{
			let n = 0;
			const next = () => ++n;
			<div><button onClick={next}>next</button>
			@if (props.on) { <p>{String(n)}</p> }</div>
		}`;
		const code = compile(source, 'read-only-arm.tsrx', { dev, mode: 'client' }).code;
		expect(code).toMatch(/^function __then\$\d+\(/m);
	});
});
