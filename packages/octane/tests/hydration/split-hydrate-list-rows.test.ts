import { afterEach, describe, expect, it, vi } from 'vitest';
import * as ServerRT from 'octane/server';
import { act, hydrateRoot } from '../../src/index.js';
import { loadCompiledFixtureSource, type CompiledFixtureModule } from '../_server-fixture.js';

// The compiler turns `{items.map((item) => <li />)}` into a loop unless the
// callback contains something with an effect. The server compiles a `<Hydrate>`'s
// children in place and drops its fallback, while the client splits the children
// off and keeps the fallback. Both must still decide alike, or the client cannot
// adopt the list.

const ID = 'list-rows.tsrx';
const containers: HTMLElement[] = [];
afterEach(() => {
	for (const container of containers.splice(0)) container.remove();
	vi.restoreAllMocks();
});

interface Row {
	/** The rows' content. */
	row: string;
	/** The page, when it is not a template around `row`. */
	page?: (row: string) => string;
	parts?: string[];
	text?: (label: string) => string;
}

const part = (children: string, attributes = '') =>
	`<li key={item}><Hydrate when={when} ${attributes}>${children}</Hydrate></li>`;

const ROWS: Record<string, Row> = {
	'a call': { row: part('<p>{same(item)}</p>') },
	'an addition': { row: part("<p>{item + '!'}</p>"), text: (label) => `a!${label}!` },
	'a template string': { row: part('<p>{`${item}!`}</p>'), text: (label) => `a!${label}!` },
	'a comparison': {
		row: part("<p>{item > 'a' ? item : 'first'}</p>"),
		text: (label) => `first${label}`,
	},
	'a computed attribute': { row: part('<p class={same(item)}>{item}</p>') },
	'a computed component prop': { row: part('<Label text={same(item)} />') },
	'a call in a nested part': {
		row: part('<Hydrate when={when}><p>{same(item)}</p></Hydrate>'),
		parts: ['0.0', '0'],
	},
	'a call in the part of an unsplit boundary': {
		row: part('<Hydrate when={when}><p>{same(item)}</p></Hydrate>', 'split={false}'),
		parts: ['0.0'],
	},
	'a call beside a spread': { row: part('<p>{same(item)}</p>', '{...rest}') },
	'a call in returned JSX': {
		row: part('<p>{same(item)}</p>'),
		page: (row) => `{ return <ul>{['a', props.label].map((item) => ${row})}</ul>; }`,
	},
	'a call in the fallback of an unsplit boundary': {
		row: part('<p>{item}</p>', 'split={false} fallback={<i>{same(item)}</i>}'),
		parts: [],
	},
	'a call in a boundary in the fallback of an unsplit one': {
		row: part(
			'<p>{item}</p>',
			'split={false} fallback={<Hydrate when={when}><i>{same(item)}</i></Hydrate>}',
		),
		parts: ['1'],
	},
	// The browser has no code for these children, so a new row stays empty.
	'a boundary that never hydrates': {
		row: part('<p>{same(item)}</p>', 'split={false}').replace('{when}', '{never()}'),
		parts: [],
		text: (label) => (label === 'b' ? 'ab' : 'a'),
	},
	'a boundary that never hydrates in an unsplit one': {
		row: part('<Hydrate split={false} when={never()}><p>{item}</p></Hydrate>', 'split={false}'),
		parts: [],
		text: (label) => (label === 'b' ? 'ab' : 'a'),
	},
	'a call in a style of a boundary that never hydrates': {
		row: part(
			'<p>{item}</p><style href={same(item)} precedence="low">.a { color: red; }</style>',
			'split={false}',
		).replace('{when}', '{never()}'),
		parts: [],
		text: (label) => (label === 'b' ? 'ab' : 'a'),
	},
	// A split child only receives the value, so there it's a compile error.
	'an unsplit boundary as the row, with a handler that assigns the item': {
		row: "<Hydrate key={item} when={when} split={false}><p onClick={() => { item = ''; }}>{item}</p></Hydrate>",
		parts: [],
	},
};

function load(testCase: Row, dev: boolean) {
	const { row, page = (row) => `@{ <ul>{['a', props.label].map((item) => ${row})}</ul> }` } =
		testCase;
	const source = `import { Hydrate } from 'octane';
import { load, never } from 'octane/hydration';
const when = load();
const rest = {};
export const log = [];
export const same = (value) => value;
export const note = (value) => (log.push(value), value);
function Label(props) @{ <p>{props.text}</p> }
export function Note(props) @{ log.push('row ' + props.item); <p>{props.item}</p> }
export function App(props) ${page(row)}`;
	const compileOptions = { dev };
	const runtimeModules: Record<string, CompiledFixtureModule> = {};
	for (const path of testCase.parts ?? ['0']) {
		const id = `${ID}?octane-hydrate=${path}`;
		runtimeModules[`./${id}`] = loadCompiledFixtureSource(source, {
			id,
			mode: 'client',
			compileOptions,
			runtimeModules,
		});
	}
	const module = (mode: 'client' | 'server') =>
		loadCompiledFixtureSource(source, { id: ID, mode, compileOptions, runtimeModules });
	return { client: module('client'), server: module('server') };
}

describe.each([false, true])('a list with a `<Hydrate>` in each row (dev: %s)', (dev) => {
	it.each(Object.entries(ROWS))('adopts the server rows with %s', async (_name, testCase) => {
		const { client, server } = load(testCase, dev);
		const text = testCase.text ?? ((label: string) => `a${label}`);
		const container = document.createElement('div');
		document.body.appendChild(container);
		containers.push(container);
		// A style's CSS is part of `textContent`, so the head stays out of the page.
		const { html } = ServerRT.renderToString(
			server['App'],
			{ label: 'b' },
			{ headChannel: 'separate' },
		);
		container.innerHTML = html;
		expect(container.textContent).toBe(text('b'));
		const elements = Array.from(container.querySelectorAll('*'));
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		const recoverable: unknown[] = [];
		const root = hydrateRoot(
			container,
			client['App'],
			{ label: 'b' },
			{ onRecoverableError: (error) => recoverable.push(error) },
		);
		await act(() => {});
		expect(recoverable).toEqual([]);
		expect(errors.mock.calls).toEqual([]);
		expect(Array.from(container.querySelectorAll('*'))).toEqual(elements);

		await act(() => root.render(client['App'], { label: 'c' }));
		expect(container.textContent).toBe(text('c'));
		root.unmount();
	});

	it('still runs every callback before the first row if one has an effect', () => {
		const { server } = load(
			{
				row: '<li key={item} class={note(item)}><Hydrate when={when}><Note item={item} /></Hydrate></li>',
			},
			dev,
		);
		ServerRT.renderToString(server['App'], { label: 'b' });
		expect(server['log']).toEqual(['a', 'b', 'row a', 'row b']);
	});
});
