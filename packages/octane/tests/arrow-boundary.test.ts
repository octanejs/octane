import { describe, expect, it, vi } from 'vitest';
import { renderToString } from 'octane/server';
import { flushSync, hydrateRoot } from 'octane';
import { act, flushEffects, mount } from './_helpers.js';
import { loadCompiledFixtureSource, loadServerFixture } from './_server-fixture.js';
import { parseModule as parseNativeModule } from '../src/compiler/parser.node.js';
import { parseModule as parseJavaScriptModule } from '../src/compiler/parser.browser.js';
import { App, DirectCall, ReturnApp, WrappedApp } from './_fixtures/arrow-boundary.tsrx';

const server = loadServerFixture('packages/octane/tests/_fixtures/arrow-boundary.tsrx');
const runtimeForms = [
	['concise arrow', App, 'App'],
	['return arrow', ReturnApp, 'ReturnApp'],
	['template-body control', WrappedApp, 'WrappedApp'],
] as const;

function deferred() {
	let resolve!: (value: string) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<string>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}

describe('module-level arrows returning @try', () => {
	const boundary = `@try {
		if (props.fail) throw new Error(props.label);
		<p>{props.label as string}</p>
	} @pending { <p>loading</p> } @catch (error) { <p>{String(error)}</p> }`;
	const forms = [
		['concise', boundary],
		['parenthesized concise', `(${boundary})`],
		['explicit return', `{ return ${boundary}; }`],
		['parenthesized return', `{ return (${boundary}); }`],
	] as const;

	it.each(forms)('parses and renders the %s form on client and server', (_name, body) => {
		const source = `export const Content = (props: { label: string; fail?: boolean }) => ${body};`;
		for (const parse of [parseNativeModule, parseJavaScriptModule]) {
			// Both parser frontends must preserve the directive as the returned expression.
			const ast = parse(source, 'arrow-form.tsrx') as any;
			const arrow = ast.body[0].declaration.declarations[0].init;
			const returned =
				arrow.body.type === 'BlockStatement' ? arrow.body.body[0].argument : arrow.body;
			expect(returned.type).toBe('JSXTryExpression');
		}
		for (const mode of ['client', 'server'] as const) {
			const compiled = loadCompiledFixtureSource(source, { id: 'arrow-form.tsrx', mode });
			if (mode === 'server') {
				expect(renderToString(compiled.Content, { label: 'ready' }).html).toContain('ready');
				const onError = vi.fn();
				const failed = renderToString(
					compiled.Content,
					{ label: 'offline', fail: true },
					{ onError },
				).html;
				expect(failed).toContain('Error: offline');
				expect(failed).not.toContain('loading');
				expect(onError).not.toHaveBeenCalled();
			} else {
				const view = mount(compiled.Content, { label: 'ready' });
				try {
					expect(view.find('p').textContent).toBe('ready');
					view.update(compiled.Content, { label: 'offline', fail: true });
					expect(view.find('p').textContent).toBe('Error: offline');
				} finally {
					view.unmount();
				}
			}
		}
	});

	it('keeps arrow lexical this when a returned boundary is called with another receiver', () => {
		const source = `const owner = {
		label: 'lexical',
		make(suffix: string) {
			return () => @try { <p>{this.label + arguments[0]}</p> } @catch (error) { <p>failed</p> };
		}
	};
	const render = owner.make(' value');
	export function App() @{ <main>{render.call({ label: 'wrong' })}</main> }`;
		for (const mode of ['client', 'server'] as const) {
			const compiled = loadCompiledFixtureSource(source, { id: 'arrow-lexical.tsrx', mode });
			if (mode === 'server') {
				expect(renderToString(compiled.App, {}).html).toContain('lexical value');
			} else {
				const view = mount(compiled.App, {});
				try {
					expect(view.find('p').textContent).toBe('lexical value');
				} finally {
					view.unmount();
				}
			}
		}
	});

	it.each([
		[
			'nested block locals',
			`export const Content = (props) => {
			if (props.label) {
				const label = props.label;
				return @try { <p>{label as string}</p> } @catch (error) { <p>failed</p> };
			}
			return null;
		};`,
		],
		[
			'a function expression name',
			`const Child = function Self(props) {
			return @try { <p>{(Self === props.self ? props.label : 'wrong') as string}</p> } @catch (error) { <p>failed</p> };
		};
		export function Content(props) @{ <Child self={Child} label={props.label} /> }`,
		],
		[
			'nested regular function receivers',
			`export const Content = (props) => {
			const render = function(suffix) {
				return @try { <p>{this.label + arguments[0]}</p> } @catch (error) { <p>failed</p> };
			};
			return render.call({ label: props.label }, '');
		};`,
		],
		[
			'a nested binding that shadows an outer local',
			`export const Content = (props) => {
			const label = 'wrong';
			if (props.label) {
				const label = props.label;
				return @try { <p>{label as string}</p> } @catch (error) { <p>failed</p> };
			}
			return null;
		};`,
		],
		[
			'a local captured before a later assignment',
			`export const Content = (props) => {
			let label = props.label;
			const content = @try { <p>{label as string}</p> } @catch (error) { <p>failed</p> };
			label = 'wrong';
			return content;
		};`,
		],
	] as const)('keeps %s in scope across updates', (_name, source) => {
		for (const mode of ['client', 'server'] as const) {
			const compiled = loadCompiledFixtureSource(source, { id: 'callback-scope.tsrx', mode });
			if (mode === 'server') {
				expect(renderToString(compiled.Content, { label: 'first' }).html).toContain('first');
				expect(renderToString(compiled.Content, { label: 'second' }).html).toContain('second');
			} else {
				const view = mount(compiled.Content, { label: 'first' });
				try {
					expect(view.find('p').textContent).toBe('first');
					view.update(compiled.Content, { label: 'second' });
					expect(view.find('p').textContent).toBe('second');
				} finally {
					view.unmount();
				}
			}
		}
	});

	it.each(runtimeForms)(
		'%s suspends, catches, resets with latest props, and cleans up',
		async (_name, Component) => {
			const events: string[] = [];
			const first = deferred();
			const view = mount(Component, { label: 'first', promise: first.promise, events });
			try {
				expect(view.find('.pending').textContent).toBe('first: loading');
				await act(() => first.reject(new Error('offline')));
				expect(view.find('.retry').textContent).toContain('offline');
				const next = deferred();
				view.update(Component, { label: 'second', promise: next.promise, events });
				expect(view.findAll('.pending')).toHaveLength(0);
				view.click('.retry');
				expect(view.find('.pending').textContent).toBe('second: loading');
				await act(() => next.resolve('recovered'));
				expect(view.find('.value').textContent).toBe('second: recovered');
				expect(view.findAll('.retry')).toHaveLength(0);
				flushEffects();
				expect(events).toEqual(['mount: recovered']);
			} finally {
				view.unmount();
				flushEffects();
			}
			expect(events).toEqual(['mount: recovered', 'cleanup: recovered']);
		},
	);

	it.each(runtimeForms)('%s ignores a promise settling after unmount', async (_name, Component) => {
		const request = deferred();
		const events: string[] = [];
		const view = mount(Component, { label: 'pending', promise: request.promise, events });
		expect(view.find('.pending').textContent).toBe('pending: loading');
		view.unmount();
		await act(() => request.resolve('too late'));
		expect(view.container.innerHTML).toBe('');
		expect(events).toEqual([]);
	});

	it.each(runtimeForms)(
		'%s discards failed child state and mounts fresh state on reset',
		(_name, Component) => {
			const events: string[] = [];
			const view = mount(Component, { label: 'first', value: 'one', events });
			try {
				flushEffects();
				const input = view.find('input') as HTMLInputElement;
				input.value = 'edited';
				view.click('.increment');
				view.update(Component, { label: 'failed', fail: true, events });
				flushEffects();
				expect(view.find('.retry').textContent).toContain('unavailable');
				expect(input.isConnected).toBe(false);
				expect(events).toEqual(['mount: one', 'cleanup: one']);
				view.update(Component, { label: 'recovered', value: 'two', events });
				view.click('.retry');
				flushEffects();
				expect(view.find('.value').textContent).toBe('recovered: two');
				expect(view.find('.increment').textContent).toBe('0');
				expect(view.find('input')).not.toBe(input);
				expect((view.find('input') as HTMLInputElement).value).toBe('draft');
				expect(events).toEqual(['mount: one', 'cleanup: one', 'mount: two']);
			} finally {
				view.unmount();
				flushEffects();
			}
			expect(events).toEqual(['mount: one', 'cleanup: one', 'mount: two', 'cleanup: two']);
		},
	);

	it.each([
		...runtimeForms.map(([name, Component]) => [name, Component] as const),
		['direct call', DirectCall],
	] as const)('preserves state and host identity on updates through a %s', (_name, Component) => {
		const view = mount(Component, { label: 'first', value: 'one' });
		try {
			const input = view.find('input') as HTMLInputElement;
			input.value = 'edited';
			view.click('.increment');
			view.update(Component, { label: 'second', value: 'two' });
			expect(view.find('.value').textContent).toBe('second: two');
			expect(view.find('.increment').textContent).toBe('1');
			expect(view.find('input')).toBe(input);
			expect(input.value).toBe('edited');
		} finally {
			view.unmount();
		}
	});

	it.each(runtimeForms)(
		'%s server-renders content, pending, and error arms and retries the error on hydration',
		async (_name, Component, exportName) => {
			expect(
				renderToString(server[exportName], { label: 'server', value: 'ready' }).html,
			).toContain('server: ready');
			expect(
				renderToString(server[exportName], { label: 'server', promise: new Promise(() => {}) })
					.html,
			).toContain('server: loading');
			const props = { label: 'server', fail: true };
			const onError = vi.fn();
			const container = document.createElement('div');
			container.innerHTML = renderToString(server[exportName], props, { onError }).html;
			document.body.append(container);
			expect(onError).not.toHaveBeenCalled();
			expect(container.querySelector('.retry')?.textContent).toBe('server: Error: unavailable');
			const root = hydrateRoot(container, Component, props);
			try {
				await act(async () => {});
				expect(container.querySelector('.retry')?.textContent).toBe('server: Error: unavailable');
				expect(container.querySelector('.pending')).toBeNull();
			} finally {
				root.unmount();
				container.remove();
			}
		},
	);

	it.each(runtimeForms)(
		'%s hydrates existing hosts and keeps events and updates live',
		(_name, Component, exportName) => {
			const props = { label: 'server', value: 'ready' };
			const container = document.createElement('div');
			container.innerHTML = renderToString(server[exportName], props).html;
			document.body.append(container);
			const input = container.querySelector('input')!;
			input.value = 'edited before hydration';
			const errors: unknown[] = [];
			const root = hydrateRoot(container, Component, props, {
				onRecoverableError: (error) => errors.push(error),
			});
			try {
				flushSync(() => {});
				expect(container.querySelector('input')).toBe(input);
				flushSync(() => (container.querySelector('.increment') as HTMLButtonElement).click());
				flushSync(() => root.render(Component, { label: 'client', value: 'updated' }));
				expect(container.querySelector('.value')!.textContent).toBe('client: updated');
				expect(container.querySelector('.increment')!.textContent).toBe('1');
				expect(container.querySelector('input')).toBe(input);
				expect(input.value).toBe('edited before hydration');
				expect(errors).toEqual([]);
			} finally {
				root.unmount();
				container.remove();
			}
		},
	);
});

