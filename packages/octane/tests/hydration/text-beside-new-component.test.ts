// A plain element among a component's children, in a page from the server, in
// which a component appears next to text and elements that are already there.
import { afterEach, describe, expect, it } from 'vitest';
import * as ServerRT from 'octane/server';
import { act, createRoot, hydrateRoot, type Root } from '../../src/index.js';
import { loadCompiledFixtureSource } from '../_server-fixture.js';

interface Props {
	name: string;
	n: number;
	on: boolean;
}

interface Api {
	/** What the waiting component reads arrives. */
	answer: () => void;
}

const before: Props = { name: 'Ann', n: 7, on: false };
const after: Props = { ...before, on: true };

const source = (page: string) => `import { createElement, Suspense, use, useState } from 'octane';
export const api = {}; let gift;
const load = () => (gift ??= new Promise((resolve) => (api.answer = () => resolve('gift'))));
function Badge() { const [text] = useState('new'); return <b>{text}</b>; }
function Gift() { return <b>{use(load())}</b>; }
function Card({ children }) { return <section>{children}</section>; }
export function App({ name, n, on }) { return <main>${page}</main>; }`;

const inCard = (children: string) => `<Card><p>${children}</p></Card>`;

/** What stands in the paragraph, and the page before and after the component appears. */
const pages: [name: string, page: string, closed: string, open: string][] = [
	[
		'two texts, and the component after them',
		inCard('Hello {name}{on && <Badge />}'),
		'Hello Ann',
		'Hello Ann<b>new</b>',
	],
	[
		'three texts, one of them a number',
		inCard('Hello {name}{n}{on && <Badge />}'),
		'Hello Ann7',
		'Hello Ann7<b>new</b>',
	],
	[
		'the component before the texts',
		inCard('{on && <Badge />}Hello {name}'),
		'Hello Ann',
		'<b>new</b>Hello Ann',
	],
	[
		'the component between the texts',
		inCard('Hello {on && <Badge />}{name}{n}'),
		'Hello Ann7',
		'Hello <b>new</b>Ann7',
	],
	[
		'an empty text between two others',
		inCard("Hello {''}{name}{on && <Badge />}"),
		'Hello Ann',
		'Hello Ann<b>new</b>',
	],
	[
		'elements around the texts',
		inCard('<i>1</i>{name}{n}<input title="q" />{on && <Badge />}'),
		'<i>1</i>Ann7<input title="q">',
		'<i>1</i>Ann7<input title="q"><b>new</b>',
	],
	[
		'a list beside the texts',
		inCard("{['x', 'y'].map((x) => <s key={x}>{x}</s>)}{name}{n}{on && <Badge />}"),
		'<s>x</s><s>y</s>Ann7',
		'<s>x</s><s>y</s>Ann7<b>new</b>',
	],
	[
		'the component in an element',
		inCard('Hello {name}{on && <u><Badge /></u>}'),
		'Hello Ann',
		'Hello Ann<u><b>new</b></u>',
	],
	[
		'children passed to createElement',
		"<Card>{createElement('p', null, 'Hello ', name, n, on && <Badge />)}</Card>",
		'Hello Ann7',
		'Hello Ann7<b>new</b>',
	],
];

/** The nodes taken out of an element from now on, also those put back in. */
function watch(element: Element) {
	const records: MutationRecord[] = [];
	const observer = new MutationObserver((delivered) => void records.push(...delivered));
	observer.observe(element, { childList: true, subtree: true });
	return () =>
		[...records, ...observer.takeRecords()].flatMap((record) => [...record.removedNodes]);
}

const content = (element: Element) => [...element.childNodes].filter((n) => n.nodeType !== 8);

