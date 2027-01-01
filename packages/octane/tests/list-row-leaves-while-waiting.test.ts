// A list row whose component waits for data keeps what it showed. The rows
// around it can leave, move or come before that data arrives.
import { afterEach, describe, expect, it } from 'vitest';
import * as ServerRT from 'octane/server';
import { act, createRoot, hydrateRoot, startTransition, type Root } from '../src/index.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

interface Api {
	setRows: (rows: { id: string; open: boolean }[]) => void;
	/** The price of a row arrives. */
	answer: (id: string) => void;
}

const row = `function Row({ row }) { return row.open ? <Price id={row.id} /> : <i>{row.id}</i>; }`;
const map = (item: string) =>
	`function List({ rows }) { const label = 'end'; return <>{rows.map((row) => ${item})}<p>{label}</p></>; }`;

/** Each list shows a closed row as its id, and an open one as "(id)", some with the id in front. */
const lists: Record<string, { source: string; directives?: boolean; front?: boolean }> = {
	'an element before the component': {
		source: map(
			'<Fragment key={row.id}><h2>{row.id}</h2>{row.open && <Price id={row.id} />}</Fragment>',
		),
		front: true,
	},
	'a component in place of an element': {
		source: map('row.open ? <Price key={row.id} id={row.id} /> : <i key={row.id}>{row.id}</i>'),
	},
	'a component in place of a component': {
		source: map(
			'row.open ? <Price key={row.id} id={row.id} /> : <Name key={row.id} id={row.id} />',
		),
	},
	'@for and a row component': {
		source:
			'function List({ rows }) @{ <>@for (const row of rows; key row.id) { <Row row={row} /> }<p>end</p></> }',
		directives: true,
	},
};

/** The rows after each update. `*` marks a row that is open, so its price is needed. */
const updates: [name: string, ...rows: string[]][] = [
	['the next row leaves', 'tea milk salt', 'tea* milk salt', 'tea* salt'],
	['the last row leaves', 'tea milk', 'tea* milk', 'tea*'],
	['a row that came meanwhile leaves', 'tea', 'tea*', 'tea* milk', 'tea*'],
	['rows that wait too leave', 'tea milk salt', 'tea* milk* salt*', 'tea* salt*', 'tea*'],
	['the next row moves', 'tea milk salt', 'tea* milk salt', 'tea* salt milk', 'milk tea* salt'],
	['the next row is replaced', 'tea milk', 'tea* milk', 'tea* salt', 'tea* milk salt'],
	['the row itself leaves as well', 'tea milk salt', 'tea* milk salt', 'tea* salt', 'salt'],
];

const places = {
	Suspense: '<Suspense fallback="wait"><List rows={rows} /></Suspense>',
	Activity:
		'<Suspense fallback="wait"><Activity mode="visible"><List rows={rows} /></Activity></Suspense>',
};

let container: HTMLElement;
let root: Root | undefined;

const parse = (rows: string) =>
	rows.split(' ').map((id) => ({ id: id.replace('*', ''), open: id.endsWith('*') }));

async function start(
	list: string,
	place: string,
	rows: string,
	{ extension, dev, hydrate }: { extension: string; dev: boolean; hydrate: boolean },
): Promise<Api> {
	const source = `import { Activity, Fragment, Suspense, use, useState } from 'octane';
		export const api = {};
		const answers = {};
		const requests = {};
		api.answer = (id) => answers[id]?.('(' + id + ')');
		const load = (id) =>
			(requests[id] ??= new Promise((resolve) => { answers[id] = resolve; }));
		function Price({ id }) { const price = use(load(id)); return <b>{price}</b>; }
		function Name({ id }) { return <i>{id}</i>; }
		${row}
		${list}
		export function App() {
			const [rows, setRows] = useState(${JSON.stringify(parse(rows))});
			api.setRows = setRows;
			return <main>${place}</main>;
		}`;
	const load = (mode: 'client' | 'server') =>
		loadCompiledFixtureSource<{ App: any; api: Api }>(source, {
			id: `/virtual/list-row-leaves-while-waiting.${extension}`,
			mode,
			compileOptions: { dev },
		});
	const client = load('client');
	container = document.createElement('div');
	document.body.append(container);
	await act(async () => {
		if (hydrate) {
			container.innerHTML = ServerRT.renderToString(load('server').App).html;
			root = hydrateRoot(container, client.App);
		} else {
			root = createRoot(container);
			root.render(client.App);
		}
	});
	return client.api;
}

/** The text a visitor sees. */
function text(): string {
	const page = container.cloneNode(true) as HTMLElement;
	for (const element of page.querySelectorAll<HTMLElement>('[style]'))
		if (element.style.display === 'none') element.remove();
	return page.textContent!;
}

async function stop() {
	await act(async () => root!.unmount());
	root = undefined;
	expect(container.textContent).toBe('');
	container.remove();
}

afterEach(async () => {
	if (root) await act(async () => root!.unmount());
	root = undefined;
	container.remove();
});

describe.each([
	['tsrx', true],
	['tsrx', false],
	['tsx', true],
	['tsx', false],
] as const)('a list row that waits, in .%s, dev: %s', (extension, dev) => {
	describe.each(
		Object.entries(lists).filter(([, list]) => extension === 'tsrx' || !list.directives),
	)('%s', (_, { source, front }) => {
		const shown = (rows: string) =>
			parse(rows)
				.map(({ id, open }) => (open ? `${front ? id : ''}(${id})` : id))
				.join('') + 'end';
		const waits = (rows: string) => rows.includes('*');

		describe.each(Object.entries(places))('in %s', (_, place) => {
			describe.each([
				['mounted', false, false],
				['mounted, in transitions', false, true],
				['hydrated', true, false],
				['hydrated, in transitions', true, true],
			])('%s', (_, hydrate, transition) => {
				it.each(updates)('shows its data after %s', async (_, first, opened, ...others) => {
					const api = await start(source, place, first, { extension, dev, hydrate });
					expect(text()).toBe(shown(first));
					await act(async () => api.setRows(parse(opened)));
					expect(text()).toBe('wait');
					for (const rows of others) {
						await act(async () => {
							if (transition) startTransition(() => api.setRows(parse(rows)));
							else api.setRows(parse(rows));
						});
						expect(text()).toBe(waits(rows) ? 'wait' : shown(rows));
					}
					const last = others.at(-1)!;
					for (const { id, open } of parse(last)) if (open) await act(async () => api.answer(id));
					expect(text()).toBe(shown(last));
					expect(container.textContent).toBe(shown(last));
					await act(async () => api.setRows(parse(first)));
					expect(text()).toBe(shown(first));
					await stop();
				});
			});

			it('shows its data when that arrives in the update in which the next row leaves', async () => {
				const api = await start(source, place, 'tea milk salt', { extension, dev, hydrate: false });
				await act(async () => api.setRows(parse('tea* milk salt')));
				const salt = [...container.querySelectorAll('h2, i')].at(-1);
				expect(salt?.textContent).toBe('salt');
				await act(async () => {
					api.setRows(parse('tea* salt'));
					api.answer('tea');
				});
				expect(text()).toBe(shown('tea* salt'));
				expect([...container.querySelectorAll('h2, i')].at(-1)).toBe(salt);
			});
		});
	});
});
