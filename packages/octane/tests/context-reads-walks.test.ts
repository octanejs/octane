import { describe, expect, it, vi } from 'vitest';

// White-box cost guard. A memo list owner keeps its recorded context reads
// across rerenders, so a read left behind by a consumer that unmounted must be
// dropped once rather than walking the owner's rows on every later context
// change. Visits to the runtime's subtree walker count that work; the bounds
// sit far below one walk of the 500-row list.
vi.mock('../src/runtime/activity.js', { spy: true });

// The per-test setup already loaded the runtime, so load a fresh copy that
// imports the spied walker.
vi.resetModules();
const { forEachSubtreeChild } = await import('../src/runtime/activity.js');
const walks = vi.mocked(forEachSubtreeChild);
const { createContext, createElement } = await import('../src/index.js');
const { mount } = await import('./_helpers');
const { loadCompiledFixtureSource } = await import('./_server-fixture.js');

const Theme = createContext('t0');
const Accent = createContext('a0');

function loadDroppingList(name: string, owner: string) {
	return loadCompiledFixtureSource(
		`import { memo, useContext, useState } from 'octane';
		 import { Theme, Accent } from './contexts';
		 export function Reader(props) @{
			const theme = useContext(Theme);
			<b>{(props.label + ':' + theme) as string}</b>
		 }
		 function List(props) @{
			const [first, setFirst] = useState(0);
			<div>
				<button id="drop" onClick={() => setFirst(first + 1)}>{'drop'}</button>
				<ul>
					@for (const item of props.items.slice(first); key item.id) {
						<li>{item.content}</li>
					}
				</ul>
			</div>
		 }
		 const MemoList = memo(List);
		 function Panel(props) @{
			<section><MemoList items={props.items} /></section>
		 }
		 const MemoPanel = memo(Panel);
		 export function App(props) @{
			<Theme value={props.theme}>
				<Accent value={props.accent}>${owner}</Accent>
			</Theme>
		 }`,
		{
			id: `context-reads-walks-${name}.tsrx`,
			mode: 'client',
			compileOptions: { hmr: false, dev: false },
			runtimeModules: { './contexts': { Theme, Accent } },
		},
	);
}

function rowsWithOneReader(Reader: unknown) {
	const items: Array<{ id: number; content: unknown }> = [
		{ id: 0, content: createElement(Reader as any, { label: 'r0' }) },
	];
	for (let id = 1; id <= 500; id++) items.push({ id, content: 'row' + id });
	return items;
}

// Positive control: a Provider change that reaches the live consumer walks
// the subtree, so a counter stuck at 0 means the spy no longer sees the walker.
function expectCountedWalk(
	change: () => void,
	expectedText: string,
	root: { find(s: string): Element },
) {
	walks.mockClear();
	change();
	expect(root.find('b').textContent).toBe(expectedText);
	expect(walks.mock.calls.length).toBeGreaterThan(0);
}

describe('context reads of an unmounted consumer', () => {
	it.each([
		['below the Providers', '<MemoList items={props.items} />'],
		['below a memo ancestor', '<MemoPanel items={props.items} />'],
	])('stop costing a row walk per unrelated Provider change %s', (name, owner) => {
		const { App, Reader } = loadDroppingList(name.replaceAll(' ', '-'), owner);
		const items = rowsWithOneReader(Reader);
		const root = mount(App, { items, theme: 't1', accent: 'a1' });
		try {
			expectCountedWalk(
				() => root.update(App, { items, theme: 't1b', accent: 'a1' }),
				'r0:t1b',
				root,
			);
			root.click('#drop');
			root.update(App, { items, theme: 't2', accent: 'a1' });
			walks.mockClear();
			for (let i = 2; i < 7; i++) root.update(App, { items, theme: 't2', accent: 'a' + i });
			expect(walks.mock.calls.length).toBeLessThan(100);
			expect(root.findAll('b')).toEqual([]);
		} finally {
			root.unmount();
		}
	});

	// Behaviour and cost check, not a regression oracle: the owner's own update
	// unmounts the consumer in the same batch that changes the context it read.
	// No known faulty variant fails it.
	it('is dropped when the consumer unmounts in the update that changes the context', () => {
		const { App, Reader } = loadCompiledFixtureSource(
			`import { memo, useContext, useState } from 'octane';
			 import { Theme, Accent } from './contexts';
			 export function Reader(props) @{
				const theme = useContext(Theme);
				<b>{(props.label + ':' + theme) as string}</b>
			 }
			 function List(props) @{
				const [first, setFirst] = useState(0);
				const dropAndRetheme = () => {
					setFirst(first + 1);
					props.setTheme('t2');
				};
				<div>
					<button id="drop-retheme" onClick={dropAndRetheme}>{'drop'}</button>
					<button id="retheme" onClick={() => props.setTheme('t1b')}>{'retheme'}</button>
					<ul>
						@for (const item of props.items.slice(first); key item.id) {
							<li>{item.content}</li>
						}
					</ul>
				</div>
			 }
			 const MemoList = memo(List);
			 export function App(props) @{
				const [theme, setTheme] = useState('t1');
				<Theme value={theme}>
					<Accent value={props.accent}><MemoList items={props.items} setTheme={setTheme} /></Accent>
				</Theme>
			 }`,
			{
				id: 'context-reads-walks-owner-rerender.tsrx',
				mode: 'client',
				compileOptions: { hmr: false, dev: false },
				runtimeModules: { './contexts': { Theme, Accent } },
			},
		);
		const items = rowsWithOneReader(Reader);
		const root = mount(App, { items, accent: 'a1' });
		try {
			expect(root.find('b').textContent).toBe('r0:t1');
			expectCountedWalk(() => root.click('#retheme'), 'r0:t1b', root);
			root.click('#drop-retheme');
			expect(root.findAll('b')).toEqual([]);
			walks.mockClear();
			for (let i = 2; i < 7; i++) root.update(App, { items, accent: 'a' + i });
			expect(walks.mock.calls.length).toBeLessThan(100);
		} finally {
			root.unmount();
		}
	});
});
