import { expect, it } from 'vitest';
import { flushSync, hydrateRoot, tag } from '../src/index.js';
import { renderToString } from 'octane/server';
import { loadCompiledFixtureSource } from './_server-fixture.js';
import { mount } from './_helpers.js';

for (const dev of [true, false]) {
	it(`rejects string tags in Strong templates and JSX values (dev: ${dev})`, () => {
		const source = `
			'use strong';
			import { Imported } from './tags';
			export function FromImport({ attrs }) @{ <Imported {...attrs} /> }
			function Tag() @{ <b /> }
			export function Local({ Tag, attrs }) @{ <Tag {...attrs} /> }
			export function Member(props) @{ <props.Tag key="item" {...props.attrs} /> }
			export function Expression(props) @{ <{props.Tag} /> }
			export function Value({ Tag, attrs }) { return [<Tag {...attrs} />]; }
		`;
		const options = {
			id: '/restricted-tags.tsrx',
			runtimeModules: { './tags': { Imported: 'aside' } },
			compileOptions: { dev },
		};
		const server = loadCompiledFixtureSource(source, { ...options, mode: 'server' });
		const client = loadCompiledFixtureSource(source, { ...options, mode: 'client' });
		const props = { Tag: 'aside', attrs: { title: 'example' } };
		for (const name of ['FromImport', 'Local', 'Member', 'Expression', 'Value']) {
			expect(() => renderToString(server[name], props)).toThrow(TypeError);
			expect(() => mount(client[name], props)).toThrow(TypeError);
		}
	});
}

it('hydrates and updates a literal host selected as a component in a configured Strong module', () => {
	const source = `
		import { tag } from 'octane';
		const Heading = tag\`h2\`;
		export function View({ small, title, override }) @{
			const Tag = override ?? (small ? Small : Heading);
			<Tag title={title}>Hello</Tag>
		}
		function Small(props) @{ <small>{props.children}</small> }
	`;
	const options = {
		id: '/literal-tags.tsrx',
		compileOptions: { strong: true },
	};
	const server = loadCompiledFixtureSource(source, { ...options, mode: 'server' });
	const client = loadCompiledFixtureSource(source, { ...options, mode: 'client' });
	const props = { small: false, title: 'first' };
	expect(() => renderToString(server['View'], { ...props, override: 'h2' })).toThrow(TypeError);
	const container = document.createElement('div');
	container.innerHTML = renderToString(server['View'], props).html;
	const heading = container.querySelector('h2')!;
	expect(heading.textContent).toBe('Hello');
	const root = hydrateRoot(container, client['View'], props);
	try {
		flushSync(() => root.render(client['View'], { ...props, title: 'second' }));
		expect(container.querySelector('h2')).toBe(heading);
		expect(heading.title).toBe('second');
		flushSync(() => root.render(client['View'], { ...props, small: true }));
		expect(container.querySelector('small')?.textContent).toBe('Hello');
		expect(() =>
			flushSync(() => root.render(client['View'], { ...props, override: 'h2' })),
		).toThrow(TypeError);
		expect(container.querySelector('h2')).toBeNull();
	} finally {
		root.unmount();
	}
});

it('requires a literal tag name without substitutions', () => {
	// @ts-expect-error A string is not a template.
	expect(() => tag('aside')).toThrow(TypeError);
	// @ts-expect-error Template substitutions are forbidden.
	expect(() => tag`h${2}`).toThrow(TypeError);
	expect(() => tag`a b`).toThrow(TypeError);
	expect(() => tag(JSON.parse('["aside"]'))).toThrow(TypeError);
});

it('forwards controlled input props even outside Strong JSX', () => {
	const Input = tag`input`;
	const view = mount(Input, { value: 'first', readOnly: true });
	try {
		const input = view.container.querySelector('input')!;
		expect(input.value).toBe('first');
		view.update(Input, { value: 'second', readOnly: true });
		expect(input.value).toBe('second');
	} finally {
		view.unmount();
	}
});
