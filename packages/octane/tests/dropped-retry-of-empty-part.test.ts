// A component or a branch that had nothing to show when it first committed, since
// its data wasn't there. A transition then renders it in slices, and another render
// takes that one's place before it commits.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createRoot, flushSync, startTransition, type Root } from '../src/index.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

interface Api {
	set: (next: { on?: boolean; count?: number }) => void;
	answer: (id: string) => void;
}

const branches: Record<string, [before: string, after: string]> = {
	'@if': ['@if (on) {', '}'],
	'@switch': ['@switch (on) { @case true: {', '} }'],
};
const parts: Record<string, string> = {
	'a boundary': '<Data id="a" />@try { <Data id="b" /> } @pending { <em>inner</em> }',
	'a boundary with an element':
		'<Data id="a" />@try { <><Data id="b" /><i>end</i></> } @pending { <em>inner</em> }',
	'a component': '<Data id="a" /><Data id="b" />',
	'an @if': '<Data id="a" />@if (on) { <><Data id="b" /><i>end</i></> }',
};

describe('a part without content whose next render is dropped', () => {
	let root: Root | undefined;
	let host: HTMLElement;

	const close = () => {
		vi.restoreAllMocks();
		root?.unmount();
		root = undefined;
		host?.remove();
	};
	afterEach(close);

	async function open(branch: string, part: string, dev: boolean) {
		const [before, after] = branches[branch];
		const { App, api } = loadCompiledFixtureSource<{ App: any; api: Api }>(
			`import { use, useState } from 'octane';
export const api = {}; const data = {};
const load = (id) => (data[id] ??= Promise.withResolvers()).promise;
api.answer = (id) => { load(id); data[id].resolve(id); };
function Data({ id }) { const value = use(load(id)); return <b>{value}</b>; }
function Beside() { return <b>beside</b>; }
export function App() @{
	const [{ on, count }, set] = useState({ on: true, count: 0 });
	api.set = (next) => set((last) => ({ ...last, ...next }));
	<main>@try { <>${before} <>${parts[part]}</> ${after}<Beside /></> } @pending { <em>loading</em> }</main>
}`,
			{ id: '/virtual/dropped-retry.tsrx', mode: 'client', compileOptions: { dev } },
		);
		host = document.createElement('div');
		document.body.append(host);
		root = createRoot(host);
		await act(async () => root!.render(App));
		return api;
	}
	const shown = () => host.querySelector('main')!.textContent;

	/** With the slices that end at each look at the clock from `look` on. */
	async function check(branch: string, part: string, dev = true) {
		const expected = part.endsWith('element') || part === 'an @if' ? 'abendbeside' : 'abbeside';
		for (const order of ['ab', 'ba'])
			for (const look of [0, 1, 2, 3, 4, 6, 9, 14]) {
				const api = await open(branch, part, dev);
				let now = performance.now();
				let left = look;
				vi.spyOn(performance, 'now').mockImplementation(() => (left-- <= 0 ? (now += 6) : now));
				await act(async () => {
					startTransition(() => api.set({ count: 1 }));
					await new Promise((resolve) => setTimeout(resolve));
					flushSync(() => api.set({ count: 2 }));
				});
				for (const id of order) await act(async () => api.answer(id));
				const run = `data ${order}, look ${look}`;
				expect(shown(), run).toBe(expected);
				await act(async () => api.set({ on: false }));
				expect(shown(), `${run}, off`).toBe('beside');
				await act(async () => api.set({ on: true }));
				expect(shown(), `${run}, on again`).toBe(expected);
				close();
			}
	}

	describe.each(Object.keys(branches))('in %s', (branch) => {
		it.each(Object.keys(parts))('in front of %s', (part) => check(branch, part));
	});

	it('in a production build', () => check('@if', 'a boundary', false));
});
