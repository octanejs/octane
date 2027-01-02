// A condition inside a condition, where the inner one waits for data. Nothing but
// components is in the outer one, and the inner condition is its last part.
import { afterEach, describe, expect, it } from 'vitest';
import * as ServerRT from 'octane/server';
import { act, createRoot, hydrateRoot, startTransition, type Root } from '../src/index.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

interface Shown {
	open: boolean;
	more: boolean;
}

interface Api {
	set: (shown: Shown) => void;
	/** The data of a part arrives. */
	answer: (id: string) => void;
}

const parts = '<Data id="a" />@if (more) { <Data id="b" /> }';

/** What is around the parts, and the first part if it isn't the one that waits. */
interface Page {
	body: string;
	directives?: boolean;
	before?: string;
	after?: string;
	first?: string;
}

const pages: Record<string, Page> = {
	'@if': { body: `@{ @if (open) { <>${parts}</> } }`, directives: true },
	'@if in an element with a heading': {
		body: `@{ <section><h1>Title</h1>@if (open) { <>${parts}</> }</section> }`,
		directives: true,
		before: 'Title',
	},
	'@if around a component': { body: '@{ @if (open) { <Parts more={more} /> } }', directives: true },
	'@switch': {
		body: `@{ @switch (open) { @case true: { <>${parts}</> } } }`,
		directives: true,
	},
	'three conditions': {
		body: `@{ @if (open) { @if (open) { <>${parts}</> } } }`,
		directives: true,
	},
	'@if with a first part that does not wait': {
		body: '@{ <>@if (open) { <><Plain />@if (more) { <Data id="b" /> }</> }<i>!</i></> }',
		directives: true,
		first: 'p',
		after: '!',
	},
	'returned JSX': {
		body: '{ return <>{open && <><Data id="a" />{more && <Data id="b" />}</>}</>; }',
	},
};

let container: HTMLElement;
let root: Root | undefined;

async function start(
	{ body, directives }: Page,
	first: Shown,
	{ extension, dev, hydrate }: { extension: string; dev: boolean; hydrate: boolean },
): Promise<Api> {
	const source = `import { Suspense, use, useState } from 'octane';
		export const api = {};
		const answers = {};
		const requests = {};
		const load = (id) =>
			(requests[id] ??= new Promise((resolve) => { answers[id] = resolve; }));
		api.answer = (id) => { load(id); answers[id]('(' + id + ')'); };
		function Data({ id }) { const text = use(load(id)); return <b>{text}</b>; }
		function Plain() { return <b>p</b>; }
		${directives ? `function Parts({ more }) @{ <>${parts}</> }` : ''}
		function Page({ open, more }) ${body}
		export function App() {
			const [shown, set] = useState(${JSON.stringify(first)});
			api.set = set;
			return <main><Suspense fallback="wait"><Page {...shown} /></Suspense></main>;
		}`;
	const load = (mode: 'client' | 'server') =>
		loadCompiledFixtureSource<{ App: any; api: Api }>(source, {
			id: `/virtual/nested-branch-second-part-waits.${extension}`,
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
] as const)('two nested conditions that wait, in .%s, dev: %s', (extension, dev) => {
	describe.each(
		Object.entries(pages).filter(([, page]) => extension === 'tsrx' || !page.directives),
	)('%s', (_, page) => {
		const { before = '', after = '', first = '(a)' } = page;
		const shown = ({ open, more }: Shown) =>
			before + (open ? first + (more ? '(b)' : '') : '') + after;
		const both = { open: true, more: true };

		describe.each([
			['mounted', false],
			['hydrated', true],
		])('%s', (_, hydrate) => {
			describe.each([
				['the first part comes first', 'a', 'b'],
				['the second part comes first', 'b', 'a'],
			])('%s', (_, one, other) => {
				/** Nothing else waits once the first data is there. */
				const ready = page.first !== undefined && one === 'b';

				/** Both parts are there, and the inner condition and the outer one go off and on. */
				const showsBoth = async (api: Api) => {
					expect(text()).toBe(shown(both));
					for (const next of [
						{ open: true, more: false },
						both,
						{ open: false, more: true },
						both,
					]) {
						await act(async () => api.set(next));
						expect(text()).toBe(shown(next));
						expect(container.textContent).toBe(shown(next));
					}
					await act(async () => root!.unmount());
					root = undefined;
					expect(container.textContent).toBe('');
				};

				it('shows both parts on a page that starts with them', async () => {
					const api = await start(page, both, { extension, dev, hydrate });
					expect(text()).toBe('wait');
					await act(async () => api.answer(one));
					expect(text()).toBe(ready ? shown(both) : 'wait');
					await act(async () => api.answer(other));
					await showsBoth(api);
				});

				it.each([
					['an update', false],
					['a transition', true],
				])('shows both parts that come in %s', async (_, transition) => {
					const closed = { open: false, more: true };
					const api = await start(page, closed, { extension, dev, hydrate });
					expect(text()).toBe(shown(closed));
					await act(async () => {
						if (transition) startTransition(() => api.set(both));
						else api.set(both);
					});
					const waiting = transition ? shown(closed) : 'wait';
					expect(text()).toBe(waiting);
					await act(async () => api.answer(one));
					expect(text()).toBe(ready ? shown(both) : waiting);
					await act(async () => api.answer(other));
					await showsBoth(api);
				});
			});
		});
	});
});
