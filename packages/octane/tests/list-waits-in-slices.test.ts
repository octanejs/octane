// A list whose rows wait for data, on its first render or later, rendered again
// in slices that can end anywhere. Its rows show once the data is there.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createRoot, startTransition, type Root } from '../src/index.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

interface Api {
	/** Other rows, or the same ones when nothing is given. `ab2` is row a, and row b with other data. */
	render: (rows?: string) => void;
	/** The data of these rows arrives, or that of every row. */
	answer: (rows?: string) => void;
}

const rows: Record<string, string> = {
	'returns a value': 'function Row({ row }) { const data = <Data id={row.data} />; return data; }',
	'returns a value in an element':
		'function Row({ row }) { const data = <i><Data id={row.data} /></i>; return data; }',
	'returns several values':
		'function Row({ row }) { return [<Data key="data" id={row.data} />, <i key="id">{row.id}</i>]; }',
	'has state':
		'function Row({ row }) { const [name] = useState("-"); const data = <i>{name}<Data id={row.data} /></i>; return data; }',
};

const lists: Record<string, string> = {
	'@for':
		'function List({ rows }) @{ <ul>@for (const row of rows; key row.id) { <Row row={row} /> }</ul> }',
	'@for in @if':
		'function List({ rows }) @{ <ul>@if (rows.length > 0) { @for (const row of rows; key row.id) { <Row row={row} /> } }</ul> }',
	'@for in @for':
		'const parts = ["x", "y"]; function List({ rows }) @{ <ul>@for (const part of parts; key part) { <li>@for (const row of rows; key row.id) { <Row row={row} /> }</li> }</ul> }',
	'two lists':
		'function List({ rows }) @{ <ul>@for (const row of rows; key row.id) { <Row row={row} /> }<hr />@for (const row of rows; key row.id) { <Row row={row} /> }</ul> }',
	'@for after a component that waits':
		'function List({ rows }) @{ <><Data id="z" /><ul>@for (const row of rows; key row.id) { <Row row={row} /> }</ul></> }',
	'@for before a component that waits':
		'function List({ rows }) @{ <><ul>@for (const row of rows; key row.id) { <Row row={row} /> }</ul><Data id="z" /></> }',
	'.map() in a block':
		'function List({ rows }) @{ <ul>{rows.map((row) => <Row key={row.id} row={row} />)}</ul> }',
	'.map()':
		'function List({ rows }) { return <ul>{rows.map((row) => <Row key={row.id} row={row} />)}</ul>; }',
	'.map() in @if in @for':
		'const parts = ["x", "y"]; function List({ rows, renders }) @{ <ul>@for (const part of parts; key part) { <li>@if (renders < 9) { <>{rows.map((row) => <Row key={row.id} row={row} />)}</> } @else { <p /> }</li> }</ul> }',
	'children of a component':
		'function Box({ children }) { return <ul>{children}</ul>; } function List({ rows }) { return <Box>{rows.map((row) => <Row key={row.id} row={row} />)}</Box>; }',
};

/** What the transitions render while the first data is on its way. */
const updates: [name: string, ...transitions: (string | undefined)[]][] = [
	['the same rows', undefined],
	['one more row', 'abc'],
	['another order', 'ba'],
	['one more row, then the same rows', 'abc', undefined],
	['no rows, then some', '', 'ac'],
];

type Step = [how: 'update' | 'transition', rows?: string];

/** What happens to a list that is on the page already. */
const changes: [name: string, first: string, ...steps: Step[]][] = [
	['new rows, then the same', 'ab', ['update', 'abcd'], ['update']],
	['new rows, then a transition', 'ab', ['update', 'abcd'], ['transition']],
	['a changed and a new row, then a transition', 'ab', ['update', 'a2cb'], ['transition']],
	[
		'a changed row, and a transition that changes it again',
		'ab',
		['update', 'ab2'],
		['transition', 'ab3'],
		['transition'],
	],
	[
		'a new row, and a transition with other ones',
		'bad',
		['update', 'bacd'],
		['transition', 'bcd2e'],
	],
	['transitions that change a new row', '', ['transition', 'a'], ['transition', 'a2b']],
];

