// A component that sets the state while the page renders: one render prepares
// content, takes it back and shows other content, all before anything is on the page.
import { afterEach, describe, expect, it } from 'vitest';
import { act, createRoot, flushSync, startTransition, type Root } from '../src/index.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

interface Api {
	set: (on: number) => void;
	/** The states that the rest of the render goes through. */
	next: number[];
	mounted: number;
}

const EDITORS = '[1, 2].map((id) => <Editor key={id} />)';

/** What shows `on` with a list: 1 is a list of editors, except in the last. */
const lists: Record<string, string> = {
	'a list': `<div>{on === 1 ? ${EDITORS} : on ? <i>two</i> : null}</div>`,
	'a list beside an element': `<div>{on === 1 ? ${EDITORS} : on ? <Note on={on} /> : null}<i>i</i></div>`,
	'a list between elements': `<div><u>u</u>{on === 1 ? ${EDITORS} : on ? <i>two</i> : null}<i>i</i></div>`,
	'a list that grows': `<div>{on === 2 ? null : (on ? [3, 1, 2] : [1, 3]).map((id) => <Editor key={id} />)}<i>i</i></div>`,
};
/** What shows `on`: nothing for 0, and mostly something else for 1 than for 2. */
const holes: Record<string, string> = {
	'an element': '<div>{on ? <b>{on}</b> : null}</div>',
	'an element or text': "<div>{on === 1 ? <b>one</b> : on ? 'two' : null}</div>",
	'a component': '<div>{on === 1 ? <Editor /> : on ? <i>two</i> : null}</div>',
	'a component between elements': '<div><u>u</u>{on ? <Editor /> : null}<i>i</i></div>',
	'one component or another': '<div>{on === 1 ? <Editor /> : <Note on={on} />}</div>',
	'two elements': '<div>{on === 1 ? <><b>1</b><b>2</b></> : on ? <i>two</i> : null}</div>',
	...lists,
	'children of a component': '<Card>{on ? <b>{on}</b> : null}</Card>',
	'the whole output': '{on ? <b>{on}</b> : null}',
};
const templates: Record<string, string> = {
	'@if': '<div>@if (on) { <b>{on}</b> }</div>',
	'@if beside an element': '<div>@if (on) { <Editor /> }<i>i</i></div>',
	'@if with two elements':
		'<div>@if (on === 1) { <><b>1</b><b>2</b></> } @else if (on) { <i>two</i> }</div>',
	'@switch':
		'<div>@switch (on) { @case 1: { <b>one</b> } @case 2: { <><Editor /><i>two</i></> } }</div>',
};

const source = (hole: string, view: string) =>
	`import { useEffect, useState } from 'octane';
export const api = { next: [], mounted: 0 };
function Editor() {
	useEffect(() => { api.mounted++; return () => void api.mounted--; }, []);
	return <input title="editor" />;
}
function Note({ on }) { return <p>note {on}</p>; }
function Card({ children }) { return <section>{children}</section>; }
function Again() { if (api.next.length !== 0) api.set(api.next.shift()); return null; }
function View({ on }) ${view.replace('$', () => `${hole}<Again on={on} />`)}
export function App({ first }) {
	const [on, set] = useState(first);
	api.set = set;
	return <View on={on} />;
}`;

const orders: [first: number, ...then: number[]][] = [
	[0, 1, 0],
	[0, 1, 0, 1],
	[0, 1, 0, 2, 0],
	[1, 0, 1, 0],
	[1, 0, 2, 1],
	[2, 1, 2],
	[2, 1, 0, 2],
];

describe('content that a render prepares and takes back', () => {
	const roots: Root[] = [];

	async function start(App: any, first: number) {
		const host = document.createElement('div');
		const root = createRoot(host);
		roots.push(root);
		await act(async () => root.render(App, { first }));
		return () => host.innerHTML.replace(/<!--.*?-->/g, '');
	}

	afterEach(async () => {
		await act(async () => roots.splice(0).forEach((root) => root.unmount()));
	});

	for (const [forms, where, view] of [
		[holes, 'in an element', '{ return <main>$</main>; }'],
		// Without an element around it, the list's element is a value: Octane learns
		// only while it renders that the children have become a list.
		[lists, 'in a fragment', '{ return <>$</>; }'],
		[lists, 'in a component', '{ return <Card>$</Card>; }'],
		[templates, 'in a template', '@{ <main>$</main> }'],
	] as const)
		describe.each(Object.entries(forms))(`%s ${where}`, (_, hole) => {
			it.each(orders)('shows the last of %i, %i, %i, …', async (...order) => {
				const text = source(hole, view);
				const load = () =>
					loadCompiledFixtureSource<{ App: any; api: Api }>(text, {
						id: `/virtual/taken-back-${text.length}.tsrx`,
						mode: 'client',
					});
				const update = [flushSync, startTransition];
				for (const run of update) {
					const { App, api } = load();
					const shown = await start(App, order[0]);
					// A page that starts in a state is what every way to it has to show.
					const expectState = async (state: number) => {
						const fresh = load();
						expect(shown()).toBe(await start(fresh.App, state).then((other) => other()));
						expect(api.mounted).toBe(fresh.api.mounted);
					};
					const [, first, ...rest] = order;
					api.next.push(...rest);
					await act(async () => run(() => api.set(first)));
					expect(api.next).toEqual([]);
					await expectState(order.at(-1)!);
					for (const state of [2, 0, 1]) {
						await act(async () => run(() => api.set(state)));
						await expectState(state);
					}
				}
			});
		});
});
