import { compile } from 'octane/compiler';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as DomBindingIsland from '../../src/dom-binding-island.js';
import * as DomBindingPrograms from '../../src/dom-binding-program.js';
import * as DomBindingSignals from '../../src/dom-binding-signals.js';
import { formatDomBindingIslandRequest } from '../../src/compiler/dom-binding-request.js';
import {
	bootstrapIndependentHydration,
	type IndependentHydrateActivationContext,
} from '../../src/hydration/independent-island.js';
import {
	createRoot,
	flushSync,
	hydrateRoot,
	type Root,
	type RootOptions,
} from '../../src/index.js';
import { hasPendingWork } from '../../src/internal/client.js';
import { renderToString } from '../../src/runtime.server.js';
import { createScope } from '../../src/signals/index.js';
import { evaluateCompiledFixtureCode, type CompiledFixtureModule } from '../_server-fixture.js';

// The document bootstrap starts the independent islands of the server's HTML.
// An island that first mounts on the client is not among them, so the render
// that hosts it renders it, as docs/deferred-hydration.md promises for every
// boundary without server HTML.

const WIDGET = `import { useEffect, useState } from 'octane';
import { mounted, unmounted } from './actions';
export function Widget(props) @{
  const [count, setCount] = useState(0);
  useEffect(() => { mounted(); return () => unmounted(); }, []);
  <button type="button" onClick={() => setCount(count + 1)}>{props.name + count}</button>
}`;

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	vi.restoreAllMocks();
});

/** Compile `app` and its Widget, and answer their module requests as a bundler would. */
function load(app: string, dev: boolean, widget = WIDGET, actions: CompiledFixtureModule = {}) {
	const files: Record<string, string> = { './App.tsrx': app, './Widget.tsrx': widget };
	const mounted = vi.fn();
	const unmounted = vi.fn();
	const graph = (mode: 'client' | 'server') => {
		const modules: Record<string, CompiledFixtureModule> = {
			'./actions': { mounted, unmounted, side: () => mode, ...actions },
			'octane/dom-binding-island': DomBindingIsland,
			'octane/dom-binding-program': DomBindingPrograms,
			'octane/dom-binding-signals': DomBindingSignals,
		};
		const island = (host: string) =>
			formatDomBindingIslandRequest('./Widget.tsrx', {
				exportName: 'Widget',
				host: `/project/src/${host}`,
				boundary: '0',
			});
		for (const request of [
			'./App.tsrx',
			...['0', '0.0', '0.0.0', '0&octane-island-renderer=1'].map(
				(part) => `./App.tsrx?octane-hydrate=${part}`,
			),
			'./Widget.tsrx',
			'./Widget.tsrx?octane-bindings=Widget',
			island('App.tsrx'),
		]) {
			let module: CompiledFixtureModule | undefined;
			Object.defineProperty(modules, request, {
				configurable: true,
				get() {
					const id = request.replace('./', '/project/src/');
					const source = files[request.split('?')[0]];
					return (module ??= evaluateCompiledFixtureCode(
						compile(source, id, { mode, dev }).code,
						id,
						mode,
						modules,
					));
				},
			});
		}
		return modules;
	};
	const modules = graph('client');
	const { App } = modules['./App.tsrx'];
	const container = document.createElement('div');
	document.body.append(container);
	const hydrated: Element[] = [];
	container.addEventListener('octane:hydrated', (event) => hydrated.push(event.target as Element));
	cleanups.push(() => container.remove());
	return {
		App,
		container,
		hydrated,
		modules,
		mounted,
		unmounted,
		button: () => container.querySelector('button')!,
		wrapper: () => container.querySelector('[data-octane-hydrate-independent]'),
		mount(props: Record<string, unknown>, options?: RootOptions): Root {
			const root = createRoot(container, options);
			cleanups.push(() => root.unmount());
			flushSync(() => root.render(App, props));
			return root;
		},
		/** Serve `App`, start its islands as the document bootstrap does, and hydrate it. */
		async hydrate(errors: unknown[]): Promise<void> {
			const { App: ServerApp } = graph('server')['./App.tsrx'];
			container.innerHTML = renderToString(
				ServerApp,
				{},
				{
					independentHydration: {
						buildId: 'client-mount',
						resolve: () => ({ moduleId: 'island', styles: [] }),
					},
				},
			).html;
			const boundaries = [...container.querySelectorAll('[data-octane-hydrate-id]')];
			cleanups.push(
				bootstrapIndependentHydration(container, {
					buildId: 'client-mount',
					loadStyles() {},
					loadModule: async () => ({
						default(context: IndependentHydrateActivationContext) {
							const depth = boundaries.indexOf(context.element);
							const part = Array(depth + 1).fill('0');
							const { default: activate } = modules[`./App.tsrx?octane-hydrate=${part.join('.')}`];
							return activate(context);
						},
					}),
					onError: (error) => errors.push(error),
				}),
			);
			const root = hydrateRoot(
				container,
				App,
				{},
				{
					onRecoverableError: (error) => errors.push(error),
				},
			);
			cleanups.push(() => root.unmount());
			await settle();
		},
	};
}