describe('a list that waits for data while it renders in slices', () => {
	let root: Root | undefined;
	let host: HTMLElement;

	const close = () => {
		vi.restoreAllMocks();
		root?.unmount();
		root = undefined;
		host?.remove();
	};
	afterEach(close);

	async function open(row: string, list: string, dev: boolean, first: string) {
		const { App, api } = loadCompiledFixtureSource<{ App: any; api: Api }>(
			`import { Suspense, use, useState } from 'octane';
export const api = {}; const data = {};
const load = (id) => (data[id] ??= Promise.withResolvers()).promise;
const toRows = (ids) => (ids.match(/[a-z][0-9]?/g) ?? []).map((data) => ({ id: data[0], data }));
api.answer = (ids = 'aa2bb2b3cdd2e') => {
	for (const { data: id } of toRows(ids + 'z')) { load(id); data[id].resolve('(' + id + ')'); }
};
function Data({ id }) { const value = use(load(id)); return <b>{value}</b>; }
${row}
${list}
export function App() {
	const [page, setPage] = useState({ rows: toRows('${first}'), renders: 0 });
	api.render = (ids) => setPage((old) => ({ rows: ids === undefined ? old.rows : toRows(ids), renders: old.renders + 1 }));
	return <main data-renders={page.renders}><Suspense fallback={<em>loading</em>}><List rows={page.rows} renders={page.renders} /></Suspense></main>;
}`,
			{ id: '/virtual/list-waits.tsrx', mode: 'client', compileOptions: { dev } },
		);
		host = document.createElement('div');
		document.body.append(host);
		root = createRoot(host);
		await act(async () => root!.render(App));
		return api;
	}

	/** Let a slice's time run out at one look at the clock. Tells if there was such a look. */
	function endSliceAt(look: number): () => boolean {
		let now = performance.now();
		vi.spyOn(performance, 'now').mockImplementation(() => (look-- === 0 ? (now += 50) : now));
		return () => look < 0;
	}

	/** The page without comments, as it is when the data was there from the start. */
	async function pageWithData(row: string, list: string, dev: boolean, ids: string) {
		const api = await open(row, list, dev, ids);
		await act(async () => api.answer());
		const page = shown();
		close();
		return page;
	}
	const shown = () =>
		host
			.querySelector('main')!
			.innerHTML.replace(/<!--.*?-->/g, '')
			.replace(/ style=""/, '');

	// Only production code remembers that it has rendered a list for these rows.
	const scenes: [row: string, list: string, dev: boolean][] = [
		...Object.keys(rows).map((row) => [row, '@for', false] as [string, string, boolean]),
		...Object.keys(lists)
			.slice(1)
			.map((list) => ['returns a value', list, false] as [string, string, boolean]),
		['returns a value', '@for', true],
	];

	describe.each(scenes)('%s, in %s, development: %s', (row, list, dev) => {
		it.each(updates)('%s', async (_name, ...transitions) => {
			const last = transitions.findLast((ids) => ids !== undefined) ?? 'ab';
			const page = await pageWithData(rows[row], lists[list], dev, last);
			for (const id of last) expect(page).toContain(`(${id})`);
			for (let look = 0, ended = true; ended; look++) {
				const api = await open(rows[row], lists[list], dev, 'ab');
				expect(host.textContent).toContain('loading');
				const sliceEnded = endSliceAt(look);
				for (const ids of transitions)
					await act(async () => startTransition(() => api.render(ids)));
				await act(async () => api.answer());
				ended = sliceEnded();
				expect(shown(), `slice ended at look ${look}`).toBe(page);
				close();
			}
		});
	});

	describe.each([
		['returns a value', '@for'],
		['returns a value in an element', '@for in @if'],
		['returns a value', '.map()'],
		['returns a value', '.map() in @if in @for'],
		['returns a value', 'children of a component'],
	])('%s, in %s, when the list is on the page', (row, list) => {
		it.each(changes)('%s', async (_name, first, ...steps) => {
			const last = steps.findLast(([, ids]) => ids !== undefined)![1]!;
			const page = await pageWithData(rows[row], lists[list], false, last);
			for (const id of last.match(/[a-z][0-9]?/g)!) expect(page).toContain(`(${id})`);
			for (let look = 0, ended = true; ended; look++) {
				const api = await open(rows[row], lists[list], false, first);
				await act(async () => api.answer(first));
				expect(host.textContent).not.toContain('loading');
				// A page splits its work only after its first transition.
				await act(async () => startTransition(() => {}));
				const sliceEnded = endSliceAt(look);
				for (const [how, ids] of steps)
					await act(async () =>
						how === 'update' ? api.render(ids) : startTransition(() => api.render(ids)),
					);
				await act(async () => api.answer());
				ended = sliceEnded();
				expect(shown(), `slice ended at look ${look}`).toBe(page);
				close();
			}
		});
	});
});
