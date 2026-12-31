import { afterEach, describe, expect, it } from 'vitest';
import { earlySignalBootstrapScript, renderToString } from 'octane/server';
import * as signals from 'octane/signals';
import { act, createRoot, hydrateRoot, type RootOptions } from '../../src/index.js';
import { bootstrapStreamedSignalResults } from '../../src/hydration/streamed-signals.js';
import { loadCompiledFixtureSource } from '../_server-fixture.js';

let files = 0;

// The input sleeps in its <Hydrate>, so what the visitor types waits in the document until
// something reads the signal. Here that is content that a click adds.
describe.each([false, true])('a signal that late content reads first (dev: %s)', (dev) => {
	const cleanups: Array<() => void> = [];
	afterEach(() => {
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	});

	function load(late: string) {
		// A signal belongs to its file, so each page gets a file of its own.
		const id = `early-signal-late-content-${files++}.tsrx`;
		const source = `import { createPortal, Hydrate, useState } from 'octane';
import { condition } from 'octane/hydration';
import { signal$ } from 'octane/signals';
const draft$ = signal$('server');
export const portal = { target: null };
function Form() @{
	const note$ = signal$('server');
	<form><input name="draft" value={draft$} /><input name="note" value={note$} /></form>
}
export function Preview() @{ <output>{draft$}</output> }
function Late() @{
	const [open, setOpen] = useState(false);
	<div><button onClick={() => setOpen(true)}>open</button>${late}</div>
}
export function App({ wake }) @{
	<main><Hydrate split={false} when={condition(wake)}><Form /></Hydrate><Late /></main>
}
export function Page({ wake }) @{ <html><head /><body><App {wake} /></body></html> }`;
		const [client, server] = (['client', 'server'] as const).map((mode) =>
			loadCompiledFixtureSource(source, {
				id,
				mode,
				compileOptions: { dev },
				runtimeModules: { 'octane/signals': signals },
			}),
		);
		return { client, server };
	}

	// The server's signals are not the browser's, but both sides share a module here.
	const serverHtml = (component: any, scopeKey = 'octane:document') =>
		renderToString(component, { wake: false }, { signalOwner: { scopeKey } }).html;

	function addContainer(doc: Document = document): HTMLElement {
		const container = doc.createElement('div');
		doc.body.append(container);
		cleanups.push(() => container.remove());
		return container;
	}

	function openFrame(): Document {
		const frame = document.createElement('iframe');
		document.body.append(frame);
		cleanups.push(() => frame.remove());
		return frame.contentDocument!;
	}

	async function hydrate(
		{ client, server }: ReturnType<typeof load>,
		container: HTMLElement | Document,
		options?: RootOptions,
	) {
		const name = container.nodeType === 9 ? 'Page' : 'App';
		const html = serverHtml(server[name], options?.signalOwner?.scopeKey);
		if (container.nodeType === 9) {
			(container as Document).open();
			(container as Document).write('<!doctype html>' + html);
			(container as Document).close();
		} else (container as HTMLElement).innerHTML = html;
		const sleeping = input(container, 'draft');
		const root = hydrateRoot(container, client[name], { wake: false }, options);
		cleanups.push(() => root.unmount());
		await act(() => {});
		// A page that is drawn again has no input left that waits.
		expect(input(container, 'draft')).toBe(sleeping);
		return () => act(() => root.render(client[name], { wake: true }));
	}

	const input = (container: ParentNode, name: string) =>
		container.querySelector<HTMLInputElement>(`[name=${name}]`)!;

	function type(container: ParentNode, name: string, value: string) {
		input(container, name).value = value;
		input(container, name).dispatchEvent(new InputEvent('input', { bubbles: true }));
	}

	async function openLate(container: ParentNode) {
		await act(() => container.querySelector('button')!.click());
		return [...container.querySelectorAll('output')].map((output) => output.textContent);
	}

	const element = '@if (open) { <section><Preview /></section> }';
	const row = '<ul>@for (const r of open ? [1] : []; key r) { <li><Preview /></li> }</ul>';
	const twoElements = row.replace(/<li>.*<\/li>/, '<><li />$&</>');
	const empty =
		'<ul>@for (const r of open ? [] : [1]; key r) { <li /> } @empty { <li><Preview /></li> }</ul>';
	const inFrame = () => addContainer(openFrame());

	async function typeAndOpen(late: string, container: HTMLElement | Document) {
		await hydrate(load(late), container);
		type(container, 'draft', 'typed');
		expect(await openLate(container)).toEqual(['typed']);
		expect(input(container, 'draft').value).toBe('typed');
	}

	it.each([
		['a new list row', row, addContainer],
		['a new list row in a frame', row, inFrame],
		['a new list row of two elements in a frame', twoElements, inFrame],
		['the @empty of a list in a frame', empty, inFrame],
		['a new list row of a whole document', row, openFrame],
	])('has what the visitor typed in %s', (_name, late, container) =>
		typeAndOpen(late, container()),
	);

	// Guards: these find the text without the document of the root, too.
	it.each([
		['a new element', element, addContainer],
		['a new list row of two elements', twoElements, addContainer],
		['the @empty of a list', empty, addContainer],
		['a new element in a frame', element, inFrame],
		['a new element of a whole document', element, openFrame],
	])('still has what the visitor typed in %s', (_name, late, container) =>
		typeAndOpen(late, container()),
	);

	it('has what the visitor typed before the client code ran', async () => {
		const { client, server } = load(row);
		const container = addContainer();
		container.innerHTML = serverHtml(server['App']);
		new Function(earlySignalBootstrapScript().replace(/^<script[^>]*>|<\/script>$/g, ''))();
		type(container, 'draft', 'typed');
		const root = hydrateRoot(container, client['App'], { wake: false });
		cleanups.push(() => root.unmount());
		await act(() => {});
		expect(await openLate(container)).toEqual(['typed']);
	});

	// The new element is a guard.
	it.each([
		['a new element', element],
		['a new list row', row],
	])('uses the signalOwner of the root in %s', async (_name, late) => {
		const signalOwner = Object.freeze({ scopeKey: `own-${files}` });
		const container = addContainer();
		await hydrate(load(late), container, { signalOwner });
		type(container, 'draft', 'typed');
		expect(await openLate(container)).toEqual(['typed']);
	});

	it('has what the visitor typed in a portal into another document', async () => {
		const target = inFrame();
		const page = load('{open ? createPortal(<Preview />, portal.target) : null}');
		page.client['portal'].target = target;
		const container = addContainer();
		await hydrate(page, container);
		type(container, 'draft', 'typed');
		await openLate(container);
		expect(target.textContent).toBe('typed');
	});

	// A guard, like the new element above.
	it('shares the signalOwner with a client root', async () => {
		const signalOwner = Object.freeze({ scopeKey: `own-${files}` });
		const page = load(row);
		const container = addContainer();
		await hydrate(page, container, { signalOwner });
		type(container, 'draft', 'typed');
		const other = addContainer();
		const root = createRoot(other, { signalOwner });
		cleanups.push(() => root.unmount());
		await act(() => root.render(page.client['Preview'], {}));
		expect(other.textContent).toBe('typed');
	});

	it('keeps the document of a signalOwner that the streaming bootstrap registered', async () => {
		const signalOwner = Object.freeze({ scopeKey: `own-${files}` });
		const bootstrap = bootstrapStreamedSignalResults({
			buildId: 'late-content',
			documentId: 'late-content',
			signalOwner,
			target: { __octaneStreamedSignalSelections: { version: 1, identities: [], register() {} } },
		});
		cleanups.push(() => bootstrap.dispose());
		const container = addContainer();
		await hydrate(load(row), container, { signalOwner });
		type(container, 'draft', 'typed');
		expect(await openLate(container)).toEqual(['typed']);
	});

	// A guard: both sides already know their document.
	it('finds the input of each document when two roots share a signalOwner', async () => {
		const signalOwner = Object.freeze({ scopeKey: `own-${files}` });
		const page = load(row);
		const first = addContainer();
		const second = addContainer(openFrame());
		const wakeFirst = await hydrate(page, first, { signalOwner });
		const wakeSecond = await hydrate(page, second, { signalOwner });
		type(first, 'note', 'first');
		type(second, 'note', 'second');
		await wakeFirst();
		await wakeSecond();
		expect(input(first, 'note').value).toBe('first');
		expect(input(second, 'note').value).toBe('second');
	});
});
