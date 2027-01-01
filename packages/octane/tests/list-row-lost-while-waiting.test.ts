// Rows that come together: one waits for data, the others are ready. The row
// that waits gives up what it had put into the list, and nothing else.
import { afterEach, describe, expect, it } from 'vitest';
import * as ServerRT from 'octane/server';
import { act, createRoot, hydrateRoot, startTransition, type Root } from '../src/index.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

interface Api {
	setRows: (rows: { id: string; open: boolean }[]) => void;
	/** The price of a row arrives. */
	answer: (id: string) => void;
}

/** What a row shows: its id, or "(id)" once its price is open and there. */
const rows: Record<string, { source: string; directives?: boolean; front?: boolean }> = {
	'chooses what it shows': {
		source: 'function Row({ row }) { return row.open ? <Price id={row.id} /> : <i>{row.id}</i>; }',
	},
	'chooses with @if': {
		source:
			'function Row({ row }) @{ @if (row.open) { <Price id={row.id} /> } @else { <i>{row.id}</i> } }',
		directives: true,
	},
	'waits inside its own element': {
		source:
			'function Row({ row }) { return <li>{row.id}{row.open && <Price id={row.id} />}</li>; }',
		front: true,
	},
	'waits inside its own element, in a block': {
		source: 'function Row({ row }) @{ <li>{row.id}{row.open && <Price id={row.id} />}</li> }',
		directives: true,
		front: true,
	},
	// So many bindings that the compiler stores them another way.
	'has many bindings': {
		source: `function Row({ row }) @{ <li ${Array.from({ length: 18 }, (_, i) => `data-${i}={row.id + ${i}}`).join(' ')}>{row.id}{row.open && <Price id={row.id} />}</li> }`,
		directives: true,
		front: true,
	},
};

const lists: Record<string, { source: string; directives?: boolean }> = {
	'@for': {
		source:
			'function List({ rows }) @{ <>@for (const row of rows; key row.id) { <Row row={row} /> }<p>end</p></> }',
		directives: true,
	},
	'.map() in a block': {
		source:
			'function List({ rows }) @{ <>{rows.map((row) => <Row key={row.id} row={row} />)}<p>end</p></> }',
		directives: true,
	},
	'.map()': {
		source:
			'function List({ rows }) { return <>{rows.map((row) => <Row key={row.id} row={row} />)}<p>end</p></>; }',
	},
};

/** The rows before and after an update. `*` marks a row that is open, so its price is needed. */
const updates: [name: string, before: string, after: string][] = [
	['in front of it', 'salt', 'tea milk* salt'],
	['behind it', 'salt', 'milk* tea salt'],
	['at the end', 'salt', 'salt tea milk*'],
	['on both sides', 'salt', 'tea milk* egg salt'],
	['between two that wait', 'salt', 'tea* egg milk* rice salt'],
	['in place of the old ones', 'salt', 'tea milk*'],
	['in an empty list', '', 'tea milk* salt'],
	['when the page opens', 'tea milk* salt', 'tea milk* salt'],
];

const places = {
	Suspense: '<Suspense fallback="wait"><List rows={rows} /></Suspense>',
	Activity:
		'<Suspense fallback="wait"><Activity mode="visible"><List rows={rows} /></Activity></Suspense>',
};

let container: HTMLElement;
let root: Root | undefined;

const parse = (rows: string) =>
	rows
		.split(' ')
		.filter(Boolean)
		.map((id) => ({ id: id.replace('*', ''), open: id.endsWith('*') }));

async function start(
	components: string,
	place: string,
	rows: string,
	{ extension, dev, hydrate }: { extension: string; dev: boolean; hydrate: boolean },
): Promise<Api> {
	const source = `import { Activity, Suspense, use, useState } from 'octane';
		export const api = {};
		const answers = {};
		const requests = {};
		api.answer = (id) => answers[id]?.('(' + id + ')');
		const load = (id) =>
			(requests[id] ??= new Promise((resolve) => { answers[id] = resolve; }));
		function Price({ id }) { const price = use(load(id)); return <b>{price}</b>; }
		${components}
		export function App() {
			const [rows, setRows] = useState(${JSON.stringify(parse(rows))});
			api.setRows = setRows;
			return <main>${place}</main>;
		}`;
	const load = (mode: 'client' | 'server') =>
		loadCompiledFixtureSource<{ App: any; api: Api }>(source, {
			id: `/virtual/list-row-lost-while-waiting.${extension}`,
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
] as const)('rows that come together, in .%s, dev: %s', (extension, dev) => {
	const usable = <T extends { directives?: boolean }>(all: Record<string, T>) =>
		Object.entries(all).filter(([, { directives }]) => extension === 'tsrx' || !directives);

	describe.each(usable(lists))('%s', (_, list) => {
		describe.each(usable(rows))('whose row %s', (_, row) => {
			const shown = (rows: string) =>
				parse(rows)
					.map(({ id, open }) => (open ? `${row.front ? id : ''}(${id})` : id))
					.join('') + 'end';

			describe.each(Object.entries(places))('in %s', (_, place) => {
				it.each(updates)('keeps the rows %s', async (_, before, after) => {
					for (const hydrate of [false, true]) {
						for (const transition of [false, true]) {
							const api = await start(`${row.source}\n${list.source}`, place, before, {
								extension,
								dev,
								hydrate,
							});
							expect(text()).toBe(before.includes('*') ? 'wait' : shown(before));
							await act(async () => {
								if (transition) startTransition(() => api.setRows(parse(after)));
								else api.setRows(parse(after));
							});
							expect(text()).toBe(transition && !before.includes('*') ? shown(before) : 'wait');
							for (const { id, open } of parse(after))
								if (open) await act(async () => api.answer(id));
							expect(container.textContent).toBe(shown(after));
							expect(text()).toBe(shown(after));
							await act(async () => api.setRows(parse('milk tea')));
							expect(text()).toBe(shown('milk tea'));
							await act(async () => root!.unmount());
							root = undefined;
							expect(container.textContent).toBe('');
							container.remove();
						}
					}
				});
			});
		});
	});
});