describe.each([['development'], ['production']])(
	'a component that appears beside text from the server (%s)',
	(mode) => {
		let root: Root | undefined;
		let host: HTMLElement;
		const errors: unknown[] = [];

		async function start(page: string, hydrated: boolean) {
			const options = {
				id: `/virtual/beside-text-${page.length}.tsx`,
				dev: mode === 'development',
			};
			const client = loadCompiledFixtureSource<{ App: any; api: Api }>(source(page), {
				...options,
				mode: 'client',
			});
			host = document.createElement('div');
			document.body.append(host);
			const onRecoverableError = (error: unknown) => void errors.push(error);
			if (hydrated) {
				const server = loadCompiledFixtureSource<{ App: any }>(source(page), {
					...options,
					mode: 'server',
				});
				host.innerHTML = ServerRT.renderToString(server.App, before).html;
				await act(async () => {
					root = hydrateRoot(host, client.App, before, { onRecoverableError });
				});
			} else {
				await act(async () => {
					root = createRoot(host, { onRecoverableError });
					root.render(client.App, before);
				});
			}
			return {
				paragraph: host.querySelector('p, ul')!,
				html: () => host.querySelector('p, ul')!.innerHTML.replace(/<!--.*?-->/g, ''),
				async show(props: Props) {
					await act(async () => root!.render(client.App, props));
				},
				api: client.api,
			};
		}

		afterEach(async () => {
			await act(async () => root?.unmount());
			root = undefined;
			host.remove();
			expect(errors.splice(0)).toEqual([]);
		});

		describe.each([
			['from the server', true],
			['rendered in the browser', false],
		])('in a page %s', (_, hydrated) => {
			it.each(pages)('%s', async (_name, page, closed, open) => {
				const { paragraph, html, show } = await start(page, hydrated);
				expect(html()).toBe(closed);
				const old = content(paragraph);
				const taken = watch(paragraph);

				await show(after);
				expect(html()).toBe(open);
				// The old nodes are still the same ones, and none was taken out.
				expect(content(paragraph).filter((node) => old.includes(node))).toEqual(old);
				expect(taken().filter((node) => old.includes(node as ChildNode))).toEqual([]);

				await show(before);
				expect(html()).toBe(closed);
			});

			it('changes a text as the component appears', async () => {
				const page = inCard('Hello {name}{n}{on && <Badge />}');
				const { paragraph, html, show } = await start(page, hydrated);
				const old = content(paragraph);
				await show({ name: 'Bo', n: 8, on: true });
				expect(html()).toBe('Hello Bo8<b>new</b>');
				expect(content(paragraph).slice(0, 3)).toEqual(old);
				await show({ name: 'Cy', n: 9, on: true });
				expect(html()).toBe('Hello Cy9<b>new</b>');
			});

			it('keeps the page while the component waits for data', async () => {
				const page = `<Suspense fallback={<em>loading</em>}>${inCard('Hello {name}{on && <Gift />}')}</Suspense>`;
				const { paragraph, html, show, api } = await start(page, hydrated);
				const old = content(paragraph);
				await show(after);
				expect(html()).toBe('Hello Ann');
				expect(host.querySelector('em')).not.toBe(null);
				await act(async () => api.answer());
				expect(html()).toBe('Hello Ann<b>gift</b>');
				expect(host.querySelector('em')).toBe(null);
				expect(content(paragraph).slice(0, 2)).toEqual(old);
			});

			it('leaves the rows beside an opening one in the document', async () => {
				const page = `<Card><ul>
	<li key="a"><iframe title="before" /></li>
	{on ? <Badge key="b" /> : <li key="b">closed</li>}
	<li key="c"><iframe title="after" /></li>
</ul></Card>`;
				const { paragraph, show } = await start(page, hydrated);
				const rows = [...paragraph.children];
				const taken = watch(paragraph);
				await show(after);
				expect([...paragraph.children].map((row) => row.localName)).toEqual(['li', 'b', 'li']);
				expect(paragraph.children[0]).toBe(rows[0]);
				expect(paragraph.children[2]).toBe(rows[2]);
				// Of the old rows, only the closed one is taken out, and only once.
				expect(taken().filter((node) => rows.includes(node as Element))).toEqual([rows[1]]);
			});
		});

		it('doubles nothing when a script has removed an element', async () => {
			const page = inCard('Hello {name}<i>{n}</i>{name}<u>{n}</u>{on && <Badge />}');
			const { paragraph, html, show } = await start(page, true);
			paragraph.querySelector('i')!.remove();
			await show(after);
			expect(html()).toBe('Hello Ann<i>7</i>Ann<u>7</u><b>new</b>');
		});

		it.each([
			['in front', 'prepend', '<mark></mark>Hello Ann<b>new</b>'],
			['at the end', 'append', 'Hello Ann<b>new</b><mark></mark>'],
		] as const)('leaves an element that a script added %s', async (_, add, open) => {
			const page = inCard('Hello {name}{on && <Badge />}');
			const { paragraph, html, show } = await start(page, true);
			const mark = document.createElement('mark');
			paragraph[add](mark);
			const taken = watch(paragraph);
			await show(after);
			expect(html()).toBe(open);
			expect(taken()).not.toContain(mark);
		});
	},
);
