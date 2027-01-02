// A keyed list whose `@empty` part waits for data on its first render. It goes
// away as a whole when the list gets rows again, whenever the data arrives.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createRoot, hydrateRoot, startTransition, type Root } from '../src/index.js';
import { renderToString } from '../src/server/index.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

interface Api {
	/** The ids of the rows, and the question that the `@empty` part asks. */
	render: (ids: string, question?: string) => void;
	/** The data that was asked for so far arrives. */
	answer: () => void;
	/** Render on the server, where all data is there. */
	server?: boolean;
}

const contents: Record<string, string> = {
	'a component': '<Hint id={question} />',
	'an element around a component': '<p><Hint id={question} /></p>',
	'an element before a component': '<><u>none</u><Hint id={question} /></>',
	'an element after a component': '<><Hint id={question} /><u>none</u></>',
	'two components': '<><Hint id={question} /><Hint id={question + "2"} /></>',
	'a component that waits twice': '<><u>none</u><Hint id={question} more /></>',
	'an @if': '@if (question !== "") { <Hint id={question} /> }',
	'an element and an @if': '<><u>none</u>@if (question !== "") { <Hint id={question} /> }</>',
	'a list': '@for (const id of [question, question + "2"]; key id) { <Hint id={id} /> }',
};

const places: Record<string, (list: string) => string> = {
	'between elements': (list) => `<ul><li>first</li>${list}<li>last</li></ul>`,
	'in a @try': (list) => `<ul>@try { ${list} } @pending { <em>loading</em> }</ul>`,
	'in the rows of a list': (list) =>
		`<div>@for (const part of ["x", "y"]; key part) { <ul>${list}</ul> }</div>`,
	'beside another list': (list) => `<ul>${list}${list}</ul>`,
};

/** `''` renders no rows, `'?'` asks another question, `'!'` is the data arriving. */
const plans: [name: string, ...steps: string[]][] = [
	['a row after the data', '', '!', 'a'],
	['a row before the data', '', 'a', '!'],
	['rows, and none again before the data', '', 'a', '', '!', 'a'],
	['none again after the data', '', '!', 'a', '', '!', 'b'],
	['another question while it waits', '', '?', '!', 'a'],
	['another question after the data', '', '!', '?', '!', 'a'],
	['no rows at the end', '', 'a', '!', ''],
];

