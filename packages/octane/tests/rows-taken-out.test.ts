// A component that sets the state while the page renders: one render adds rows to
// a list and takes them out again, before any of them is on the page.
import { afterEach, describe, expect, it } from 'vitest';
import { act, createRoot, flushSync, startTransition, type Root } from '../src/index.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

interface Api {
	set: (ids: number[]) => void;
	/** The lists that the rest of the render goes through. */
	next: number[][];
}

const views: Record<string, string> = {
	'elements in @for': '@{ <ul>@for (const id of ids; key id) { <li>{id}</li> }</ul> }',
	'components in @for': '@{ <ul>@for (const id of ids; key id) { <Row id={id} /> }</ul> }',
	'rows between elements':
		'@{ <ul><li>first</li>@for (const id of ids; key id) { <li>{id}</li> }<li>last</li></ul> }',
	'mapped elements': '{ return <ul>{ids.map((id) => <li key={id}>{id}</li>)}</ul>; }',
	'mapped components': '{ return <ul>{ids.map((id) => <Row key={id} id={id} />)}</ul>; }',
};

const orders: number[][][] = [
	[
		[1, 2],
		[1, 2, 3],
		[1, 2],
	],
	[
		[1, 2],
		[3, 1, 4, 2],
		[2, 1],
	],
	[
		[2, 3],
		[1, 3],
		[2, 3],
	],
	[[1], [2, 3], [3], [3, 4]],
	[[1], [], [2, 3], [3]],
	[[], [1, 2], [2], []],
];

describe('rows that a render adds and takes out again', () => {
	let root: Root | undefined;
	afterEach(async () => act(async () => root?.unmount()));

	describe.each(Object.entries(views))('%s', (name, view) => {
		it.each(orders)('goes through %j, %j, %j', async (first, then, ...rest) => {
			for (const run of [flushSync, startTransition]) {
				const { App, api } = loadCompiledFixtureSource<{ App: any; api: Api }>(
					`import { useState } from 'octane';
export const api = { next: [] };
function Row({ id }) { return <li>{id}</li>; }
function Again() { if (api.next.length !== 0) api.set(api.next.shift()); return null; }
function View({ ids }) ${view}
export function App() {
	const [ids, set] = useState(${JSON.stringify(first)});
	api.set = set;
	return <main><View ids={ids} /><Again ids={ids} /></main>;
}`,
					{ id: `/virtual/rows-${name.replaceAll(' ', '-')}.tsrx`, mode: 'client' },
				);
				const host = document.createElement('div');
				root = createRoot(host);
				await act(async () => root!.render(App));
				const rows = () =>
					[...host.querySelectorAll('li')]
						.map((row) => row.textContent)
						.filter((text) => text !== 'first' && text !== 'last');
				expect(rows()).toEqual(first.map(String));

				api.next.push(...rest);
				await act(async () => run(() => api.set(then)));
				expect(api.next).toEqual([]);
				expect(rows()).toEqual(rest.at(-1)!.map(String));
				for (const ids of [[4, 1], [], [1, 2, 3]]) {
					await act(async () => run(() => api.set(ids)));
					expect(rows()).toEqual(ids.map(String));
				}
				if (run === flushSync) await act(async () => root!.unmount());
			}
		});
	});
});
