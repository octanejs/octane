import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { renderToString } from 'octane/server';
import { act, createRoot, hydrateRoot } from '../src/index.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

let files = 0;

describe.each([
	['development', true],
	['development', false],
	['production', false],
])('a tag for the head that stays in the page (%s, compiled with dev: %s)', (environment, dev) => {
	const expected = environment === 'production' ? 0 : 1;
	const cleanups: Array<() => void> = [];
	let error: MockInstance<typeof console.error>;
	beforeEach(() => {
		vi.stubEnv('NODE_ENV', environment);
		error = vi.spyOn(console, 'error').mockImplementation(() => {});
	});
	afterEach(() => {
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
		error.mockRestore();
		vi.unstubAllEnvs();
	});

	// A warning names its component and appears once, so each page gets a name of its own.
	function load(body: string) {
		const name = `Page${files}${dev ? 'Dev' : ''}`;
		const id = `head-tag-value-${files++}.tsrx`;
		const source = `import { createElement, createPortal, Suspense, use } from 'octane';
export const shared = { current: null };
function Waits() { return <i>{use(shared.current)}</i>; }
export function ${name}({ t }) { ${body} }
export { ${name} as Page };`;
		const [client, server] = (['client', 'server'] as const).map((mode) =>
			loadCompiledFixtureSource(source, { id, mode, compileOptions: { dev } }),
		);
		return { name, client, server };
	}

	function loadRow(file: number) {
		const row = `Row${file}${dev ? 'Dev' : ''}`;
		const source = `function ${row}({ name }) @{ <li>{name && <meta name={name} />}</li> }
export function Page({ t }) @{ <ul><${row} name={t} /></ul> }`;
		const id = `head-tag-value-${file}.tsrx`;
		return {
			client: loadCompiledFixtureSource(source, { id, mode: 'client', compileOptions: { dev } }),
		};
	}

	function addContainer(doc: Document = document): HTMLElement {
		const container = doc.createElement('div');
		doc.body.append(container);
		cleanups.push(() => container.remove());
		return container;
	}

	async function render(page: ReturnType<typeof load>, container = addContainer()) {
		const root = createRoot(container);
		cleanups.push(() => root.unmount());
		await act(() => root.render(page.client['Page'], { t: 'a' }));
		return root;
	}

	const reported = () =>
		error.mock.calls
			.map(([message]) => String(message))
			.filter((message) => message.includes('stays in the page, outside of the <head>'));

	it.each([
		['<title>', "createElement('title', null, t)"],
		['<meta name="description">', "createElement('meta', { name: 'description', content: t })"],
		['<link rel="canonical">', "createElement('link', { rel: 'canonical', href: '/' + t })"],
		['<link rel="canonical">', '<link rel="canonical" href={t} />'],
		['<link rel="stylesheet">', '<link rel="stylesheet" href={\'/\' + t} precedence="low" />'],
	])('reports %s from %s once', async (label, tag) => {
		const page = load(`return <main>{t && ${tag}}</main>;`);
		const root = await render(page);
		await act(() => root.render(page.client['Page'], { t: '' }));
		await act(() => root.render(page.client['Page'], { t: 'b' }));
		await render(page);
		const messages = reported();
		expect(messages).toHaveLength(expected);
		for (const message of messages) {
			expect(message).toContain(`Octane: ${label} stays`);
			expect(message).toContain(`rendered by <${page.name}>`);
		}
	});

	// The compiler gives such a component no Block of its own, but the message needs its name.
	it('names a component without hooks that another one renders', async () => {
		const { client } = loadRow(files++);
		const container = addContainer();
		const root = createRoot(container);
		cleanups.push(() => root.unmount());
		await act(() => root.render(client['Page'], { t: 'a' }));
		const messages = reported();
		expect(messages).toHaveLength(expected);
		for (const message of messages) expect(message).toContain(`rendered by <Row${files - 1}`);
	});

	it('reports a tag from the server once, in the browser', async () => {
		const page = load('return <main>{t && <link rel="canonical" href={t} />}</main>;');
		const container = addContainer();
		container.innerHTML = renderToString(page.server['Page'], { t: 'a' }).html;
		expect(reported()).toEqual([]);
		const link = container.querySelector('link');
		const root = hydrateRoot(container, page.client['Page'], { t: 'a' });
		cleanups.push(() => root.unmount());
		await act(() => {});
		expect(container.querySelector('link')).toBe(link);
		expect(reported()).toHaveLength(expected);
	});

	// React leaves these in place, too (isHostHoistableType in react-dom).
	it.each([
		['a <title> in an <svg>', "<svg>{t && createElement('title', null, t)}</svg>"],
		['a tag with itemProp', '<p>{t && <meta itemProp="name" content={t} />}</p>'],
		['a stylesheet without precedence', '<p>{t && <link rel="stylesheet" href={t} />}</p>'],
		[
			'a disabled stylesheet',
			'<p>{t && <link rel="stylesheet" href={t} precedence="low" disabled />}</p>',
		],
		['a <link> with onLoad', '<p>{t && <link rel="icon" href={t} onLoad={() => {}} />}</p>'],
		['a <link> with onError', '<p>{t && <link rel="icon" href={t} onError={() => {}} />}</p>'],
		['a <link> without href', '<p>{t && <link rel="icon" />}</p>'],
		['a <link> without rel', '<p>{t && <link href={t} />}</p>'],
	])('is quiet about %s', async (_name, content) => {
		await render(load(`return <main>${content}</main>;`));
		expect(document.querySelector('main title, main meta, main link')).not.toBeNull();
		expect(reported()).toEqual([]);
	});

	it('is quiet about a tag that is written in a template', async () => {
		await render(load('return <main><title>{t}</title><meta name="robots" content={t} /></main>;'));
		expect(document.querySelector('main title, main meta')).toBeNull();
		expect(reported()).toEqual([]);
	});

	it('is quiet about a portal into the head and reports one into the page', async () => {
		const page = load(
			"return <p>{createPortal(createElement('meta', { name: t }), shared.current)}</p>;",
		);
		page.client['shared'].current = document.head;
		const root = await render(page);
		expect(document.head.querySelector('meta[name=a]')).not.toBeNull();
		expect(reported()).toEqual([]);
		page.client['shared'].current = document.body;
		await act(() => root.render(page.client['Page'], { t: 'a' }));
		expect(reported()).toHaveLength(expected);
	});

	it('reports a list once, with the number and the place', async () => {
		const page = load(
			"return <main>{['a', 'b', 'c'].map((x) => <meta key={x} property={x + t} />)}</main>;",
		);
		await render(page);
		const messages = reported();
		expect(messages).toHaveLength(expected);
		for (const message of messages) {
			expect(message).toContain('<meta property="aa"> (and 2 more like it) stays');
			if (dev) expect(message).toMatch(/, in the <main> at \S+\.tsrx:\d+:\d+\./);
			else expect(message).not.toContain(' at ');
		}
	});

	it('reports two kinds of tags in one place', async () => {
		await render(
			load('return <main>{t && <link rel="icon" href={t} />}{t && <meta name={t} />}</main>;'),
		);
		expect(reported()).toHaveLength(2 * expected);
	});

	it('renders a tag whose name is a symbol', async () => {
		await render(load("return <main>{t && <meta name={Symbol('x')} />}</main>;"));
		expect(document.querySelector('main meta')).not.toBeNull();
		expect(reported()).toHaveLength(expected);
	});

	it('is quiet in a frame', async () => {
		const frame = document.createElement('iframe');
		document.body.append(frame);
		cleanups.push(() => frame.remove());
		const doc = frame.contentDocument!;
		await render(load("return <p>{createElement('meta', { name: t })}</p>;"), addContainer(doc));
		expect(doc.querySelector('p meta')).not.toBeNull();
		expect(reported()).toEqual([]);
	});

	it('waits until the tag is on the page', async () => {
		const page = load(`return <Suspense fallback="wait">
			<p>{createElement('meta', { name: t })}</p><Waits />
		</Suspense>;`);
		let resolve!: (value: string) => void;
		page.client['shared'].current = new Promise<string>((done) => (resolve = done));
		await render(page);
		expect(document.querySelector('p meta')).toBeNull();
		expect(reported()).toEqual([]);
		await act(() => resolve('done'));
		expect(document.querySelector('p meta')).not.toBeNull();
		expect(reported()).toHaveLength(expected);
	});
});
