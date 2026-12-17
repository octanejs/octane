import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hydrateRoot } from 'octane';
import { findComponentContracts } from 'octane/compiler/bundler';
import { renderToStaticMarkup, renderToString } from 'octane/server';
import { mount } from './_helpers.js';
import { loadServerFixture } from './_server-fixture.js';
// Vite proves the slot through the renaming barrel that this fixture imports.
import { Menu, UnplacedSlot } from './_fixtures/prop-slots.tsrx';

const FIXTURES = 'packages/octane/tests/_fixtures';
const itemSource = readFileSync(`${FIXTURES}/prop-slots-item.tsrx`, 'utf8');
const item = loadServerFixture(`${FIXTURES}/prop-slots-item.tsrx`);
const server = loadServerFixture(`${FIXTURES}/prop-slots.tsrx`, {
	runtimeModules: { './prop-slots-barrel.ts': { Item: item.ActionItem } },
	compileOptions: {
		propSlotsForImport: (request: string, imported: string) =>
			request === './prop-slots-barrel.ts' && imported === 'Item'
				? findComponentContracts(itemSource, 'item.tsrx').contracts.get('ActionItem')?.propSlots
				: undefined,
	},
});

const menuProps = (id = 'm1', emoji = '👍') => ({
	id,
	emoji,
	react: { id: 'react', run: vi.fn() },
	bookmark: { id: 'bookmark', run: vi.fn() },
});

const MARKUP =
	`<nav><button data-props="action children input" data-input="{&quot;message&quot;:&quot;m1&quot;,&quot;emoji&quot;:&quot;👍&quot;}">` +
	`<i>👍</i><b>React</b></button>` +
	`<button data-props="action input" data-input="{&quot;message&quot;:&quot;m1&quot;}"></button></nav>`;

afterEach(() => {
	vi.restoreAllMocks();
});

describe('prop slots', () => {
	it('gives the parent its prop and renders the other children in order', () => {
		const props = menuProps();
		const mounted = mount(Menu, props);
		const [react, bookmark] = mounted.findAll('button') as HTMLButtonElement[];

		expect(react.dataset.input).toBe('{"message":"m1","emoji":"👍"}');
		expect(Array.from(react.children, (node) => node.outerHTML)).toEqual([
			'<i>👍</i>',
			'<b>React</b>',
		]);
		// A slot is not a child: without others the parent gets no `children`.
		expect(bookmark.dataset.props).toBe('action input');
		expect(bookmark.textContent).toBe('');

		react.click();
		expect(props.react.run).toHaveBeenCalledExactlyOnceWith({ message: 'm1', emoji: '👍' });
		mounted.unmount();
	});

	it('updates the prop from the slot while keeping the parent and its children', () => {
		const props = menuProps();
		const mounted = mount(Menu, props);
		const before = mounted.findAll('button, i, b');

		mounted.update(Menu, { ...props, id: 'm2', emoji: '🎉' });
		const after = mounted.findAll('button, i, b');
		expect(after).toHaveLength(before.length);
		after.forEach((node, index) => expect(node).toBe(before[index]));
		expect((after[0] as HTMLElement).dataset.input).toBe('{"message":"m2","emoji":"🎉"}');
		expect(mounted.find('i').textContent).toBe('🎉');
		mounted.unmount();
	});

	it('renders the same markup on the server, which the client adopts', () => {
		expect(renderToStaticMarkup(server.Menu, menuProps()).html).toBe(MARKUP);

		const errors = vi.spyOn(console, 'error');
		const container = document.createElement('div');
		container.innerHTML = renderToString(server.Menu, menuProps()).html;
		const nodes = Array.from(container.querySelectorAll('button, i, b'));
		const props = menuProps();
		const root = hydrateRoot(container, Menu, props);

		const adopted = Array.from(container.querySelectorAll('button, i, b'));
		expect(adopted).toHaveLength(nodes.length);
		adopted.forEach((node, index) => expect(node).toBe(nodes[index]));
		expect(errors).not.toHaveBeenCalled();
		adopted[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
		expect(props.react.run).toHaveBeenCalledExactlyOnceWith({ message: 'm1', emoji: '👍' });
		root.unmount();
	});

	it('names the prop when a slot renders because no parent could take it', () => {
		const message = /prop slot for `input` was rendered as a component/;
		expect(() => mount(UnplacedSlot)).toThrow(message);
		expect(() => renderToStaticMarkup(server.UnplacedSlot)).toThrow(message);
	});
});