describe('a list whose @empty part waits for data', () => {
	let root: Root | undefined;
	let host: HTMLElement;

	const close = () => {
		vi.restoreAllMocks();
		root?.unmount();
		root = undefined;
		host?.remove();
	};
	afterEach(close);

	const source = (content: string, place: (list: string) => string, first: string) =>
		`import { Suspense, use, useState } from 'octane';
export const api = {}; const data = {}; let asked = [];
const load = (id) => { if (data[id] === undefined) { data[id] = Promise.withResolvers(); asked.push(id); } return data[id].promise; };
const read = (id) => (api.server ? '(' + id + ')' : use(load(id)));
api.answer = () => { for (const id of asked.splice(0)) data[id].resolve('(' + id + ')'); };
function Hint({ id, more }) { const value = read(id); const second = more ? read(id + '3') : ''; return <b>{value + second}</b>; }
function List({ ids, question }) @{ ${place(`@for (const id of ids; key id) { <li>{id}</li> } @empty { ${content} }`)} }
export function App() {
	const [page, setPage] = useState({ ids: '${first}', question: 'q' });
	api.render = (ids, question) => setPage((old) => ({ ids, question: question ?? old.question }));
	return <main><Suspense fallback={<em>loading</em>}><List ids={[...page.ids]} question={page.question} /></Suspense></main>;
}`;
	const load = (src: string, mode: 'client' | 'server', dev: boolean) =>
		loadCompiledFixtureSource<{ App: any; api: Api }>(src, {
			id: '/virtual/list-empty-waits.tsrx',
			mode,
			compileOptions: { dev },
		});

	async function open(src: string, dev: boolean, html?: string) {
		const { App, api } = load(src, 'client', dev);
		host = document.createElement('div');
		document.body.append(host);
		if (html === undefined) {
			root = createRoot(host);
			await act(async () => root!.render(App));
		} else {
			host.innerHTML = html;
			await act(async () => {
				root = hydrateRoot(host, App);
			});
		}
		return api;
	}
	const shown = () =>
		host
			.querySelector('main')!
			.innerHTML.replace(/<!--.*?-->/g, '')
			.replaceAll(' style=""', '');

	/** All data arrives, also what is only asked for once the first is there. */
	async function answerAll(api: Api) {
		for (let i = 0; i < 4; i++) await act(async () => api.answer());
	}
	async function play(api: Api, steps: string[], transition: boolean) {
		let ids = 'a';
		let question = 'q';
		for (const step of steps) {
			if (step === '!') {
				await answerAll(api);
				continue;
			}
			if (step === '?') question += 'r';
			else ids = step;
			const render = () => api.render(ids, question);
			await act(async () => (transition ? startTransition(render) : render()));
		}
		await answerAll(api);
		return [ids, question] as const;
	}
	/** The page that shows these rows from the start. */
	async function freshPage(
		content: string,
		place: (list: string) => string,
		last: readonly [string, string],
	) {
		const api = await open(source(content, place, last[0]), true);
		await act(async () => api.render(...last));
		await answerAll(api);
		const page = shown();
		close();
		return page;
	}
	async function check(
		content: string,
		place: string,
		steps: string[],
		transition: boolean,
		dev: boolean,
	) {
		const api = await open(source(contents[content], places[place], 'a'), dev);
		const last = await play(api, steps, transition);
		const page = shown();
		close();
		expect(page).toBe(await freshPage(contents[content], places[place], last));
		expect(page).toContain(last[0] === '' ? `(${last[1]})` : `<li>${last[0]}</li>`);
	}

	describe.each(Object.keys(contents))('%s', (content) => {
		it.each(plans)('%s', (_name, ...steps) =>
			check(content, 'between elements', steps, false, true),
		);
	});

	describe.each(Object.keys(places).slice(1))('%s', (place) => {
		it.each(plans)('%s', (_name, ...steps) =>
			check('an element before a component', place, steps, false, true),
		);
	});

	it.each(plans)('in a transition: %s', (_name, ...steps) =>
		check('an element before a component', 'in a @try', steps, true, true),
	);

	it.each(plans)('in a production build: %s', (_name, ...steps) =>
		check('an element before a component', 'between elements', steps, false, false),
	);

	it.each(['a component', 'an element before a component', 'an element and an @if'])(
		'after hydrating a page without rows: %s',
		async (content) => {
			const src = source(contents[content], places['between elements'], '');
			const server = load(src, 'server', true);
			server.api.server = true;
			const { html } = renderToString(server.App);
			expect(html).toContain('(q)');
			const api = await open(src, true, html);
			const last = await play(api, ['!', 'a', '?', '', '!', 'b'], false);
			const page = shown();
			close();
			expect(page).toBe(await freshPage(contents[content], places['between elements'], last));
		},
	);

	// The list renders hidden, beside a component that waits, and its time slice
	// ends inside the `@empty` part.
	it('when a slice ends inside it', async () => {
		const place = (list: string) => `<ul>${list}<Hint id={question + "4"} /></ul>`;
		const content = contents['an element before a component'];
		const expected = await freshPage(content, place, ['a', 'qr']);
		for (let look = 0, ended = true; ended; look++) {
			const api = await open(source(content, place, 'a'), true);
			await answerAll(api);
			await act(async () => api.render('a', 'qr'));
			expect(shown()).toContain('loading');
			let now = performance.now();
			let left = look;
			vi.spyOn(performance, 'now').mockImplementation(() => (left-- === 0 ? (now += 50) : now));
			await act(async () => startTransition(() => api.render('')));
			ended = left < 0;
			await act(async () => startTransition(() => api.render('a')));
			await answerAll(api);
			expect(shown(), `slice ended at look ${look}`).toBe(expected);
			close();
		}
	});
});
