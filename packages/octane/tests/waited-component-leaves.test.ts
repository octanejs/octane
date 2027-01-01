// A component that returns one element has no comments around it: its Block
// remembers the element. When the first render waits for data, the element only
// comes with a later render, and it has to leave the page like any other.
import { afterEach, describe, expect, it } from 'vitest';
import * as ServerRT from 'octane/server';
import { act, createRoot, hydrateRoot, startTransition, type Root } from '../src/index.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

interface Api {
	show: (view: string) => void;
	/** Resolve a request. */
	answer: (key: string) => void;
	/** Make a request readable at once, without waking what waits for it. */
	cache: (key: string) => void;
	renderPage: (count: number) => void;
	openSide: (open: boolean) => void;
	log: string[];
}

let container: HTMLElement;
let root: Root | undefined;

function load(source: string, extension: string, dev: boolean, mode: 'client' | 'server') {
	return loadCompiledFixtureSource<{ App: any; api: Api }>(source, {
		id: `/virtual/waited-component-leaves.${extension}`,
		mode,
		compileOptions: { dev },
	});
}

/** Mount or hydrate `place` around a page that opens with a component that waits. */
async function start(place: string, extension: string, dev: boolean, hydrate: boolean) {
	const any = extension === 'tsx' ? ': any' : '';
	const source = `import { Activity, Suspense, use, useEffect, useState } from 'octane';
		export const api${any} = { log: [] };
		const answers${any} = {};
		const requests${any} = {};
		api.answer = (key${any}) => answers[key](key);
		api.cache = (key${any}) => Object.assign(requests[key], { status: 'fulfilled', value: key });
		const load = (key${any}) =>
			(requests[key] ??= new Promise((resolve) => { answers[key] = resolve; }));
		function Data({ name }${any}) {
			const value${any} = use(load(name));
			useEffect(() => {
				api.log.push('open ' + name);
				return () => api.log.push('close ' + name);
			}, [name]);
			return <b>{value}<input /></b>;
		}
		function Closed() { return <i>closed</i>; }
		function Page()${any} {
			const [view, show] = useState('data');
			const [, render] = useState(0);
			api.show = show;
			api.renderPage = render;
			if (view === 'nothing') return null;
			if (view === 'text') return 'closed';
			if (view === 'component') return <Closed />;
			return <Data name={view} />;
		}
		function Side()${any} {
			const [open, set] = useState(false);
			api.openSide = set;
			return open ? <Data name="side" /> : null;
		}
		export function App() { return <main>${place}</main>; }`;
	const client = load(source, extension, dev, 'client');
	container = document.createElement('div');
	document.body.append(container);
	await act(async () => {
		if (hydrate) {
			const server = load(source, extension, dev, 'server');
			container.innerHTML = ServerRT.renderToString(server.App).html;
			root = hydrateRoot(container, client.App, undefined, { onRecoverableError() {} });
		} else {
			root = createRoot(container);
			root.render(client.App);
		}
	});
	return client.api;
}

const text = () => (container.querySelector('main') as HTMLElement).textContent;

afterEach(async () => {
	await act(async () => root?.unmount());
	root = undefined;
	container.remove();
});

describe.each([
	['tsrx', true],
	['tsrx', false],
	['tsx', true],
	['tsx', false],
] as const)('a component that waited, in .%s, dev: %s', (extension, dev) => {
	const boundary = '<Suspense fallback="wait"><Page /></Suspense>';
	describe.each([
		['Suspense', boundary],
		['Activity', '<Suspense fallback="wait"><Activity><Page /></Activity></Suspense>'],
		['a list row', `<ul>{['row'].map((row) => <li key={row}>${boundary}</li>)}</ul>`],
	])('in %s', (_, place) => {
		it.each([
			['mounted', false, false],
			['mounted, in transitions', false, true],
			['hydrated', true, false],
			['hydrated, in transitions', true, true],
		])('leaves the page each time: %s', async (_, hydrate, transition) => {
			for (const [view, shown] of [
				['nothing', ''],
				['text', 'closed'],
				['component', 'closed'],
			]) {
				const api = await start(place, extension, dev, hydrate);
				const show = (next: string) =>
					act(async () => (transition ? startTransition(() => api.show(next)) : api.show(next)));
				expect(text()).toBe('wait');
				await act(async () => api.answer('data'));
				expect(text()).toBe('data');
				for (let opening = 0; opening < 2; opening++) {
					await show(view);
					expect(text()).toBe(shown);
					await show('data');
					expect(text()).toBe('data');
				}
				expect(api.log).toEqual([
					'open data',
					...['close data', 'open data', 'close data', 'open data'],
				]);
				await act(async () => root!.unmount());
				expect(container.textContent).toBe('');
				container.remove();
			}
		});

		it('keeps its element while the page updates, and gives way to other data', async () => {
			const api = await start(place, extension, dev, false);
			await act(async () => api.answer('data'));
			const input = container.querySelector('input');
			expect(input).not.toBeNull();
			// The transition waits behind the first data, and is then left.
			await act(async () => startTransition(() => api.show('more')));
			expect(text()).toBe('data');
			expect(container.querySelector('input')).toBe(input);
			await act(async () => api.show('nothing'));
			expect(text()).toBe('');
			await act(async () => api.show('more'));
			expect(text()).toBe('wait');
			await act(async () => api.answer('more'));
			expect(text()).toBe('more');
			await act(async () => api.show('text'));
			expect(text()).toBe('closed');
		});
	});

	it('comes back after a transition that showed it was dropped', async () => {
		const place = `${boundary}<Suspense fallback="wait"><Side /></Suspense>`;
		const api = await start(place, extension, dev, false);
		expect(text()).toBe('wait');
		await act(async () => {
			api.cache('data');
			startTransition(() => {
				api.renderPage(1);
				api.openSide(true);
			});
		});
		expect(text()).toBe('data');
		await act(async () => api.show('nothing'));
		expect(text()).toBe('');
		await act(async () => api.answer('side'));
		expect(text()).toBe('side');
		await act(async () => api.show('data'));
		expect(text()).toBe('dataside');
	});
});
