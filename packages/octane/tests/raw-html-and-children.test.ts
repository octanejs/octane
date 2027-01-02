// An element that shows raw HTML at one time and children at another, such as a
// preview that turns into an editor.
import { afterEach, describe, expect, it } from 'vitest';
import * as ServerRT from 'octane/server';
import {
	act,
	createRoot,
	flushSync,
	hydrateRoot,
	startTransition,
	type Root,
} from '../src/index.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

interface State {
	raw: boolean;
	html: string;
	n: number;
}

interface Api {
	set: (next: Partial<State>) => void;
	/** The data of the waiting component arrives. */
	answer: () => void;
	/** What other code does after the element has rendered and before the commit. */
	library: () => void;
	log: string[];
}

const HTML = 'dangerouslySetInnerHTML={{ __html: s.html }}';

/** The ways to write the switch. `$` stands for the children. */
const forms: Record<string, string> = {
	'two elements': `{s.raw ? <div id="el" ${HTML} /> : <div id="el">$</div>}`,
	'an early return': '<Pane s={s} />',
	createElement:
		"{s.raw ? createElement('div', { id: 'el', dangerouslySetInnerHTML: { __html: s.html } }) : createElement('div', { id: 'el' }, <>$</>)}",
	'a list row': `<ul>{['a'].map((id) => s.raw ? <li id="el" key={id} ${HTML} /> : <li id="el" key={id}>$</li>)}</ul>`,
	'a list row without a key': `<ul>{['a', 'b'].map((id) => s.raw && id === 'a' ? <li id="el" ${HTML} /> : id === 'a' ? <li id="el">$</li> : <li>b</li>)}</ul>`,
	'children of a component': `<Card>{s.raw ? <div id="el" ${HTML} /> : <div id="el">$</div>}</Card>`,
	'one prop': `<div id="el" dangerouslySetInnerHTML={s.raw ? { __html: s.html } : undefined}>{s.raw ? null : <>$</>}</div>`,
	'spread props': `<div id="el" {...(s.raw ? { dangerouslySetInnerHTML: { __html: s.html } } : { children: <>$</> })} />`,
	'a tag from a variable': `{s.raw ? <Tag id="el" ${HTML} /> : <Tag id="el">$</Tag>}`,
	'a tag from a variable with children passed on': '<Box s={s}>$</Box>',
	'a tag from a variable with children from a template': '<BoxFrom s={s} />',
};

/** What the element shows when it has children. */
const children: Record<string, { source: string; page: string; editors: number }> = {
	'a component': { source: '<Editor />', page: '<input title="editor">', editors: 1 },
	'text and a component': {
		source: 'Edit: <Editor />',
		page: 'Edit: <input title="editor">',
		editors: 1,
	},
	'a component in an element': {
		source: '<p><Editor /></p>',
		page: '<p><input title="editor"></p>',
		editors: 1,
	},
	'a list of components': {
		source: '{[1, 2].map((id) => <Editor key={id} />)}',
		page: '<input title="editor"><input title="editor">',
		editors: 2,
	},
	text: { source: 'plain', page: 'plain', editors: 0 },
	elements: { source: '<i>1</i><i>2</i>', page: '<i>1</i><i>2</i>', editors: 0 },
};

const source = (form: string, kids: string, first: State) =>
	`import { createElement, Suspense, use, useEffect, useLayoutEffect, useRef, useState } from 'octane';
export const api = { log: [], library: () => {} }; let data; const Tag = 'div';
const load = () => (data ??= new Promise((resolve) => (api.answer = () => resolve('data'))));
function Editor() {
	const input = useRef(null);
	useLayoutEffect(() => { const element = input.current; return () => void api.log.push(element.isConnected ? 'leaves' : 'was gone'); }, []);
	useEffect(() => { api.log.push('mounted'); return () => void api.log.push('unmounted'); }, []);
	return <input title="editor" ref={input} />;
}
function Slow() { return <b>{use(load())}</b>; }
function Library() { api.library(); return null; }
function Card({ children }) { return <section>{children}</section>; }
function Box({ s, children }) @{ <Tag id="el" {...(s.raw ? { dangerouslySetInnerHTML: { __html: s.html } } : { children })} /> }
function BoxFrom({ s }) @{ <Box s={s}>${kids}</Box> }
function Pane({ s }) { if (s.raw) return <div id="el" ${HTML} />; return <div id="el">${kids}</div>; }
export function App() {
	const [s, set] = useState(${JSON.stringify(first)});
	api.set = (next) => set((old) => ({ ...old, ...next }));
	return <main><Suspense fallback={<em>loading</em>}>${form.replace('$', () => kids)}<u>{s.n}</u><Library n={s} /></Suspense></main>;
}`;

