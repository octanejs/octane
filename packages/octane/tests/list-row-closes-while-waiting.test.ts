// A list of plain elements in which a row opens into something that waits for
// data, and changes back before the data is there.
import { afterEach, describe, expect, it } from 'vitest';
import * as ServerRT from 'octane/server';
import { act, createRoot, hydrateRoot, startTransition, type Root } from '../src/index.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

interface Api {
	setRows: (rows: { id: string; open: boolean; empty: boolean }[]) => void;
	/** The price of a row arrives. */
	answer: (id: string) => void;
	log: string[];
}

/** An open row, and what it shows once its price is there. */
const open: Record<string, { source: string; page: string }> = {
	'a component': { source: '<Price key={row.id} id={row.id} />', page: '<b>$</b>' },
	'another element': {
		source: '<p key={row.id}><Price id={row.id} /></p>',
		page: '<p><b>$</b></p>',
	},
	'several elements': {
		source: '<Fragment key={row.id}><s>-</s><Price id={row.id} /></Fragment>',
		page: '<s>-</s><b>$</b>',
	},
};

const closed: Record<string, { source: string; page: string }> = {
	text: { source: '<i key={row.id}>{row.id}</i>', page: '<i>@</i>' },
	input: { source: '<input key={row.id} title={row.id} />', page: '<input title="@">' },
};

const lists: Record<string, { source: (row: string) => string; before: string }> = {
	'keyed rows': { source: (row) => `<div>{rows.map((row) => ${row})}</div>`, before: '' },
	'rows after another element': {
		source: (row) => `<div><h2>Prices</h2>{rows.map((row) => ${row})}</div>`,
		before: '<h2>Prices</h2>',
	},
	'rows without keys': {
		source: (row) => `<div>{rows.map((row) => ${row.replaceAll(' key={row.id}', '')})}</div>`,
		before: '',
	},
};

/** The steps of a scene. `*` marks an open row, `-` an empty one, `!` the arrival of a price. */
const scenes: [name: string, ...steps: string[]][] = [
	['closes', 'a b* c', 'a b c', '!b'],
	['closes, and opens again', 'a b* c', 'a b c', 'a b* c', '!b'],
	['closes after its price arrived', 'a b* c', '!b', 'a b c'],
	['closes while another one waits', 'a* b* c', 'a b* c', 'a b c'],
	['closes as another one opens', 'a* b c', 'a b c*', '!c', 'a b c'],
	['closes as the order turns around', 'a b* c', 'c b a', '!b'],
	['closes as a row is added', 'a b* c', 'd a b c', '!b'],
	['closes as another row leaves', 'a b* c', 'b c', '!b'],
	['leaves', 'a b* c', 'a c', '!b', 'a b c'],
	['leaves with all others', 'a b* c', '', 'a b c'],
];

const parse = (step: string) =>
	step
		.split(' ')
		.filter(Boolean)
		.map((row) => ({ id: row[0], open: row.endsWith('*'), empty: row.endsWith('-') }));

const source = (list: string) => `import { Fragment, Suspense, use, useState } from 'octane';
export const api = { log: [] }; const prices = {};
const load = (id) => (prices[id] ??= Promise.withResolvers()).promise;
api.answer = (id) => { load(id); prices[id].resolve('$' + id); };
const ref = (row) => (element) => { api.log.push((element ? '+' : '-') + row); }; const refs = { a: ref('a'), b: ref('b') };
function Price({ id }) { const price = use(load(id)); return <b>{price}</b>; }
export function App() {
	const [rows, setRows] = useState([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
	api.setRows = setRows;
	return <main><Suspense fallback={<em>loading</em>}>${list}</Suspense></main>;
}`;

