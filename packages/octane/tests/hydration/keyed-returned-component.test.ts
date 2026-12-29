import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { act, hydrateRoot } from '../../src/index.js';
import * as ServerRT from 'octane/server';
import { prerender } from 'octane/static';
import { loadServerFixture } from '../_server-fixture.js';
import * as client from './_fixtures/keyed-returned-component.js';
import * as strongClient from './_fixtures/keyed-returned-component-strong.tsrx';

// A component that returns JSX renders a keyed component child as a one-item
// keyed list on the client. The server must write the same ranges, or hydration
// reports a mismatch and replaces the server DOM.

const fixture = (file: string) =>
	loadServerFixture(join(process.cwd(), 'packages/octane/tests/hydration/_fixtures', file));
const server = fixture('keyed-returned-component.tsx');
const strongServer = fixture('keyed-returned-component-strong.tsrx');

let container: HTMLElement;
beforeEach(() => {
	container = document.createElement('div');
	document.body.appendChild(container);
});
afterEach(() => container.remove());

async function adoptsAndResets(component: any, html: string, props: Record<string, unknown>) {
	container.innerHTML = html;
	const serverInput = container.querySelector('input')!;
	const recoverable: unknown[] = [];
	let root!: ReturnType<typeof hydrateRoot>;
	await act(async () => {
		root = hydrateRoot(container, component, props, {
			onRecoverableError: (error) => recoverable.push(error),
		});
	});
	expect(recoverable).toEqual([]);
	expect(container.querySelector('input')).toBe(serverInput);

	await act(async () => {
		serverInput.value = 'draft';
		serverInput.dispatchEvent(new Event('input', { bubbles: true }));
	});
	await act(async () => root.render(component, { ...props }));
	expect(container.querySelector('input')).toBe(serverInput);
	expect(serverInput.value).toBe('draft');

	// A new key still starts a new instance.
	await act(async () => root.render(component, { ...props, user: 'Grace' }));
	expect(container.querySelectorAll('label')).toHaveLength(1);
	expect(container.querySelector('label')!.textContent).toBe('Grace');
	expect(container.querySelector('input')).not.toBe(serverInput);
	expect(container.querySelector('input')!.value).toBe('');
	root.unmount();
	expect(container.childNodes).toHaveLength(0);
}

describe('hydrateRoot: a keyed component in returned JSX', () => {
	it.each(['OnlyChild', 'BetweenSiblings', 'Root'] as const)(
		'adopts the server DOM and resets on a new key (%s)',
		async (name) => {
			const props = { user: 'Ada' };
			const { html } = ServerRT.renderToString(server[name], props);
			await adoptsAndResets(client[name], html, props);
		},
	);

	it('reuses the server value read by a keyed component', async () => {
		const { html } = await prerender(server['Waiting'], {
			user: 'Ada',
			data: Promise.resolve('ready'),
		});
		container.innerHTML = html;
		const output = container.querySelector('output')!;
		const input = container.querySelector('input')!;
		expect(output.textContent).toBe('ready');

		const recoverable: unknown[] = [];
		let root!: ReturnType<typeof hydrateRoot>;
		await act(async () => {
			root = hydrateRoot(
				container,
				client.Waiting,
				{ user: 'Ada', data: new Promise<string>(() => {}) },
				{ onRecoverableError: (error) => recoverable.push(error) },
			);
		});
		expect(recoverable).toEqual([]);
		expect(container.querySelector('output')).toBe(output);
		expect(output.textContent).toBe('ready');
		expect(container.querySelector('input')).toBe(input);
		root.unmount();
	});

	it.each(['StrongReturn', 'StrongTemplate'] as const)(
		'adopts the server DOM in a Strong module (%s)',
		async (name) => {
			const props = { user: 'Ada' };
			const { html } = ServerRT.renderToString(strongServer[name], props);
			await adoptsAndResets(strongClient[name], html, props);
		},
	);
});