const settle = async () => {
	// Island modules and chunks resolve in microtasks, and islands start one per task.
	for (let turn = 0; turn < 8; turn++) await new Promise((resolve) => setTimeout(resolve));
	await expect.poll(() => hasPendingWork()).toBe(false);
};

const page = (content: string, when = 'load()') => `import { Hydrate } from 'octane';
import { idle, interaction, load, media, never, visible } from 'octane/hydration';
import { Widget } from './Widget.tsrx';
export function App(props) @{
  const name = props.name;
  <main>${content.replace('WIDGET', `<Hydrate independent when={${when}}><Widget name={name} /></Hydrate>`)}</main>
}`;

describe.each([false, true])('an island that first mounts on the client (dev: %s)', (dev) => {
	it.each([
		['{props.on && WIDGET}', 'load()'],
		['@if (props.on) { WIDGET }', 'load()'],
		['@if (props.on) { WIDGET }', 'interaction()'],
		['@if (props.on) { WIDGET }', 'load()} fallback={<i />'],
	])('starts %s afresh whenever it appears, when={%s}', async (content, when) => {
		const { App, button, container, hydrated, mount, mounted, unmounted, wrapper } = load(
			page(content, when),
			dev,
		);
		const root = mount({ name: 'x', on: false });
		expect(button()).toBe(null);
		for (const round of [1, 2]) {
			flushSync(() => root.render(App, { name: 'x', on: true }));
			await settle();
			expect(button().textContent).toBe('x0');
			expect(mounted).toHaveBeenCalledTimes(round);
			expect(hydrated).toHaveLength(round);
			expect(hydrated[round - 1]).toBe(wrapper());
			const live = button();
			live.click();
			await settle();
			expect(button().textContent).toBe('x1');
			// The host's updates leave the island alone.
			flushSync(() => root.render(App, { name: 'x', on: true }));
			await settle();
			expect(button()).toBe(live);
			expect(live.textContent).toBe('x1');
			expect(unmounted).toHaveBeenCalledTimes(round - 1);
			flushSync(() => root.render(App, { name: 'x', on: false }));
			await settle();
			expect(container.querySelector('main')!.textContent).toBe('');
			expect(unmounted).toHaveBeenCalledTimes(round);
		}
	});

	// `when` is about server HTML, so an ordinary boundary ignores it on the client too.
	it.each(['idle()', 'visible()', "media('(min-width: 1px)')", 'interaction()', 'never()'])(
		'renders at once with when={%s}, like an ordinary boundary',
		async (when) => {
			const ordinary = page('WIDGET', when).replace('<Hydrate independent', '<Hydrate');
			for (const app of [ordinary, page('WIDGET', when)]) {
				const { button, mount, mounted } = load(app, dev);
				mount({ name: 'y' });
				await settle();
				expect(button().textContent).toBe('y0');
				await expect.poll(() => mounted.mock.calls.length).toBe(1);
			}
		},
	);

	it.each([false, true])('drops an island removed while it loads (back: %s)', async (again) => {
		const { App, button, hydrated, modules, mount, mounted } = load(
			page('{props.on && WIDGET}'),
			dev,
		);
		const request = './App.tsrx?octane-hydrate=0';
		const island = modules[request];
		let resolve!: (module: CompiledFixtureModule) => void;
		const loading = new Promise((done) => (resolve = done));
		Object.defineProperty(modules, request, { value: loading });
		const root = mount({ name: 'x', on: true });
		flushSync(() => root.render(App, { name: 'x', on: false }));
		if (again) flushSync(() => root.render(App, { name: 'again', on: true }));
		resolve(island);
		await settle();
		expect(button()?.textContent).toBe(again ? 'again0' : undefined);
		expect(mounted).toHaveBeenCalledTimes(again ? 1 : 0);
		expect(hydrated).toHaveLength(again ? 1 : 0);
	});

	it("gives an error of the island's first render to the error boundary", async () => {
		let fails = true;
		const { button, container, mount } = load(
			page(
				'@try { WIDGET } @catch (error, reset) { <a onClick={reset}>{error.message as string}</a> }',
			),
			dev,
			WIDGET.replace('const [', 'check();\n  const [').replace('{ mounted', '{ check, mounted'),
			{
				check() {
					if (fails) throw new Error('broken');
				},
			},
		);
		mount({ name: 'x' });
		await settle();
		expect(container.querySelector('main')!.textContent).toBe('broken');
		fails = false;
		container.querySelector('a')!.click();
		await settle();
		expect(button().textContent).toBe('x0');
	});

	it.each([true, false])(
		'gives the page an error of data that fails before the island shows (caught: %s)',
		async (caught) => {
			let fail!: (error: Error) => void;
			const data = new Promise((_resolve, reject) => (fail = reject));
			const { button, container, mount } = load(
				page(
					caught
						? '@try { WIDGET } @catch (error) { <a>{error.message as string}</a> }'
						: '<p>WIDGET</p>',
				),
				dev,
				`import { use } from 'octane';
import { data } from './actions';
export function Widget(props) @{ <button>{use(data) as string}</button> }`,
				{ data },
			);
			const onCaughtError = vi.fn();
			const onUncaughtError = vi.fn();
			mount({ name: 'x' }, { onCaughtError, onUncaughtError });
			await settle();
			expect(button()).toBe(null);
			const error = new Error('offline');
			fail(error);
			await settle();
			expect(container.textContent).toBe(caught ? 'offline' : '');
			expect(onCaughtError.mock.calls).toEqual(caught ? [[error]] : []);
			expect(onUncaughtError.mock.calls).toEqual(caught ? [] : [[error]]);
		},
	);

	// A layout effect runs before the island shows, a passive one after it.
	it.each(
		['useLayoutEffect', 'useEffect'].flatMap((hook) =>
			[true, false].map((caught) => [hook, caught] as const),
		),
	)('reports an error of its first %s once (caught by the page: %s)', async (hook, caught) => {
		const report = vi.spyOn(console, 'error').mockImplementation(() => {});
		const error = new Error('broken');
		const { button, container, mount } = load(
			page(
				caught
					? '<h1>page</h1>@try { WIDGET } @catch (error) { <a>{error.message as string}</a> }'
					: '<h1>page</h1>WIDGET',
			),
			dev,
			`import { ${hook} } from 'octane';
import { broken } from './actions';
export function Widget(props) @{ ${hook}(() => broken(), []); <button>{props.name as string}</button> }`,
			{
				broken() {
					throw error;
				},
			},
		);
		const onCaughtError = vi.fn();
		const onUncaughtError = vi.fn();
		mount({ name: 'x' }, { onCaughtError, onUncaughtError });
		await settle();
		const toPage = hook === 'useLayoutEffect';
		expect(button()).toBe(null);
		expect(container.textContent).toBe(toPage ? (caught ? 'pagebroken' : '') : 'page');
		expect(onCaughtError.mock.calls).toEqual(toPage && caught ? [[error]] : []);
		expect(onUncaughtError.mock.calls).toEqual(toPage && !caught ? [[error]] : []);
		expect(report.mock.calls).toEqual(toPage ? [] : [[error]]);
	});

	it('keeps an error after the island has shown away from the page', async () => {
		const { button, container, mount } = load(
			page('<h1>page</h1>@try { WIDGET } @catch (error) { <a>{error.message as string}</a> }'),
			dev,
			WIDGET.replace('{props.name + count}', '{count > 0 ? broken() : props.name}').replace(
				'{ mounted',
				'{ broken, mounted',
			),
			{
				broken() {
					throw new Error('broken');
				},
			},
		);
		const onCaughtError = vi.fn();
		const onUncaughtError = vi.fn();
		mount({ name: 'x' }, { onCaughtError, onUncaughtError });
		await settle();
		expect(() => flushSync(() => button().click())).toThrow('broken');
		await settle();
		expect(container.querySelector('main')!.textContent).toBe('page');
		expect(onCaughtError).not.toHaveBeenCalled();
		expect(onUncaughtError).not.toHaveBeenCalled();
	});

	it('gives a module that fails to load to the error boundary', async () => {
		const { button, container, modules, mount } = load(
			page(
				'@try { WIDGET } @catch (error, reset) { <a onClick={reset}>{error.message as string}</a> }',
			),
			dev,
		);
		const request = './App.tsrx?octane-hydrate=0';
		const island = modules[request];
		Object.defineProperty(modules, request, {
			configurable: true,
			get() {
				throw new Error('offline');
			},
		});
		mount({ name: 'x' });
		await settle();
		expect(container.querySelector('main')!.textContent).toBe('offline');
		Object.defineProperty(modules, request, { value: island });
		container.querySelector('a')!.click();
		await settle();
		expect(button().textContent).toBe('x0');
	});

	// A program adopts server HTML, and its island never loads the renderer.
	it.each(['<Widget />', '<div><Widget /></div>'])('renders a binding view in %s', async (view) => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const count$ = createScope({ scopeKey: `binding-mount-${dev}` }).signal$('count', 1);
		const { button, mount } = load(
			page('WIDGET').replace('<Widget name={name} />', view),
			dev,
			`import { count$ } from './actions';
export function Widget() @{
  'use dom bindings';
  <button type="button" onClick={() => count$.set((count) => count + 1)}>{count$}</button>
}`,
			{ count$ },
		);
		mount({});
		await settle();
		if (view === '<Widget />') {
			expect(button()).toBe(null);
			expect(error).toHaveBeenCalledTimes(1);
			expect(error.mock.calls[0][0]).toContain('Put an element around the view');
			return;
		}
		expect(button().textContent).toBe('1');
		button().click();
		await settle();
		expect(button().textContent).toBe('2');
		expect(error).not.toHaveBeenCalled();
	});

	// I: independent, N: normal. The mismatch makes the client render the page or
	// the normal boundary around the island, with nothing left of the server's.
	it.each(
		['page', 'boundary'].flatMap((place) =>
			['NI', 'NNI', 'NIN', 'INI'].map((kinds) => [kinds, place] as const),
		),
	)('renders %s boundaries again after a mismatch in the %s', async (kinds, place) => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const side = '<b>{side() as string}</b>';
		const nested = [...kinds].reduceRight(
			(content, kind, depth) =>
				`<Hydrate ${kind === 'I' ? 'independent ' : ''}when={load()}><div>${
					place === 'boundary' && depth === kinds.indexOf('N') ? side : ''
				}${content}</div></Hydrate>`,
			'<Widget name="x" />',
		);
		const { button, container, hydrate } = load(
			`import { side } from './actions';
${page((place === 'page' ? side : '') + nested)}`,
			dev,
		);
		await hydrate([]);
		expect(container.querySelector('b')!.textContent).toBe('client');
		expect(container.querySelectorAll('button')).toHaveLength(1);
		expect(button().textContent).toBe('x0');
		button().click();
		await settle();
		expect(button().textContent).toBe('x1');
	});
});