describe.each([['development'], ['production']])('raw HTML and children (%s)', (mode) => {
	let root: Root | undefined;
	let host: HTMLElement;
	let api: Api;

	async function start(form: string, kids: string, raw: boolean, hydrated = false) {
		const text = source(form, kids, { raw, html: '<b>raw</b>', n: 1 });
		const options = { id: `/virtual/raw-${text.length}.tsrx`, dev: mode === 'development' };
		const client = loadCompiledFixtureSource<{ App: any; api: Api }>(text, {
			...options,
			mode: 'client',
		});
		api = client.api;
		host = document.createElement('div');
		document.body.append(host);
		if (hydrated) {
			const server = loadCompiledFixtureSource<{ App: any }>(text, { ...options, mode: 'server' });
			host.innerHTML = ServerRT.renderToString(server.App).html;
			await act(async () => {
				root = hydrateRoot(host, client.App, undefined, {
					onRecoverableError(error) {
						throw error;
					},
				});
			});
		} else {
			root = createRoot(host);
			await act(async () => root!.render(client.App));
		}
	}

	const element = () => host.querySelector('#el')!;
	const shown = () => element().innerHTML.replace(/<!--.*?-->/g, '');
	const set = (next: Partial<State>) => act(async () => flushSync(() => api.set(next)));
	const log = () => api.log.splice(0);
	const times = (count: number, ...entries: string[]) =>
		entries.flatMap((entry) => Array.from({ length: count }, () => entry));

	afterEach(async () => {
		await act(async () => root?.unmount());
		root = undefined;
		host.remove();
	});

	describe.each(Object.entries(forms))('written as %s', (way, form) => {
		for (const [name, kids] of Object.entries(children))
			for (const hydrated of [false, true])
				for (const raw of [true, false])
					it(`${name}, starts with ${raw ? 'raw HTML' : 'children'}${hydrated ? ', hydrated' : ''}`, async () => {
						await start(form, kids.source, raw, hydrated);
						const same = element();
						expect(shown()).toBe(raw ? '<b>raw</b>' : kids.page);
						expect(log()).toEqual(raw ? [] : times(kids.editors, 'mounted'));
						for (const next of [!raw, raw, !raw]) {
							await set({ raw: next });
							expect(shown()).toBe(next ? '<b>raw</b>' : kids.page);
							// The children leave while they are still in the document.
							expect(log()).toEqual(
								next ? times(kids.editors, 'leaves', 'unmounted') : times(kids.editors, 'mounted'),
							);
							// Octane builds a new element for another `return`, also without raw HTML.
							if (way !== 'an early return') expect(element()).toBe(same);
						}
					});

		it('keeps the raw nodes until the HTML changes', async () => {
			await start(form, '<Editor />', true);
			const node = element().firstChild;
			await set({ n: 2 });
			await set({ html: '<b>raw</b>' });
			expect(element().firstChild).toBe(node);
			await set({ html: '<i>other</i>' });
			expect(shown()).toBe('<i>other</i>');
			await set({ raw: false });
			expect(shown()).toBe('<input title="editor">');
		});

		it('keeps typed text and the focus as something else in it changes', async () => {
			await start(form, '<Editor /><i>{s.n}</i>', true);
			await set({ raw: false });
			const input = element().querySelector('input')!;
			input.value = 'typed';
			input.focus();
			await set({ n: 2 });
			expect(shown()).toBe('<input title="editor"><i>2</i>');
			expect(element().querySelector('input')).toBe(input);
			expect(input.value).toBe('typed');
			expect(document.activeElement).toBe(input);
		});

		for (const [name, kids] of Object.entries(children))
			it(`${name}, as other code adds and moves nodes before the commit`, async () => {
				await start(form, kids.source, true);
				const dialog = document.createElement('dialog');
				const el = element();
				const node = el.firstChild!;
				api.library = () => {
					dialog.append(node);
					el.append(document.createElement('hr'));
				};
				await set({ raw: false });
				expect(shown()).toBe(kids.page);
				expect(node.parentNode).toBe(dialog);
			});

		for (const [name, kids] of Object.entries(children))
			it(`${name}, as one render goes to raw HTML and back`, async () => {
				await start(form, kids.source, false);
				api.library = () => {
					api.library = () => {};
					api.set({ raw: false });
				};
				await set({ raw: true });
				expect(shown()).toBe(kids.page);
				await set({ n: 2 });
				expect(shown()).toBe(kids.page);
				await set({ raw: true });
				expect(shown()).toBe('<b>raw</b>');
			});

		it('takes the raw HTML back while the children wait', async () => {
			await start(form, '<Editor /><Slow />', true);
			for (const html of ['<b>raw</b>', '<b>other</b>']) {
				await set({ raw: false });
				expect(host.querySelector('em')!.textContent).toBe('loading');
				await set({ raw: true, html });
				expect(host.querySelector('em')).toBe(null);
				expect(shown()).toBe(html);
			}
			expect(log()).toEqual([]);
			await set({ raw: false });
			await set({ n: 2 });
			await act(async () => api.answer());
			expect(shown()).toBe('<input title="editor"><b>data</b>');
			expect(log()).toEqual(['mounted']);
			await set({ raw: true });
			expect(shown()).toBe('<b>other</b>');
			expect(log()).toEqual(['leaves', 'unmounted']);
		});

		it('leaves the page alone in a transition that is dropped', async () => {
			await start(form, '<Editor /><Slow />', true);
			const node = element().firstChild;
			await act(async () => startTransition(() => api.set({ raw: false })));
			expect(shown()).toBe('<b>raw</b>');
			expect(element().firstChild).toBe(node);
			await set({ raw: true, n: 2 });
			await act(async () => api.answer());
			expect(shown()).toBe('<b>raw</b>');
			expect(element().firstChild).toBe(node);
			expect(log()).toEqual([]);
			await set({ raw: false });
			expect(shown()).toBe('<input title="editor"><b>data</b>');
			expect(log()).toEqual(['mounted']);
		});
	});
});