describe('functions returning a @{ } block', () => {
	const block = `@{
		const [count, setCount] = useState(0);
		<button onClick={() => setCount(count + 1)}>{props.label + count}</button>
	}`;

	function load(content: string) {
		const source = `import { memo, useState } from 'octane';\n${content}`;
		const compiled = (mode: 'client' | 'server') =>
			loadCompiledFixtureSource(source, { id: 'returned-block.tsrx', mode });
		const { Content: client } = compiled('client');
		const { Content: server } = compiled('server');
		return { client, server };
	}

	/** Renders on the server, hydrates, and expects the same element to stay. */
	function hydrate(
		content: string,
		props: object,
		selector: string,
		check: (element: HTMLElement, update: (props: object) => void) => void,
	) {
		const { client, server } = load(content);
		const container = document.createElement('div');
		container.innerHTML = renderToString(server, props).html;
		document.body.append(container);
		const element = container.querySelector<HTMLElement>(selector)!;
		const onRecoverableError = vi.fn();
		const root = hydrateRoot(container, client, props, { onRecoverableError });
		try {
			flushSync(() => {});
			expect(onRecoverableError).not.toHaveBeenCalled();
			expect(container.querySelector(selector)).toBe(element);
			check(element, (next) => flushSync(() => root.render(client, next)));
		} finally {
			root.unmount();
			container.remove();
		}
	}

	it.each([
		['an arrow', `(props) => { return ${block}; }`],
		['a function expression', `function (props) { return ${block}; }`],
		['an arrow in memo', `memo((props) => { return ${block}; })`],
		['a conditional', `(props) => (props.label ? ${block} : null)`],
		['a second return', `(props) => { if (!props.label) return @{ <i /> }; return ${block}; }`],
		['a method', `({ render(props) { return ${block}; } }).render`],
	])('mounts, hydrates and updates the block of %s', (_name, component) => {
		const content = `export const Content = ${component};`;
		const view = mount(load(content).client, { label: 'mounted ' });
		expect(view.find('button').textContent).toBe('mounted 0');
		view.unmount();

		hydrate(content, { label: 'first ' }, 'button', (button, update) => {
			expect(button.textContent).toBe('first 0');
			flushSync(() => button.click());
			expect(button.textContent).toBe('first 1');
			update({ label: 'second ' });
			expect(button.textContent).toBe('second 1');
		});
	});

	it('renders nothing for an empty block', () => {
		const { client, server } = load('export const Content = () => { return @{ }; };');
		expect(renderToString(server, {}).html.replace(/<!--.*?-->/g, '')).toBe('');
		const view = mount(client, {});
		expect(view.container.textContent).toBe('');
		view.unmount();
	});

	it('keeps `this` and `arguments` of the function around the block', () => {
		const content = `const owner = {
	label: 'lexical',
	make(suffix) {
		return () => { return @{ const text = this.label + arguments[0]; <p>{text as string}</p> }; };
	}
};
const render = owner.make(' value');
export function Content() @{ <main>{render.call({ label: 'wrong' })}</main> }`;
		hydrate(content, {}, 'p', (paragraph) => {
			expect(paragraph.textContent).toBe('lexical value');
		});
	});

	it('reads a prop in the text that a function declaration returns as a block', () => {
		const content =
			'function Text(props) { return @{ <>{props.label as string}</> }; }\n' +
			'export function Content(props) @{ <p><Text label={props.label} /></p> }';
		hydrate(content, { label: 'first' }, 'p', (paragraph, update) => {
			expect(paragraph.textContent).toBe('first');
			update({ label: 'second' });
			expect(paragraph.textContent).toBe('second');
		});
	});
});
