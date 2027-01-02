// A list row that is one component which chooses what it shows, rendered by a
// transition whose slices can end anywhere. The list has to know all that the
// row put on the page, so that the row can leave, move and get neighbors.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createRoot, startTransition, type Root } from '../src/index.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

interface Row {
	id: string;
	open: boolean;
}

interface Api {
	setRows: (rows: Row[]) => void;
	/** The data of a row arrives. */
	answer: (id: string) => void;
}

/** What a row shows: its id, or "(id)" when it is open. */
const rows: Record<string, { source: string; directives?: boolean }> = {
	'chooses a component': {
		source: 'function Row({ row }) { return row.open ? <Open id={row.id} /> : <i>{row.id}</i>; }',
	},
	'chooses between components': {
		source:
			'function Row({ row }) { return row.open ? <Open id={row.id} /> : <Closed id={row.id} />; }',
	},
	'has state': {
		source:
			'function Row({ row }) { useState(0); return row.open ? <Open id={row.id} /> : <i>{row.id}</i>; }',
	},
	'waits for data': {
		source: 'function Row({ row }) { return row.open ? <Data id={row.id} /> : <i>{row.id}</i>; }',
	},
	'chooses with @if': {
		source:
			'function Row({ row }) @{ @if (row.open) { <Open id={row.id} /> } @else { <i>{row.id}</i> } }',
		directives: true,
	},
	'chooses with @switch': {
		source:
			'function Row({ row }) @{ @switch (row.open) { @case true: { <Open id={row.id} /> } @default: { <i>{row.id}</i> } } }',
		directives: true,
	},
	'chooses further inside': {
		source: `function Inner({ row }) { return row.open ? <Open id={row.id} /> : <i>{row.id}</i>; }
function Row({ row }) { return <Inner row={row} />; }`,
	},
};

const lists: Record<string, { source: string; directives?: boolean }> = {
	'@for': {
		source:
			'function List({ rows }) @{ <ul>@for (const row of rows; key row.id) { <Row row={row} /> }</ul> }',
		directives: true,
	},
	'.map() in a block': {
		source:
			'function List({ rows }) @{ <ul>{rows.map((row) => <Row key={row.id} row={row} />)}</ul> }',
		directives: true,
	},
	'.map()': {
		source:
			'function List({ rows }) { return <>{rows.map((row) => <Row key={row.id} row={row} />)}<p /></>; }',
	},
	'a list of lists': {
		source: `const halves = (rows) => [rows.slice(0, 1), rows.slice(1)];
function List({ rows }) @{
	<ul>@for (const half of halves(rows); index i; key i) { @for (const row of half; key row.id) { <Row row={row} /> } }</ul>
}`,
		directives: true,
	},
};

/** The rows before the transition, after it, and after each later update. `*` marks an open row. */
const updates: [name: string, ...rows: string[]][] = [
	['a row comes and leaves', 'a', 'a b*', 'a'],
	['the only row comes and leaves', '', 'a*', '', 'a'],
	['a row comes, and another one in front of it', 'a', 'a b*', 'a c b*', 'a c'],
	['rows come and change places', '', 'a* b c*', 'c* a* b', 'b'],
	['rows come, close and change places', 'a', 'a b* c*', 'a b c', 'c a b'],
	['rows open and change places', 'a b c', 'a* b c*', 'c* b a*', 'a*'],
];

const parse = (text: string): Row[] =>
	text
		.split(' ')
		.filter(Boolean)
		.map((row) => ({ id: row[0], open: row.endsWith('*') }));
const shownBy = (list: Row[]) => list.map((row) => (row.open ? `(${row.id})` : row.id)).join('');

describe('a row that chooses what it shows, in a transition cut into slices', () => {
	let root: Root | undefined;
	let host: HTMLElement;

	const close = () => {
		vi.restoreAllMocks();
		root?.unmount();
		root = undefined;
		host?.remove();
	};
	afterEach(close);

	async function open(row: string, list: string, extension: string, first: Row[]) {
		const { App, api } = loadCompiledFixtureSource<{ App: any; api: Api }>(
			`import { Suspense, use, useState } from 'octane';
export const api = {}; const data = {};
const load = (id) => (data[id] ??= Promise.withResolvers()).promise;
api.answer = (id) => { load(id); data[id].resolve(id); };
function Data({ id }) { const value = use(load(id)); return <b>({value})</b>; }
function Open({ id }) { return <b>({id})</b>; }
function Closed({ id }) { return <i>{id}</i>; }
${row}
${list}
export function App() {
	const [rows, setRows] = useState(${JSON.stringify(first)});
	api.setRows = setRows;
	return <main><Suspense fallback={null}><List rows={rows} /></Suspense></main>;
}`,
			{ id: `/virtual/row-branch.${extension}`, mode: 'client' },
		);
		host = document.createElement('div');
		document.body.append(host);
		root = createRoot(host);
		for (const id of 'abc') api.answer(id);
		await act(async () => root!.render(App));
		return api;
	}

	/** Let a slice's time run out at one look at the clock. Tells if there was such a look. */
	function endSliceAt(look: number): () => boolean {
		let now = performance.now();
		vi.spyOn(performance, 'now').mockImplementation(() => (look-- === 0 ? (now += 50) : now));
		return () => look < 0;
	}

	const scenes = [
		...Object.keys(rows).map((row) => [row, '@for']),
		...Object.keys(lists)
			.slice(1)
			.flatMap((list) => [
				['chooses a component', list],
				['chooses with @if', list],
			]),
	];

	describe.each(scenes)('%s, in %s', (row, list) => {
		const extension = rows[row].directives || lists[list].directives ? 'tsrx' : 'tsx';

		it.each(updates)('%s', async (_name, first, next, ...later) => {
			for (let look = 0, ended = true; ended; look++) {
				const api = await open(rows[row].source, lists[list].source, extension, parse(first));
				expect(host.textContent).toBe(shownBy(parse(first)));
				const sliceEnded = endSliceAt(look);
				await act(async () => startTransition(() => api.setRows(parse(next))));
				ended = sliceEnded();
				vi.restoreAllMocks();
				for (const text of [next, ...later]) {
					if (text !== next) await act(async () => api.setRows(parse(text)));
					expect(host.textContent, `"${text}", slice ended at look ${look}`).toBe(
						shownBy(parse(text)),
					);
				}
				close();
			}
		});
	});
});