describe('a row of plain elements that waits for data and changes back', () => {
	let root: Root | undefined;
	let host: HTMLElement;
	let api: Api;

	async function start(list: string, hydrated = false) {
		const name = { id: `/virtual/row-closes-${list.length}.tsx`, dev: false };
		const client = loadCompiledFixtureSource<{ App: any; api: Api }>(source(list), {
			...name,
			mode: 'client',
		});
		api = client.api;
		host = document.createElement('div');
		document.body.append(host);
		if (hydrated) {
			const server = loadCompiledFixtureSource<{ App: any }>(source(list), {
				...name,
				mode: 'server',
			});
			host.innerHTML = ServerRT.renderToString(server.App).html;
			await act(async () => {
				root = hydrateRoot(host, client.App);
			});
		} else {
			root = createRoot(host);
			await act(async () => root!.render(client.App));
		}
	}

	const step = (text: string) =>
		act(async () => (text[0] === '!' ? api.answer(text[1]) : api.setRows(parse(text))));

	/** The page as a reader sees it. */
	const shown = () => {
		const page = host.cloneNode(true) as HTMLElement;
		for (const element of page.querySelectorAll<HTMLElement>('[style]'))
			if (element.style.display === 'none') element.remove();
		return page.innerHTML.replace(/<!--.*?-->/g, '').replace(/^<main>|<\/main>$/g, '');
	};

	/** Whether the page still holds these very elements, in this order. */
	const sameElements = (selector: string, elements: Element[]) => {
		const now = [...host.querySelectorAll(selector)];
		return now.length === elements.length && now.every((element, i) => element === elements[i]);
	};

	afterEach(() => {
		root?.unmount();
		root = undefined;
		host.remove();
	});

	for (const [openName, opened] of Object.entries(open))
		for (const [closedName, plain] of Object.entries(closed))
			for (const [listName, list] of Object.entries(lists))
				for (const hydrated of [false, true])
					it.each(scenes)(
						`${openName}, was ${closedName}, in ${listName}${hydrated ? ', hydrated' : ''}: %s`,
						async (_name, ...steps) => {
							await start(list.source(`row.open ? ${opened.source} : ${plain.source}`), hydrated);
							const arrived = new Set<string>();
							let rows = parse('a b c');
							for (const text of steps) {
								await step(text);
								if (text[0] === '!') arrived.add(text[1]);
								else rows = parse(text);
								const waits = rows.some((row) => row.open && !arrived.has(row.id));
								const content = rows
									.map((row) =>
										row.open
											? opened.page.replace('$', '$$' + row.id)
											: plain.page.replace('@', row.id),
									)
									.join('');
								expect(shown(), text).toBe(
									waits ? '<em>loading</em>' : `<div>${list.before}${content}</div>`,
								);
							}
						},
					);

	describe.each(['false', 'true', 'null', 'undefined', "''"])(
		'a row of text that turns into %s',
		(empty) => {
			it.each([
				['comes back while another one waits', 'a- b* c', 'a b* c', '!b'],
				['comes back as the other one closes', 'a- b* c', 'a b c', '!b'],
				['stays empty', 'a- b* c', '!b', 'a b c'],
				['was empty, and is again', 'a- b c', 'a b* c', 'a- b c', 'a b c', '!b'],
				['moves', 'c a- b*', 'c a b', '!b'],
			])('%s', async (_name, ...steps) => {
				await start(
					`<div>{rows.map((row) => row.open ? <Price key={row.id} id={row.id} /> : row.empty ? ${empty} : row.id)}</div>`,
				);
				let rows = parse('a b c');
				let arrived = false;
				for (const text of steps) {
					await step(text);
					if (text[0] === '!') arrived = true;
					else rows = parse(text);
					const content = rows
						.map((row) => (row.open ? `<b>$${row.id}</b>` : row.empty ? '' : row.id))
						.join('');
					expect(shown(), text).toBe(
						!arrived && rows.some((row) => row.open) ? '<em>loading</em>' : `<div>${content}</div>`,
					);
				}
			});
		},
	);

	it('keeps the element of the row, with what was typed', async () => {
		await start(
			'<div>{rows.map((row) => row.open ? <Price key={row.id} id={row.id} /> : <input key={row.id} />)}</div>',
		);
		const inputs = [...host.querySelectorAll('input')];
		inputs.forEach((input, index) => (input.value = `typed ${index}`));
		await step('a b* c');
		expect(shown()).toBe('<em>loading</em>');
		await step('a b c');
		expect(sameElements('input', inputs)).toBe(true);
		expect(inputs.map((input) => input.value)).toEqual(['typed 0', 'typed 1', 'typed 2']);
	});

	it('keeps an element of the same kind as it was', async () => {
		await start(
			`<div>{rows.map((row) => row.open
				? <button key={row.id} class="open" title="open" onClick={() => api.log.push('open')}><Price id={row.id} /></button>
				: <button key={row.id} class="closed" data-row={row.id} onClick={() => api.log.push('closed ' + row.id)}>{row.id}</button>)}</div>`,
		);
		const page = shown();
		const button = host.querySelectorAll('button')[1];
		await step('a b* c');
		await step('a b c');
		expect(shown()).toBe(page);
		expect(host.querySelectorAll('button')[1]).toBe(button);
		button.click();
		expect(api.log).toEqual(['closed b']);
		await step('a b* c');
		await step('!b');
		expect(host.querySelectorAll('button')[1]).toBe(button);
		expect(button.outerHTML.replace(/<!--.*?-->/g, '')).toBe(
			'<button class="open" title="open"><b>$b</b></button>',
		);
	});

	it('releases the ref of the old element once the price is there', async () => {
		await start(
			'<div>{rows.map((row) => row.open ? <Price key={row.id} id={row.id} /> : <i key={row.id} ref={refs[row.id]}>{row.id}</i>)}</div>',
		);
		api.log.length = 0;
		await step('a b* c');
		await step('!b');
		expect(shown()).toBe('<div><i>a</i><b>$b</b><i>c</i></div>');
		expect(api.log.filter((entry) => entry === '-b')).toEqual(['-b']);
	});

	it('opens in a transition and changes back before the price is there', async () => {
		await start(
			'<div>{rows.map((row) => row.open ? <Price key={row.id} id={row.id} /> : <i key={row.id}>{row.id}</i>)}</div>',
		);
		const page = shown();
		const elements = [...host.querySelectorAll('i')];
		await act(async () => startTransition(() => api.setRows(parse('a b* c'))));
		expect(shown()).toBe(page);
		await step('a b c');
		expect(shown()).toBe(page);
		expect(sameElements('i', elements)).toBe(true);
		await step('!b');
		expect(shown()).toBe(page);
	});
});
