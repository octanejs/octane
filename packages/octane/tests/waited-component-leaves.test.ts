// A component that always returns one element has no comments around it: its
// Block remembers the element. When the first render waits for data, that
// element comes with a later render, and it has to leave the page like any other.
import { afterEach, describe, expect, it } from 'vitest';
import * as ServerRT from 'octane/server';
import { act, createRoot, hydrateRoot, startTransition, type Root } from '../src/index.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

interface Api {
	show: (view: string) => void;
	hide: (hidden: boolean) => void;
	renderPage: (count: number) => void;
	openSide: (open: boolean) => void;
	/** Resolve a request. */
	answer: (key: string) => void;
	/** Make a request readable at once, without waking what waits for it. */
	cache: (key: string) => void;
	log: string[];
}

interface Options {
	place?: string;
	component?: string;
	extension: string;
	dev: boolean;
	hydrate?: boolean;
}

/** What the page returns. Each of them waits in its first render. */
const components = {
	'an element': '{ return <Data name={name} />; }',
	'a branch': '{ return name === "none" ? <i>none</i> : <Data name={name} />; }',
	'a branch after a guard':
		'{ if (name === "none") return <i>none</i>; return <Data name={name} />; }',
	'a branch around it':
		'{ return name === "none" ? <i>none</i> : <section><Data name={name} /></section>; }',
	'a branch that waits again':
		'{ use(load("first")); return name === "none" ? <i>none</i> : <p><Data name={name} /></p>; }',
};
const directives = `@{
	@if (name === "none") { <i>none</i> } @else {
		@switch (name) { @case "other": { <i>other</i> } @default: { <Data name={name} /> } }
	}
}`;

const boundary = '<Suspense fallback="wait"><Page /></Suspense>';
const activity =
	'<Suspense fallback="wait"><Activity mode={hidden ? "hidden" : "visible"}><Page /></Activity></Suspense>';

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
async function start(options: Options) {
	const { place = boundary, component = components['an element'], extension, dev } = options;
	const any = extension === 'tsx' ? ': any' : '';
	const source = `import { Activity, Suspense, use, useEffect, useState } from 'octane';
		export const api${any} = { log: [] };
		const answers${any} = {};
		const requests${any} = {};
		api.answer = (key${any}) => answers[key]?.(key);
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
		function Details({ name }${any}) ${component}
		function Closed() { return <i>closed</i>; }
		function Page()${any} {
			const [view, show] = useState('data');
			const [, render] = useState(0);
			api.show = show;
			api.renderPage = render;
			if (view === 'nothing') return null;
			if (view === 'text') return 'closed';
			if (view === 'component') return <Closed />;
			return <Details name={view} />;
		}
		function Side()${any} {
			const [open, set] = useState(false);
			api.openSide = set;
			return open ? <Data name="side" /> : null;
		}
		export function App() {
			const [hidden, hide] = useState(false);
			api.hide = hide;
			return <main>${place}</main>;
		}`;
	const client = load(source, extension, dev, 'client');
	container = document.createElement('div');
	document.body.append(container);
	await act(async () => {
		if (options.hydrate) {
			const server = load(source, extension, dev, 'server');
			container.innerHTML = ServerRT.renderToString(server.App).html;
			root = hydrateRoot(container, client.App, undefined, { onRecoverableError() {} });
		} else {
			root = createRoot(container);
			root.render(client.App);
		}
	});
	expect(text()).toBe('wait');
	return client.api;
}

/** The text a visitor sees. */
function text(): string {
	const page = container.cloneNode(true) as HTMLElement;
	for (const element of page.querySelectorAll<HTMLElement>('[style]'))
		if (element.style.display === 'none') element.remove();
	return page.textContent!;
}

/** All data arrives, in as many rounds as the page needs. */
async function answerAll(api: Api) {
	for (const key of ['first', 'data']) await act(async () => api.answer(key));
}

async function stop() {
	await act(async () => root!.unmount());
	root = undefined;
	expect(container.textContent).toBe('');
	container.remove();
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
] as const)('a component that waited, in .%s, dev: %s', (extension, dev) => {
	const shapes = Object.entries(components);
	if (extension === 'tsrx') shapes.push(['directives', directives]);

	describe.each([
		['Suspense', boundary],
		['Activity', activity],
		['a list row', `<ul>{['row'].map((row) => <li key={row}>${boundary}</li>)}</ul>`],
	])('in %s', (_, place) => {
		describe.each(shapes)('with %s', (_, component) => {
			it.each([
				['mounted', false, false],
				['mounted, in transitions', false, true],
				['hydrated', true, false],
				['hydrated, in transitions', true, true],
			])('shows its data and leaves each time: %s', async (_, hydrate, transition) => {
				for (const [view, shown] of [
					['nothing', ''],
					['text', 'closed'],
					['component', 'closed'],
				]) {
					const api = await start({ place, component, extension, dev, hydrate });
					const show = (next: string) =>
						act(async () => (transition ? startTransition(() => api.show(next)) : api.show(next)));
					await answerAll(api);
					expect(text()).toBe('data');
					if (component.includes('none')) {
						await show('none');
						expect(text()).toBe('none');
						await show('data');
						expect(text()).toBe('data');
					}
					api.log.length = 0;
					for (let opening = 0; opening < 2; opening++) {
						await show(view);
						expect(text()).toBe(shown);
						await show('data');
						expect(text()).toBe('data');
					}
					expect(api.log).toEqual(['close data', 'open data', 'close data', 'open data']);
					await stop();
				}
			});
		});

		it('keeps its element while the page updates, and gives way to other data', async () => {
			const api = await start({ place, extension, dev });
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

	describe.each(shapes)('with %s', (_, component) => {
		it('comes back after a transition that showed it was dropped', async () => {
			const place = `${boundary}<Suspense fallback="wait"><Side /></Suspense>`;
			const api = await start({ place, component, extension, dev });
			await act(async () => api.answer('first'));
			await act(async () => {
				api.cache('data');
				startTransition(() => {
					api.renderPage(1);
					api.openSide(true);
				});
			});
			await answerAll(api);
			expect(text()).toBe('data');
			await act(async () => api.show('nothing'));
			expect(text()).toBe('');
			await act(async () => api.answer('side'));
			expect(text()).toBe('side');
			await act(async () => api.show('data'));
			expect(text()).toBe('dataside');
		});

		it.each([false, true])(
			'leaves in the update in which its data arrives, in a transition: %s',
			async (transition) => {
				const api = await start({ component, extension, dev });
				await act(async () => api.answer('first'));
				await act(async () => {
					api.answer('data');
					await Promise.resolve();
					if (transition) startTransition(() => api.show('nothing'));
					else api.show('nothing');
				});
				expect(text()).toBe('');
				await act(async () => api.show('data'));
				await answerAll(api);
				expect(text()).toBe('data');
				await act(async () => api.show('text'));
				expect(text()).toBe('closed');
			},
		);

		it('leaves after its data arrived in a hidden Activity', async () => {
			const api = await start({ place: activity, component, extension, dev });
			await act(async () => api.hide(true));
			expect(text()).toBe('');
			await answerAll(api);
			expect(text()).toBe('');
			await act(async () => api.hide(false));
			expect(text()).toBe('data');
			await act(async () => api.show('nothing'));
			expect(text()).toBe('');
		});
	});
});
