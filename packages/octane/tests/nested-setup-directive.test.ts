import { describe, expect, it } from 'vitest';
import { renderToString } from 'octane/server';
import { flushSync, hydrateRoot } from '../src/index.js';
import { mount } from './_helpers.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

const source = `
export function App(props: { on: boolean; text: string }) @{
	let child = null;
	const label = "outer";
	{
		const label = props.text;
		child = @if (props.on) { <b>{label as string}</b> };
	}
	<div>{child}<i>{label}</i></div>
}
`;

describe.each([false, true])('directives in nested setup blocks (dev: %s)', (dev) => {
	it('renders the block-local value on the client and updates it', () => {
		const { App } = loadCompiledFixtureSource(source, {
			id: 'nested-setup-directive.tsrx',
			mode: 'client',
			compileOptions: { dev },
		});
		const view = mount(App, { on: true, text: 'before' });
		try {
			expect(view.find('b').textContent).toBe('before');
			expect(view.find('i').textContent).toBe('outer');
			view.update(App, { on: true, text: 'after' });
			expect(view.find('b').textContent).toBe('after');
			view.update(App, { on: false, text: 'hidden' });
			expect(view.findAll('b')).toHaveLength(0);
		} finally {
			view.unmount();
		}
	});

	it('renders the block-local value on the server', () => {
		const { App } = loadCompiledFixtureSource(source, {
			id: 'nested-setup-directive.tsrx',
			mode: 'server',
			compileOptions: { dev },
		});
		const container = document.createElement('div');
		container.innerHTML = renderToString(App, { on: true, text: 'server' }).html;
		expect(container.querySelector('b')?.textContent).toBe('server');
		container.innerHTML = renderToString(App, { on: false, text: 'hidden' }).html;
		expect(container.querySelector('b')).toBeNull();
	});
	it('hydrates the rendered value without replacing its DOM node', () => {
		const id = 'nested-setup-directive.tsrx';
		const { App } = loadCompiledFixtureSource(source, {
			id,
			mode: 'client',
			compileOptions: { dev },
		});
		const server = loadCompiledFixtureSource(source, {
			id,
			mode: 'server',
			compileOptions: { dev },
		});
		const props = { on: true, text: 'same' };
		const container = document.createElement('div');
		container.innerHTML = renderToString(server.App, props).html;
		document.body.appendChild(container);
		const before = container.querySelector('b');
		const root = hydrateRoot(container, App, props);
		try {
			flushSync(() => {});
			expect(container.querySelector('b')).toBe(before);
			expect(before?.textContent).toBe('same');
			flushSync(() => root.render(App, { ...props, text: 'changed' }));
			expect(container.querySelector('b')?.textContent).toBe('changed');
		} finally {
			root.unmount();
			container.remove();
		}
	});
});

it('still renders the value when its binding is declared directly in setup', () => {
	const topLevelSource = source.replace(
		'\n\t{\n\t\tconst label = props.text;\n\t\tchild = @if (props.on) { <b>{label as string}</b> };\n\t}',
		'\n\tconst topLabel = props.text;\n\tchild = @if (props.on) { <b>{topLabel as string}</b> };',
	);
	const props = { on: true, text: 'control' };
	const client = loadCompiledFixtureSource(topLevelSource, {
		id: 'top-level-setup-directive.tsrx',
		mode: 'client',
	});
	const server = loadCompiledFixtureSource(topLevelSource, {
		id: 'top-level-setup-directive.tsrx',
		mode: 'server',
	});
	const view = mount(client.App, props);
	try {
		expect(view.find('b').textContent).toBe('control');
		const container = document.createElement('div');
		container.innerHTML = renderToString(server.App, props).html;
		expect(container.querySelector('b')?.textContent).toBe('control');
	} finally {
		view.unmount();
	}
});

describe.each([
	[
		'a for-of binding',
		`for (const label of [props.text]) {
		child = @if (props.on) { <b>{label as string}</b> };
	}`,
	],
	[
		'a catch parameter',
		`try { throw props.text; } catch (label) {
		child = @if (props.on) { <b>{label as string}</b> };
	}`,
	],
	[
		'a mutable binding read by an event handler',
		`{
		let label = props.text;
		child = @if (props.on) { <b onClick={() => props.onSelect(label)}>Choose</b> };
		label = 'updated';
	}`,
	],
])('a directive reads %s', (name, statement) => {
	const traced = `
export function App(props: {
	on: boolean; text: string; onSelect: (value: string) => void;
}) @{
	let child = null;
	${statement}
	<div>{child}</div>
}
`;
	it('renders with the correct lexical binding', () => {
		const selected: string[] = [];
		const props = { on: true, text: 'expected', onSelect: (value: string) => selected.push(value) };
		const client = loadCompiledFixtureSource(traced, {
			id: 'nested-statement-directive.tsrx',
			mode: 'client',
		});
		const server = loadCompiledFixtureSource(traced, {
			id: 'nested-statement-directive.tsrx',
			mode: 'server',
		});
		const view = mount(client.App, props);
		try {
			const expected = name.includes('mutable') ? 'Choose' : 'expected';
			expect(view.find('b').textContent).toBe(expected);
			const container = document.createElement('div');
			container.innerHTML = renderToString(server.App, props).html;
			expect(container.querySelector('b')?.textContent).toBe(expected);
			if (name.includes('mutable')) {
				view.click('b');
				expect(selected).toEqual(['updated']);
			}
		} finally {
			view.unmount();
		}
	});
});
