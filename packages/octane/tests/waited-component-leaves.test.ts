// A component that always returns one element has no comments around it: its
// Block remembers the element. When the first render waits for data, that
// element comes with a later render, and it has to leave the page like any other.
import { afterEach, describe, expect, it, vi } from 'vitest';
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
	return loadCompiledFixtureSource<{ App: any; api: any }>(source, {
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
	return open<Api>(source, options);
}

/** Mount or hydrate a page whose data is still missing. */
async function open<T>(source: string, { extension, dev, hydrate }: Options): Promise<T> {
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
	expect(text()).toBe('wait');
	return client.api as T;
}

/** The text a visitor sees. */
function text(): string {
	const page = container.cloneNode(true) as HTMLElement;
	for (const element of page.querySelectorAll<HTMLElement>('[style]'))
		if (element.style.display === 'none') element.remove();
	return page.textContent!;
}

interface NeighborApi {
	answer: (key: string) => void;
	show: Record<string, (shown: boolean) => void>;
	dialogs: HTMLElement;
	/** The submit that a form waits for. */
	sent: () => void;
}

/** Components that wait, each with a dialog, beside forms that don't. */
function neighborSource(children: string, extension: string): string {
	const any = extension === 'tsx' ? ': any' : '';
	return `import { Activity, Suspense, createPortal, use, useFormStatus, useState } from 'octane';
		export const api${any} = { show: {} };
		const answers${any} = {};
		const requests${any} = {};
		const load = (key${any}) =>
			(requests[key] ??= new Promise((resolve) => { answers[key] = resolve; }));
		api.answer = (key${any}) => { load(key); answers[key](key); };
		const send = () => new Promise${any && '<void>'}((resolve) => { api.sent = resolve; });
		function Status({ name }${any}) {
			const { pending } = useFormStatus();
			return <i>{name + (pending ? ' sending' : ' idle')}</i>;
		}
		function Dialog({ name }${any}) {
			return <u>{createPortal(<Status name={name} />, api.dialogs)}</u>;
		}
		function Profile({ name, children }${any}) {
			const value${any} = use(load(name));
			const [open, setOpen] = useState(false);
			const dialog = open ? <Dialog name={name} /> : null;
			return <section><a onClick={() => setOpen(!open)}>{value}</a>{dialog}{children}</section>;
		}
		function Page({ name, children }${any})${any} {
			const [shown, show] = useState(true);
			api.show[name] = show;
			return shown ? <Profile name={name}>{children}</Profile> : null;
		}
		function Comment({ children }${any}) {
			return <form action={send}><button>send</button>{children}</form>;
		}
		export function App() {
			return <main><Suspense fallback="wait"><Activity mode="visible">${children}</Activity></Suspense></main>;
		}`;
}

/** What the dialogs show while a form submits. */
async function dialogsDuringSubmit(api: NeighborApi, button: HTMLElement): Promise<string> {
	const clickDialogs = () =>
		act(async () => container.querySelectorAll('a').forEach((link) => link.click()));
	api.dialogs = document.createElement('div');
	await act(async () => button.click());
	await clickDialogs();
	const shown = api.dialogs.textContent!;
	await act(async () => api.sent());
	await clickDialogs();
	expect(api.dialogs.textContent).toBe('');
	return shown;
}

/** Let a slice's time run out at one look at the clock. Tells if there was such a look. */
function endSliceAt(look: number): () => boolean {
	let now = 0;
	vi.spyOn(performance, 'now').mockImplementation(() => (look-- === 0 ? (now += 50) : now));
	return () => now > 0;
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

async function close(): Promise<void> {
	vi.restoreAllMocks();
	if (root) await act(async () => root!.unmount());
	root = undefined;
	container.remove();
}

afterEach(close);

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

	// A component that took the form beside it for its own element would show
	// that form's submit in its dialog.
	describe.each([
		['before a form', '<Profile name="a" /><Comment />', 'asend', 'idle'],
		['after a form', '<Comment /><Profile name="a" />', 'senda', 'idle'],
		['between forms', '<Comment /><Profile name="a" /><Comment />', 'sendasend', 'idle'],
		[
			'next to another one',
			'<Profile name="a" /><Profile name="b" /><Comment />',
			'absend',
			'idle',
		],
		[
			'around another one',
			'<Profile name="a"><Profile name="b" /></Profile><Comment />',
			'absend',
			'idle',
		],
		[
			'around another one and a form',
			'<Profile name="a"><Profile name="b" /><Comment /></Profile><Comment />',
			'absendsend',
			'idle',
		],
		['in a page before a form', '<Page name="a" /><Page name="b" /><Comment />', 'absend', 'idle'],
		['in a form', '<Comment><Profile name="a" /></Comment>', 'senda', 'sending'],
	])('%s that arrives with it', (_, children, shown, status) => {
		const names = ['a', 'b'].filter((name) => children.includes(`name="${name}"`));
		const statuses = names.map((name) => `${name} ${status}`).join('');

		it.each([false, true])('keeps to its own element, hydrated: %s', async (hydrate) => {
			const source = neighborSource(children, extension);
			const api = await open<NeighborApi>(source, { extension, dev, hydrate });
			await act(async () => names.forEach((name) => api.answer(name)));
			expect(text()).toBe(shown);
			for (const button of container.querySelectorAll('button')) {
				expect(await dialogsDuringSubmit(api, button)).toBe(statuses);
			}
			let left = shown;
			for (const name of Object.keys(api.show)) {
				await act(async () => api.show[name](false));
				left = left.replace(name, '');
				expect(text()).toBe(left);
			}
		});

		it('keeps its place wherever a slice of the update ends', async () => {
			const source = neighborSource(children, extension);
			for (let look = 0, ended = true; ended; look++) {
				const api = await open<NeighborApi>(source, { extension, dev });
				const sliceEnded = endSliceAt(look);
				await act(async () => names.forEach((name) => api.answer(name)));
				ended = sliceEnded();
				expect(text()).toBe(shown);
				const button = [...container.querySelectorAll('button')].at(-1)!;
				expect(await dialogsDuringSubmit(api, button)).toBe(statuses);
				await close();
			}
		});
	});
});
