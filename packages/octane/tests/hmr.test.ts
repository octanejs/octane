import { describe, it, expect, vi } from 'vitest';
import { renderToString } from 'octane/server';
import { useState, flushSync, hydrateRoot, type ComponentBody } from '../src/index.js';
import { bagOf, clone, hmr, HMR, template, type Scope } from '../src/internal/client.js';
import { setRenderText } from '../src/runtime.js';
import { flushEffects, mount } from './_helpers';
import { loadCompiledFixtureSource } from './_server-fixture';

/**
 * Runtime tests for the `hmr(...)` wrapper. The focused unit cases use direct
 * component bodies; the structural regressions evaluate real compiler output.
 * Direct wrapper cases call `Foo[HMR].update(NewFoo)` manually; module-lifecycle
 * cases run the emitted handoff and the bundler's current accept callback.
 *
 * The component bodies here use the same `(props, scope, extra)` signature
 * the octane compiler emits, in its staged form: a render writes no committed
 * DOM, so the bag factory places the root at commit and an update stages its
 * text (setRenderText). update() resets each live block's slots, so the next
 * body mounts from its own template.
 */

function leafBody(html: string, text: (scope: Scope) => string): ComponentBody<any> {
	const source = template(html);
	return ((_props: any, scope: Scope) => {
		const value = text(scope);
		let bag = scope.slots[0];
		if (bag === undefined) {
			const root = clone(source);
			bag = bagOf(scope, root, { text: root.firstChild, value: undefined });
		}
		if (bag.value !== value) {
			setRenderText(bag.text, value);
			bag.value = value;
		}
	}) as ComponentBody<any>;
}

interface TestHotContext {
	data?: Record<string, unknown>;
	dispose(callback: (data: Record<string, unknown>) => void): void;
	accept(callback?: (module: Record<string, ComponentBody<any>> | undefined) => void): void;
	invalidate(): void;
}

type HmrTestOptions = { hmr?: 'vite' | 'webpack'; hot?: TestHotContext; dev?: boolean };

async function compileHmrComponent(
	source: string,
	exportName = 'App',
	filename?: string,
	modules?: Record<string, Record<string, unknown>>,
	options?: HmrTestOptions,
): Promise<ComponentBody<any>> {
	return (await compileHmrModule(source, [exportName], filename, modules, options))[exportName];
}

/** Evaluates compiled output and returns the namespace of `exportNames`. */
async function compileHmrModule(
	source: string,
	exportNames: readonly string[],
	filename = '/src/App.tsrx',
	modules: Record<string, Record<string, unknown>> = {},
	options: HmrTestOptions = {},
): Promise<Record<string, any>> {
	const [{ compile }, runtime, internalRuntime] = await Promise.all([
		import('octane/compiler'),
		import('../src/index.js'),
		import('octane/internal/client'),
	]);
	const code = compile(source, filename, { hmr: options.hmr ?? 'webpack', dev: options.dev }).code;
	// Export clauses name the module binding behind a renamed export, including
	// an anonymous default export, which has no authored binding.
	const locals = new Map<string, string>();
	for (const [, clause] of code.matchAll(/^export\s*\{([^}]*)\};?\s*$/gm)) {
		for (const specifier of clause.split(',')) {
			const [local, exported = local] = specifier.trim().split(/\s+as\s+/);
			if (local) locals.set(exported, local);
		}
	}
	const namespace = exportNames.map((name) => {
		if (name === 'default' && !locals.has(name)) {
			throw new Error('The compiled module has no default export binding');
		}
		return `${JSON.stringify(name)}: ${locals.get(name) ?? name}`;
	});
	const transformed =
		code
			.replace(
				/^import\s*\{([^}]*)\}\s*from\s*(['"])octane(\/internal\/client)?\2;/gm,
				(_match: string, imports: string, _quote: string, internal: string | undefined) => {
					const properties = imports
						.split(',')
						.map((specifier) => specifier.trim().replace(/\s+as\s+/, ': '))
						.join(', ');
					return `const { ${properties} } = ${internal ? 'internalRuntime' : 'runtime'};`;
				},
			)
			.replace(
				/^import\s*\{([\s\S]*?)\}\s*from\s*(['"])(\.\.?\/[^'"]+|octane\/signals(?:\/client)?)\2;/gm,
				(_match: string, imports: string, _quote: string, request: string) => {
					const properties = imports
						.split(',')
						.map((specifier) => specifier.trim().replace(/\s+as\s+/, ': '))
						.join(', ');
					return `const { ${properties} } = modules[${JSON.stringify(request)}];`;
				},
			)
			.replace(/\bexport (let|const) /g, '$1 ')
			// Verbatim return-JSX functions emit `function X … export { X };`
			// instead of `export let X = …`; drop the list form the same way.
			.replace(/^export\s*\{[^}]*\};?\s*$/gm, '')
			.replaceAll('import.meta.webpackHot', 'hot')
			.replaceAll('import.meta.hot', 'hot') + `\nreturn { ${namespace.join(', ')} };`;
	const hot = options.hot ?? {
		data: undefined,
		dispose() {},
		accept() {},
		invalidate() {},
	};
	return Function(
		'runtime',
		'internalRuntime',
		'hot',
		'modules',
		transformed,
	)(runtime, internalRuntime, hot, modules);
}

/**
 * One webpack module across successive saves: each `load` runs the previous
 * evaluation's dispose handler, then evaluates the edit, which hands every
 * export to its canonical wrapper and invalidates when one declines.
 * `accepted` reports whether the latest evaluation is its own update boundary.
 */
function webpackHotModule(filename: string) {
	const data: Record<string, unknown> = {};
	let dispose: ((data: Record<string, unknown>) => void) | undefined;
	const module = {
		accepted: false,
		invalidated: false,
		load(source: string): Promise<ComponentBody<any>> {
			dispose?.(data);
			dispose = undefined;
			module.accepted = false;
			return compileHmrComponent(
				source,
				'App',
				filename,
				{},
				{
					hmr: 'webpack',
					hot: {
						data,
						dispose(callback) {
							dispose = callback;
						},
						accept() {
							module.accepted = true;
						},
						invalidate() {
							module.invalidated = true;
						},
					},
				},
			);
		},
	};
	return module;
}

describe('hmr — runtime wrapper', () => {
	it.each([
		{ dialect: 'vite', name: 'App', declaration: 'function App(props)' },
		{ dialect: 'webpack', name: 'App', declaration: 'function App(props)' },
		{ dialect: 'vite', name: 'module', declaration: 'function module(props)' },
		{ dialect: 'vite', name: '_$hmrModule', declaration: 'function _$hmrModule(props)' },
		// Anonymous default components, function or arrow, register under their export.
		{ dialect: 'vite', name: 'default', declaration: 'default function (props)' },
		{ dialect: 'webpack', name: 'default', declaration: 'default function (props)' },
		{ dialect: 'vite', name: 'default', declaration: 'default (props) =>' },
		{ dialect: 'webpack', name: 'default', declaration: 'default (props) =>' },
	] as const)(
		'preserves state and live events for export $declaration across consecutive $dialect replacements',
		async ({ dialect, name, declaration }) => {
			const data: Record<string, unknown> = {};
			let dispose: Parameters<TestHotContext['dispose']>[0] | undefined;
			let accept: Parameters<TestHotContext['accept']>[0];
			let invalidated = false;
			const load = async (version: number, incompatible = false) => {
				// The previous evaluation's callback receives this update. Vite then
				// keeps only the new evaluation's registration for the next save.
				const previousAccept = accept;
				dispose?.(data);
				dispose = undefined;
				accept = undefined;
				const App = await compileHmrComponent(
					`import { useState } from 'octane';
					 export ${declaration} @{
					   const [count, setCount] = useState(0);
					   ${incompatible ? "if (props.empty) return 'empty';" : ''}
					   <main><p>version ${version}</p><button onClick={() => setCount(count + 1)}>{count as string}</button></main>
					 }`,
					name,
					'/src/App.tsrx',
					{},
					{
						hmr: dialect,
						hot: {
							data,
							dispose(callback) {
								dispose = callback;
							},
							accept(callback) {
								accept = callback;
							},
							invalidate() {
								invalidated = true;
							},
						},
					},
				);
				flushSync(() => previousAccept?.({ [name]: App }));
				return App;
			};
			const r = mount(await load(1));
			try {
				r.click('button');
				r.click('button');
				for (const version of [2, 3, 4]) {
					await load(version);
					expect(r.find('p').textContent).toBe(`version ${version}`);
					expect(r.find('button').textContent).toBe(String(version));
					r.click('button');
					expect(r.find('button').textContent).toBe(String(version + 1));
				}
				expect(invalidated).toBe(false);
				if (dialect === 'vite') {
					// Vite supplies no namespace when evaluating an edit fails. Keep the
					// old boundary for recovery, but reload when its export disappears.
					accept?.(undefined);
					expect(invalidated).toBe(false);
					accept?.({});
					expect(invalidated).toBe(true);
					invalidated = false;
				}
				await load(5, true);
				expect(invalidated).toBe(true);
				expect(r.find('p').textContent).toBe('version 4');
				expect(r.find('button').textContent).toBe('5');
			} finally {
				r.unmount();
			}
		},
	);

	it.each(['constructor', '__proto__', 'toString'])(
		'can introduce an exported component named %s during a refresh',
		async (name) => {
			const hot: TestHotContext = {
				data: {},
				dispose() {},
				accept() {},
				invalidate() {
					throw new Error('Adding a component should not invalidate the existing boundary');
				},
			};
			const options = { hmr: 'vite' as const, hot };
			const initial = await compileHmrComponent(
				'export function App() @{ <p>before</p> }',
				'App',
				'/src/App.tsrx',
				{},
				options,
			);
			const r = mount(initial);
			let added: ReturnType<typeof mount> | undefined;
			try {
				const Added = await compileHmrComponent(
					`export function App() @{ <p>after</p> }
					 export function ${name}() @{ <p>added component</p> }`,
					name,
					'/src/App.tsrx',
					{},
					options,
				);
				flushSync(() => {});
				expect(r.find('p').textContent).toBe('after');
				added = mount(Added);
				expect(added.find('p').textContent).toBe('added component');
				await compileHmrComponent(
					`export function App() @{ <p>next revision</p> }
					 export function ${name}() @{ <p>updated addition</p> }`,
					name,
					'/src/App.tsrx',
					{},
					options,
				);
				flushSync(() => {});
				expect(r.find('p').textContent).toBe('next revision');
				expect(added.find('p').textContent).toBe('updated addition');
			} finally {
				added?.unmount();
				r.unmount();
			}
		},
	);

	it.each([
		['a declaration', 'label', (label: string) => `export const label = '${label}';`],
		[
			'a renamed binding',
			'value',
			(label: string) => `const value = '${label}';\nexport { value as label };`,
		],
		[
			'a destructuring',
			'label',
			(label: string) => `export const { label } = { label: '${label}' };`,
		],
	])(
		'sends a value exported by %s beside a component to its Vite importers',
		async (_form, local, exportLabel) => {
			let accept: Parameters<TestHotContext['accept']>[0];
			let invalidations = 0;
			const hot: TestHotContext = {
				data: {},
				dispose() {},
				accept(callback) {
					accept = callback;
				},
				invalidate() {
					invalidations++;
				},
			};
			const load = async (label: string, prefix: string) => {
				const previousAccept = accept;
				const module = await compileHmrModule(
					`${exportLabel(label)}
					 export function App() @{ <p>{'${prefix} ' + ${local}}</p> }`,
					['App', 'label'],
					'/src/App.tsrx',
					{},
					{ hmr: 'vite', hot },
				);
				flushSync(() => previousAccept?.(module));
				return module;
			};
			const r = mount((await load('v1', 'first')).App);
			try {
				// Importers still hold the previous evaluation's bindings. An unchanged
				// value keeps them current, so the module stays its own boundary.
				await load('v1', 'second');
				expect(r.find('p').textContent).toBe('second v1');
				expect(invalidations).toBe(0);
				// A changed value must propagate the update to those importers.
				await load('v2', 'second');
				expect(r.find('p').textContent).toBe('second v2');
				expect(invalidations).toBe(1);
			} finally {
				r.unmount();
			}
		},
	);

	it('lets webpack re-execute the importers of a module exporting values beside a component', async () => {
		const hot = webpackHotModule('/src/App.tsrx');
		const source = (label: string) =>
			`export const label = '${label}';
			 export function App() @{ <p>{label as string}</p> }`;
		const App = await hot.load(source('v1'));
		const r = mount(App);
		try {
			// A replacement cannot see what its importers last read, and comparing
			// against its previous evaluation would invalidate every re-execution.
			expect(hot.accepted).toBe(false);
			expect(await hot.load(source('v2'))).toBe(App);
			flushSync(() => {});
			expect(r.find('p').textContent).toBe('v2');
			expect(hot.accepted).toBe(false);
			expect(hot.invalidated).toBe(false);
		} finally {
			r.unmount();
		}
		// Another name for a component exports the same handed-off wrapper.
		const aliased = webpackHotModule('/src/Aliased.tsrx');
		await aliased.load(`export function App() @{ <p>app</p> }\nexport { App as Main };`);
		expect(aliased.accepted).toBe(true);
	});

	it('renders the initial component body', () => {
		const Foo = hmr(leafBody('<span class="leaf"> </span>', () => 'initial'));
		const r = mount(Foo);
		expect(r.find('.leaf').textContent).toBe('initial');
		r.unmount();
	});

	it('exposes the HMR meta via the HMR Symbol', () => {
		const Foo = hmr(((_scope: Scope, _props: any, _extra: any) => {}) as ComponentBody<any>);
		const meta = (Foo as any)[HMR];
		expect(meta).toBeDefined();
		expect(typeof meta.update).toBe('function');
		expect(meta.liveBlocks instanceof Set).toBe(true);
	});

	it('declines a handoff for a hookless inline child so the bundler can reload safely', async () => {
		// A same-module hookless child renders into its parent's element without a
		// range of its own, so there is nothing its replacement could reset.
		const source = (version: number) =>
			`export function Leaf() @{ <b>leaf v${version}</b> }
			 export function App() @{ <div><Leaf /></div> }`;
		const hot = webpackHotModule('/src/App.tsrx');
		const r = mount(await hot.load(source(1)));
		try {
			expect(r.find('b').textContent).toBe('leaf v1');
			await hot.load(source(2));
			expect(hot.invalidated).toBe(true);
		} finally {
			r.unmount();
		}
	});

	it('forwards direct calls verbatim and keeps later hot updates working', () => {
		const calls: unknown[][] = [];
		const initial = function (this: unknown, ...args: unknown[]) {
			calls.push([this, ...args]);
			return `v1/${args.length}`;
		};
		const renderRow = hmr(initial as unknown as ComponentBody<any>) as unknown as (
			...args: unknown[]
		) => unknown;
		let blockReads = 0;
		const lookalike = {
			get block() {
				blockReads++;
				return undefined;
			},
		};
		const receiver = { renderRow };

		// Arguments in the render-call positions are ordinary values here: an
		// index, a null placeholder while nothing renders, or an object whose
		// `block` getter belongs to the caller.
		expect(renderRow('a', 0)).toBe('v1/2');
		expect(renderRow('b', null)).toBe('v1/2');
		expect(renderRow('c', lookalike, 'x', 'y')).toBe('v1/4');
		expect(receiver.renderRow('d')).toBe('v1/1');
		expect(calls).toEqual([
			[undefined, 'a', 0],
			[undefined, 'b', null],
			[undefined, 'c', lookalike, 'x', 'y'],
			[receiver, 'd'],
		]);
		expect(blockReads).toBe(0);

		const next = (...args: unknown[]) => `v2/${args.join(',')}`;
		expect((renderRow as any)[HMR].update(hmr(next as unknown as ComponentBody<any>))).toBe(true);
		expect(renderRow('e', 1, 'x', 'y')).toBe('v2/e,1,x,y');
	});

	it('update() swaps the body of live blocks + re-renders', () => {
		const v1 = leafBody('<span class="leaf v1"> </span>', () => 'A');
		const v2 = leafBody('<span class="leaf v2"> </span>', () => 'B');

		const Foo = hmr(v1);
		const r = mount(Foo);
		expect(r.find('.leaf').textContent).toBe('A');
		expect(r.find('.leaf').classList.contains('v1')).toBe(true);

		// Simulate what `import.meta.hot.accept` does: hand `update` a wrapper
		// built around the new fn. The wrapper unwraps before storing.
		const NewFoo = hmr(v2);
		flushSync(() => {
			(Foo as any)[HMR].update(NewFoo);
		});
		expect(r.find('.leaf').textContent).toBe('B');
		expect(r.find('.leaf').classList.contains('v2')).toBe(true);

		r.unmount();
	});

	it.each([
		[
			'a template with several roots',
			'<><p id="lede">{TEXT}</p><output>{count as string}</output></>',
		],
		['a single root', '<p id="lede">{TEXT}<output>{count as string}</output></p>'],
	])('keeps the outgoing output until the re-render commits (%s)', async (_name, template) => {
		const source = (text: string) => `
				import { useState } from 'octane';
				export function App(props) @{
					const [count, setCount] = useState(0);
					props.expose(setCount);
					props.probe();
					${template.replace('{TEXT}', `{'${text}'}`)}
				}
			`;
		const initial = await compileHmrComponent(source('before'));
		const updated = await compileHmrComponent(source('after'));
		let setCount!: (value: number) => void;
		let armed = false;
		const during: { records: MutationRecord[]; text: string }[] = [];
		const observer = new MutationObserver(() => {});
		let container!: HTMLElement;
		const probe = () => {
			if (armed) during.push({ records: observer.takeRecords(), text: container.textContent! });
		};
		const r = mount(initial, { expose: (setter: typeof setCount) => (setCount = setter), probe });
		container = r.container;
		try {
			flushSync(() => setCount(7));
			const output = r.find('output');
			observer.observe(container, {
				subtree: true,
				childList: true,
				characterData: true,
				attributes: true,
			});
			armed = true;
			flushSync(() => {
				expect((initial as any)[HMR].update(updated)).toBe(true);
			});
			// Its re-render rendered over the outgoing output and wrote none of it.
			expect(during).toEqual([{ records: [], text: 'before7' }]);
			expect(container.textContent).toBe('after7');
			expect(r.find('output')).not.toBe(output);
			flushSync(() => setCount(8));
			expect(r.find('output').textContent).toBe('8');
		} finally {
			observer.disconnect();
			r.unmount();
		}
	});

	it('replaces compiled static output while preserving hook state', async () => {
		const initial = await compileHmrComponent(`
			import { useState } from 'octane';
			export function App(props) @{
				const [count, setCount] = useState(0);
				props.expose(setCount);
				<main><p id="lede">before</p><output>{count as string}</output></main>
			}
		`);
		const updated = await compileHmrComponent(`
			import { useState } from 'octane';
			export function App(props) @{
				const [count, setCount] = useState(0);
				props.expose(setCount);
				<main><p id="lede">after</p><output>{count as string}</output></main>
			}
		`);
		let setCount!: (value: number | ((current: number) => number)) => void;
		const r = mount(initial, { expose: (setter: typeof setCount) => (setCount = setter) });
		flushSync(() => setCount(7));

		flushSync(() => {
			expect((initial as any)[HMR].update(updated)).toBe(true);
		});

		expect(r.find('#lede').textContent).toBe('after');
		expect(r.find('output').textContent).toBe('7');
		r.unmount();
	});

	it('replaces compiled static output after hydration', async () => {
		const initial = await compileHmrComponent(`
			export function App() @{
				<main><p id="lede">before</p></main>
			}
		`);
		const updated = await compileHmrComponent(`
			export function App() @{
				<main><p id="lede">after</p></main>
			}
		`);
		const container = document.createElement('div');
		container.innerHTML = '<!--3--><main><p id="lede">before</p></main>';
		document.body.appendChild(container);
		const adopted = container.firstElementChild;
		const root = hydrateRoot(container, initial);
		flushSync(() => {});
		expect(container.firstElementChild).toBe(adopted);

		flushSync(() => {
			expect((initial as any)[HMR].update(updated)).toBe(true);
		});

		expect(container.querySelector('#lede')?.textContent).toBe('after');
		root.unmount();
		container.remove();
	});

	it('refreshes a split Hydrate child with current captured props', async () => {
		const filename = '/src/HydrateHmr.tsrx';
		const query = './HydrateHmr.tsrx?octane-hydrate=0';
		const source = (step: number) => `
			import { Hydrate } from 'octane';
			import { load } from 'octane/hydration';
			export function App({ label, ready }) @{
				<Hydrate when={load()}><span ref={ready}>{label as string} step${step}</span></Hydrate>
			}
		`;
		const [initial, firstEdit, secondEdit] = await Promise.all(
			[0, 1, 2].map((step) =>
				compileHmrComponent(source(step), 'default', filename + '?octane-hydrate=0'),
			),
		);
		const server = loadCompiledFixtureSource(source(0), {
			id: filename,
			mode: 'server',
			compileOptions: { hmr: false },
		});
		const client = loadCompiledFixtureSource(source(0), {
			id: filename,
			mode: 'client',
			compileOptions: { hmr: false },
			runtimeModules: { [query]: { default: initial } },
		});
		const ready = vi.fn();
		const props = { label: 'captured', ready };
		const container = document.createElement('div');
		container.innerHTML = renderToString(server.App, props).html;
		const serverNode = container.querySelector('span');
		expect(serverNode?.textContent).toBe('captured step0');
		document.body.append(container);
		const errors: unknown[] = [];
		const root = hydrateRoot(container, client.App, props, {
			onUncaughtError: (error) => errors.push(error),
		});
		try {
			await vi.waitFor(() => expect(ready).toHaveBeenCalledWith(serverNode));
			expect(container.querySelector('span')).toBe(serverNode);
			flushSync(() => expect((initial as any)[HMR].update(firstEdit)).toBe(true));
			expect(container.textContent).toBe('captured step1');
			flushSync(() => root.render(client.App, { label: 'fresh', ready }));
			expect(container.textContent).toBe('fresh step1');
			flushSync(() => expect((initial as any)[HMR].update(secondEdit)).toBe(true));
			expect(container.textContent).toBe('fresh step2');
			expect(errors).toEqual([]);
		} finally {
			root.unmount();
			container.remove();
		}
	});

	it('mounts a component call introduced by a compiled update', async () => {
		const initial = await compileHmrComponent(`
			export function App() @{
				<main><h1>octane</h1></main>
			}
		`);
		const updated = await compileHmrComponent(`
			function Child() @{
				<p id="child">CHILD ONE</p>
			}
			export function App() @{
				<main><h1>octane</h1><Child /></main>
			}
		`);
		const r = mount(initial);

		expect(() => {
			flushSync(() => {
				expect((initial as any)[HMR].update(updated)).toBe(true);
			});
		}).not.toThrow();

		expect(r.find('#child').textContent).toBe('CHILD ONE');
		r.unmount();
	});

	// A component invoked as a plain function (`Row({ … })`) reaches the HMR
	// wrapper without a scope. The wrapper must stay call-transparent — the
	// wrapped module renders — and an edit still refreshes the call site's
	// output through the CALLER's update, exactly as the emitted accept block
	// drives it (callee first, then the caller whose new body closes over the
	// new callee).
	it('renders and refreshes a direct plain-function component call', async () => {
		const v1 = `/** @jsxImportSource octane */
			export function Row(props: { label: string }) {
				if (props.label === '') return <li className="row empty">(empty)</li>;
				return <li className="row">v1:{props.label}</li>;
			}
			export function App(props: { labels: string[] }) {
				return <ul className="rows">{props.labels.map((label) => Row({ label }))}</ul>;
			}
		`;
		const initialRow = await compileHmrComponent(v1, 'Row', '/src/App.tsx');
		const initial = await compileHmrComponent(v1, 'App', '/src/App.tsx');
		const v2 = v1.replace('v1:', 'v2:').replace('(empty)', '(none)');
		const updatedRow = await compileHmrComponent(v2, 'Row', '/src/App.tsx');
		const updated = await compileHmrComponent(v2, 'App', '/src/App.tsx');

		const r = mount(initial, { labels: ['a', ''] });
		expect(r.findAll('.row').map((el) => el.textContent)).toEqual(['v1:a', '(empty)']);

		flushSync(() => {
			// The direct-call-only component has no live blocks of its own; its
			// update must still succeed so the module is not force-reloaded.
			expect((initialRow as any)[HMR].update(updatedRow)).toBe(true);
			expect((initial as any)[HMR].update(updated)).toBe(true);
		});

		expect(r.findAll('.row').map((el) => el.textContent)).toEqual(['v2:a', '(none)']);
		r.unmount();
	});

	it('refreshes a return-JSX helper called directly with positional arguments', async () => {
		// Production has no wrapper, so each call must see exactly the arguments
		// it was given. The index in the second position must not break the edit.
		const source = (version: number) => `/** @jsxImportSource octane */
			export function renderRow(item: string, index: number, ...rest: string[]) {
				return <li key={item} className="row">{'v${version} ' + item + ' #' + index + ' +' + rest.length + ' ' + rest.join('|')}</li>;
			}
			export function App(props: { items: string[] }) {
				return (
					<ul>
						{props.items.map((item, index) =>
							index === 0 ? renderRow(item, index) : renderRow(item, index, 'x', 'y'),
						)}
					</ul>
				);
			}
		`;
		const hot = webpackHotModule('/src/App.tsx');
		const r = mount(await hot.load(source(1)), { items: ['a', 'b'] });
		try {
			expect(r.findAll('.row').map((el) => el.textContent)).toEqual([
				'v1 a #0 +0 ',
				'v1 b #1 +2 x|y',
			]);
			await hot.load(source(2));
			flushSync(() => {});
			expect(hot.invalidated).toBe(false);
			expect(r.findAll('.row').map((el) => el.textContent)).toEqual([
				'v2 a #0 +0 ',
				'v2 b #1 +2 x|y',
			]);
		} finally {
			r.unmount();
		}
	});

	// The helper's file accepts its own edit. Its rendered body redraws at once. A
	// direct call belongs to the caller, so it shows the edit on the caller's next
	// render, as a call of a returned-JSX declaration does.
	it.each([
		[
			'a template arrow',
			(v: number) => `export const show = (l: string) => @{ <i>{'v${v} ' + l}</i> };`,
		],
		[
			'a template declaration',
			(v: number) => `export function show(l: string) @{ <i>{'v${v} ' + l}</i> }`,
		],
		[
			'a returned-JSX declaration',
			(v: number) => `export function show(l: string) { return <i>{'v${v} ' + l}</i>; }`,
		],
	])('refreshes %s of another file, rendered and called', async (_name, source) => {
		const load = (version: number) =>
			compileHmrComponent(source(version), 'show', '/src/helper.tsrx');
		const show = await load(1);
		const App = await compileHmrComponent(
			`import { show } from './helper.tsrx';
			export function App(props: { label: string }) @{
				<div>{show}<u>{show(props.label)}</u></div>
			}`,
			'App',
			'/src/App.tsrx',
			{ './helper.tsrx': { show } },
		);
		const texts = () => r.findAll('i').map((el) => el.textContent!.slice(0, 4));
		const r = mount(App, { label: 'a' });
		try {
			expect(texts()).toEqual(['v1 [', 'v1 a']);
			const updated = await load(2);
			flushSync(() => {
				expect((show as any)[HMR].update(updated)).toBe(true);
			});
			expect(texts()).toEqual(['v2 [', 'v1 a']);
			r.update(App, { label: 'b' });
			expect(texts()).toEqual(['v2 [', 'v2 b']);
		} finally {
			r.unmount();
		}
	});

	it('refreshes a component in a root that fell back from hydration', async () => {
		// The server rendered the other arm, a mismatch with no boundary around
		// it, so the whole root renders on the client, as in React 19, and none
		// of the server's nodes stay. The hook keeps Leaf a component with a
		// Block of its own, which a handoff resets.
		const source = (label: string) => `
			import { useState } from 'octane';
			export function Leaf() @{
				useState(0);
				<i>{'${label}'}</i>
			}
			function Em() @{
				<em>{'e'}</em>
			}
			export function App(props: { server?: boolean }) @{
				<div>
					@if (props.server) {
						<>
							<b>{'server'}</b>
							<Em />
						</>
					} @else {
						<>
							<Leaf />
							<Em />
						</>
					}
				</div>
			}
		`;
		const filename = '/src/Rebuilt.tsrx';
		const server = loadCompiledFixtureSource(source('v1'), { id: filename, mode: 'server' });
		const container = document.createElement('div');
		container.innerHTML = renderToString(server.App, { server: true }).html;
		document.body.appendChild(container);
		const serverNodes = [...container.querySelectorAll('*')];
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const hot = webpackHotModule(filename);
		const recoverable: unknown[] = [];
		const root = hydrateRoot(
			container,
			await hot.load(source('v1')),
			{},
			{
				onRecoverableError: (error) => recoverable.push(error),
			},
		);
		const children = () => Array.from(container.firstElementChild!.children, (el) => el.outerHTML);
		try {
			flushSync(() => {});
			expect(children()).toEqual(['<i>v1</i>', '<em>e</em>']);
			expect(serverNodes.filter((node) => node.isConnected)).toEqual([]);

			await hot.load(source('v2'));
			flushSync(() => {});
			expect(hot.invalidated).toBe(false);
			expect(children()).toEqual(['<i>v2</i>', '<em>e</em>']);
			expect(recoverable).toHaveLength(1);
		} finally {
			root.unmount();
			container.remove();
			errSpy.mockRestore();
		}
	});

	it('refreshes a component that a hydration fallback rendered past the server arm', async () => {
		// The server arm ends after its Em; the client's adds a Leaf, a mismatch
		// with no boundary around it, so the whole root renders on the client.
		// A handoff then resets the Leaf alone.
		const source = (label: string) => `
			import { useState } from 'octane';
			export function Leaf() @{
				useState(0);
				<i>{'${label}'}</i>
			}
			function Em() @{
				<em>{'e'}</em>
			}
			export function App(props: { server?: boolean }) @{
				<div>
					@if (props.server) {
						<>
							<Em />
						</>
					} @else {
						<>
							<Em />
							<Leaf />
						</>
					}
				</div>
			}
		`;
		const filename = '/src/Appended.tsrx';
		const server = loadCompiledFixtureSource(source('v1'), { id: filename, mode: 'server' });
		const container = document.createElement('div');
		container.innerHTML = renderToString(server.App, { server: true }).html;
		document.body.appendChild(container);
		const serverNodes = [...container.querySelectorAll('*')];
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const hot = webpackHotModule(filename);
		const recoverable: unknown[] = [];
		const root = hydrateRoot(
			container,
			await hot.load(source('v1')),
			{},
			{
				onRecoverableError: (error) => recoverable.push(error),
			},
		);
		const children = () => Array.from(container.firstElementChild!.children, (el) => el.outerHTML);
		try {
			flushSync(() => {});
			expect(children()).toEqual(['<em>e</em>', '<i>v1</i>']);
			expect(serverNodes.filter((node) => node.isConnected)).toEqual([]);

			await hot.load(source('v2'));
			flushSync(() => {});
			expect(hot.invalidated).toBe(false);
			expect(children()).toEqual(['<em>e</em>', '<i>v2</i>']);
			expect(recoverable).toHaveLength(1);
		} finally {
			root.unmount();
			container.remove();
			errSpy.mockRestore();
		}
	});

	it('refreshes a compiled child in place without duplicating its single root', async () => {
		const initialChild = await compileHmrComponent(
			`
				import { useState } from 'octane';
				export function Child(props) @{
					const [count, setCount] = useState(0);
					props.expose(setCount);
					<p class="child">before:{count as string}</p>
				}
			`,
			'Child',
			'/src/Child.tsrx',
		);
		const updatedChild = await compileHmrComponent(
			`
				import { useState } from 'octane';
				export function Child(props) @{
					const [count, setCount] = useState(0);
					props.expose(setCount);
					<p class="child">after:{count as string}</p>
				}
			`,
			'Child',
			'/src/Child.tsrx',
		);
		const App = await compileHmrComponent(
			`
				import { Child } from './Child.tsrx';
				export function App(props) @{
					<main><Child expose={props.expose} /></main>
				}
			`,
			'App',
			'/src/App.tsrx',
			{ './Child.tsrx': { Child: initialChild } },
		);
		let setCount!: (value: number | ((current: number) => number)) => void;
		const r = mount(App, { expose: (setter: typeof setCount) => (setCount = setter) });
		flushSync(() => setCount(3));

		flushSync(() => {
			expect((initialChild as any)[HMR].update(updatedChild)).toBe(true);
		});

		expect(r.findAll('.child')).toHaveLength(1);
		expect(r.find('.child').textContent).toBe('after:3');
		r.unmount();
	});

	// Each has a single root, which its refresh replaces. They all do it in one commit,
	// in the order in which the file defines them.
	it.each([
		['the first one', ['First', 'Second']],
		['the second one', ['Second', 'First']],
	])(
		'refreshes components beside each other, if the file defines %s first',
		async (_name, order) => {
			const source = (text: string) => `
			import { useState } from 'octane';
			export function First() @{
				const [count, setCount] = useState(0);
				<p onClick={() => setCount(count + 1)}>{'${text} first ' + count}</p>
			}
			export function Second() @{ <b>${text} second</b> }
		`;
			const initial = await compileHmrModule(source('old'), order, '/src/Two.tsrx');
			const updated = await compileHmrModule(source('new'), order, '/src/Two.tsrx');
			const App = await compileHmrComponent(
				`
				import { First, Second } from './Two.tsrx';
				export function App() @{ <main><First /><Second /><First /></main> }
			`,
				'App',
				'/src/App.tsrx',
				{ './Two.tsrx': initial },
			);
			const r = mount(App);
			r.click('p');
			expect(r.find('main').textContent).toBe('old first 1old secondold first 0');

			flushSync(() => {
				for (const name of order) {
					expect((initial[name] as any)[HMR].update(updated[name])).toBe(true);
				}
			});
			expect(r.find('main').textContent).toBe('new first 1new secondnew first 0');
			r.click('p');
			expect(r.find('main').textContent).toBe('new first 2new secondnew first 0');
			r.unmount();
		},
	);

	it('keeps a refreshed child hidden until its Activity reveals', async () => {
		const initialChild = await compileHmrComponent(
			`
				export function Child() @{
					<p class="child">before</p>
				}
			`,
			'Child',
			'/src/Child.tsrx',
		);
		const updatedChild = await compileHmrComponent(
			`
				export function Child() @{
					<section class="child">after</section>
				}
			`,
			'Child',
			'/src/Child.tsrx',
		);
		const App = await compileHmrComponent(
			`
				import { Activity } from 'octane';
				import { Child } from './Child.tsrx';
				export function App(props) @{
					<Activity mode={props.mode}><Child /></Activity>
				}
			`,
			'App',
			'/src/App.tsrx',
			{ './Child.tsrx': { Child: initialChild } },
		);
		const r = mount(App, { mode: 'hidden' });

		flushSync(() => {
			expect((initialChild as any)[HMR].update(updatedChild)).toBe(true);
		});

		expect(r.findAll('.child')).toHaveLength(1);
		expect(r.find('.child').tagName).toBe('SECTION');
		expect(r.find('.child').textContent).toBe('after');
		expect((r.find('.child') as HTMLElement).style.display).toBe('none');

		r.update(App, { mode: 'visible' });
		expect((r.find('.child') as HTMLElement).style.display).toBe('');
		r.unmount();
	});

	it.each([
		{
			construct: '@if branch',
			setup: `const [value, setValue] = useState(true);`,
			output: `@if (value) { <Child /> } @else { <span id="fallback">fallback</span> }`,
			next: false,
		},
		{
			construct: '@switch branch',
			setup: `const [value, setValue] = useState('child');`,
			output: `
				@switch (value) {
					@case 'child': { <Child /> }
					@default: { <span id="fallback">fallback</span> }
				}
			`,
			next: 'fallback',
		},
		{
			construct: '@for item',
			setup: `const [value, setValue] = useState([{ id: 'child' }]);`,
			output: `
				@for (const item of value; key item.id) { <Child /> }
				@empty { <span id="fallback">fallback</span> }
			`,
			next: [],
		},
	])('falls back to reload when a hot child is the sole root of an $construct', async (test) => {
		const initialChild = await compileHmrComponent(
			`
				export function Child() @{
					<p id="child">before</p>
				}
			`,
			'Child',
			'/src/Child.tsrx',
		);
		const updatedChild = await compileHmrComponent(
			`
				export function Child() @{
					<p id="child">after</p>
				}
			`,
			'Child',
			'/src/Child.tsrx',
		);
		const App = await compileHmrComponent(
			`
				import { useState } from 'octane';
				import { Child } from './Child.tsrx';
				export function App(props) @{
					${test.setup}
					props.expose(setValue);
					<main>
						${test.output}
					</main>
				}
			`,
			'App',
			'/src/App.tsrx',
			{ './Child.tsrx': { Child: initialChild } },
		);
		let setValue!: (value: unknown) => void;
		const r = mount(App, { expose: (setter: typeof setValue) => (setValue = setter) });

		expect((initialChild as any)[HMR].update(updatedChild)).toBe(false);
		expect(r.find('#child').textContent).toBe('before');
		expect(() => flushSync(() => setValue(test.next))).not.toThrow();
		expect(r.find('#fallback').textContent).toBe('fallback');
		expect(r.findAll('#child')).toHaveLength(0);
		r.unmount();
	});

	it('refreshes a compiled child that borrows the root container range', async () => {
		const initialChild = await compileHmrComponent(
			`
				import { useState } from 'octane';
				export function Child(props) @{
					const [count, setCount] = useState(0);
					props.expose(setCount);
					<p>before:{count as string}</p>
				}
			`,
			'Child',
			'/src/Child.tsrx',
		);
		const updatedChild = await compileHmrComponent(
			`
				import { useState } from 'octane';
				export function Child(props) @{
					const [count, setCount] = useState(0);
					props.expose(setCount);
					<section>after:{count as string}</section>
				}
			`,
			'Child',
			'/src/Child.tsrx',
		);
		const App = await compileHmrComponent(
			`
				import { Child } from './Child.tsrx';
				export function App(props) @{
					<Child expose={props.expose} />
				}
			`,
			'App',
			'/src/App.tsrx',
			{ './Child.tsrx': { Child: initialChild } },
		);
		let setCount!: (value: number | ((current: number) => number)) => void;
		const r = mount(App, { expose: (setter: typeof setCount) => (setCount = setter) });
		flushSync(() => setCount(4));
		const [block] = (initialChild as any)[HMR].liveBlocks as Set<Scope['block']>;
		expect(block.startMarker).toBeNull();
		expect(block.endMarker).toBeNull();
		expect(block.exclusiveMarkers).toBe(true);

		flushSync(() => {
			expect((initialChild as any)[HMR].update(updatedChild)).toBe(true);
		});

		expect(r.find('section').textContent).toBe('after:4');
		r.unmount();
	});

	it('publishes edited memo and effect closures during refresh', async () => {
		const initial = await compileHmrComponent(`
			import { useLayoutEffect, useMemo } from 'octane';
			export function App(props) @{
				const label = useMemo(() => 'memo before', []);
				useLayoutEffect(() => {
					props.log('mount before');
					return () => props.log('cleanup before');
				}, []);
				<p>{label as string}</p>
			}
		`);
		const updated = await compileHmrComponent(`
			import { useLayoutEffect, useMemo } from 'octane';
			export function App(props) @{
				const label = useMemo(() => 'memo after', []);
				useLayoutEffect(() => {
					props.log('mount after');
					return () => props.log('cleanup after');
				}, []);
				<p>{label as string}</p>
			}
		`);
		const log: string[] = [];
		const r = mount(initial, { log: (entry: string) => log.push(entry) });
		expect(log.splice(0)).toEqual(['mount before']);

		flushSync(() => {
			expect((initial as any)[HMR].update(updated)).toBe(true);
		});

		expect(r.find('p').textContent).toBe('memo after');
		expect(log.splice(0)).toEqual(['cleanup before', 'mount after']);
		r.unmount();
	});

	// #3479: a Strong module's development build registers each component's
	// long-task advice as it evaluates, so the edited module's registrations
	// replace the earlier version's, including for a component left with none.
	it('replaces the long-task advice an earlier Strong module version registered', async () => {
		let clock = 0;
		const modules = {
			'./clock': {
				record() {},
				work(ms: number) {
					clock += ms;
				},
			},
		};
		const source = (effects: string) => `'use strong';
import { useEffect } from 'octane';
import { record, work } from './clock';
export function App(props: { steps: number }) @{
	useEffect(() => {
		let x = 0;
		for (let i = 0; i < props.steps; i++) x = (x * 31 + i) % 1000003;
		record(x);
	});${effects}
	<p>{String(props.steps)}</p>
}`;
		const options = { hmr: 'vite', dev: true } as const;
		const load = (effects: string) =>
			compileHmrComponent(source(effects), 'App', '/src/Notes.tsrx', modules, options);
		const nodeEnv = process.env.NODE_ENV;
		process.env.NODE_ENV = 'development';
		vi.spyOn(Date, 'now').mockImplementation(() => clock);
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			// One effect: the advice names its loop.
			const initial = await load('');
			const r = mount(initial, { steps: 10 });
			flushEffects();
			// A second, slow effect: the warning cannot tell which effect ran.
			const updated = await load('\n\tuseEffect(() => work(80));');
			flushSync(() => {
				expect((initial as any)[HMR].update(updated)).toBe(true);
			});
			flushEffects();
			r.unmount();
			expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([
				expect.stringContaining(
					'took 80 ms. The page cannot respond to input during a task over 50 ms. Make the work cheaper, split it up, or move it into a `module worker` block.',
				),
			]);
		} finally {
			process.env.NODE_ENV = nodeEnv;
			vi.restoreAllMocks();
		}
	});

	it('publishes an edited signal declaration closure during refresh', async () => {
		const modules = { 'octane/signals': await import('octane/signals') };
		const source = (suffix: string) => `
			import { derived$ } from 'octane/signals';
			export function App(props) @{
				const label$ = derived$(() => props.label + '${suffix}');
				<p>{label$.get() as string}</p>
			}
		`;
		const initial = await compileHmrComponent(source(' before'), 'App', '/src/App.tsrx', modules);
		const updated = await compileHmrComponent(source(' after'), 'App', '/src/App.tsrx', modules);
		const r = mount(initial, { label: 'a' });
		expect(r.find('p').textContent).toBe('a before');

		// The captured props are unchanged, but the edited closure replaces the old one.
		flushSync(() => {
			expect((initial as any)[HMR].update(updated)).toBe(true);
		});

		expect(r.find('p').textContent).toBe('a after');
		r.unmount();
	});

	it('keeps hook-owned resources active while replacing render-owned output', async () => {
		const initial = await compileHmrComponent(`
			import { useEffectEvent } from 'octane';
			export function App(props) @{
				const record = useEffectEvent(() => props.log('before'));
				<button onClick={record}>before</button>
			}
		`);
		const updated = await compileHmrComponent(`
			import { useEffectEvent } from 'octane';
			export function App(props) @{
				const record = useEffectEvent(() => props.log('after'));
				<button onClick={record}>after</button>
			}
		`);
		const log: string[] = [];
		const r = mount(initial, { log: (entry: string) => log.push(entry) });
		r.click('button');

		flushSync(() => {
			expect((initial as any)[HMR].update(updated)).toBe(true);
		});
		r.click('button');

		expect(r.find('button').textContent).toBe('after');
		expect(log).toEqual(['before', 'after']);
		r.unmount();
	});

	it('detaches outgoing refs before attaching refreshed output', async () => {
		const initial = await compileHmrComponent(`
			export function App(props) @{
				<div ref={props.track}>before</div>
			}
		`);
		const updated = await compileHmrComponent(`
			export function App(props) @{
				<span ref={props.track}>after</span>
			}
		`);
		const seen: Array<string | null> = [];
		const r = mount(initial, {
			track: (node: Element | null) => seen.push(node?.tagName ?? null),
		});
		expect(seen.splice(0)).toEqual(['DIV']);

		flushSync(() => {
			expect((initial as any)[HMR].update(updated)).toBe(true);
		});

		expect(r.find('span').textContent).toBe('after');
		expect(seen.splice(0)).toEqual([null, 'SPAN']);
		r.unmount();
	});

	it('rejects an update whose compiled output ABI is incompatible', () => {
		const v1 = leafBody('<span class="leaf"> </span>', () => 'committed');
		const v2 = leafBody('<span class="leaf"> </span>', () => 'incompatible');
		(v2 as any).__octaneReturnedOutput = true;

		const Foo = hmr(v1);
		const r = mount(Foo);
		let accepted = true;
		flushSync(() => {
			accepted = (Foo as any)[HMR].update(hmr(v2));
		});
		expect(accepted).toBe(false);
		expect((Foo as any)[HMR].fn).toBe(v1);
		expect(r.find('.leaf').textContent).toBe('committed');
		r.unmount();
	});

	it('reloads instead of swapping a memo template body that gains or loses an early return', async () => {
		const hot = webpackHotModule('/src/App.tsrx');
		const source = (guard: string, label: string) =>
			`import { memo } from 'octane';
			 export const Panel = memo(function Panel({ shown }: { shown: boolean }) @{
				${guard}
				<p>{'${label}'}</p>
			 });
			 export function App() @{ <main><Panel shown={true} /></main> }`;
		const App = await hot.load(source('if (!shown) return null;', 'v1'));
		const r = mount(App);
		try {
			expect(r.find('p').textContent).toBe('v1');
			for (const [guard, label] of [
				['', 'v2'],
				['if (!shown) return null;', 'v3'],
			]) {
				hot.invalidated = false;
				await hot.load(source(guard, label));
				flushSync(() => {});
				expect(hot.invalidated).toBe(true);
				// The declined body is not reused; App mounts the replacement wrapper fresh.
				expect(r.find('p').textContent).toBe(label);
			}
		} finally {
			r.unmount();
		}
	});

	it('preserves hook state across update() — stable Symbol.for keys', () => {
		// Both bodies use the SAME hook symbol (simulating the compiler's
		// `Symbol.for('octane:file.tsrx:Foo.useState#0')`-stable emit).
		const HOOK_SYM = Symbol.for('octane:hmr.test.ts:Counter.useState#0');
		const v1 = leafBody('<span class="leaf"> </span>', () => {
			const [n] = useState(0, HOOK_SYM as any);
			return 'v1:' + n;
		});
		const bump = template('<button class="leaf" id="bump"> </button>');
		const v2: ComponentBody<any> = ((_props: any, scope: Scope) => {
			const [n, setN] = useState(0, HOOK_SYM as any);
			let bag = scope.slots[0];
			if (bag === undefined) {
				const root = clone(bump) as HTMLButtonElement;
				// The click reads the latest setter from the bag.
				root.onclick = () => bag.setN((c: number) => c + 1);
				bag = bagOf(scope, root, { text: root.firstChild, value: undefined, setN });
			}
			bag.setN = setN;
			const value = 'v2:' + n;
			if (bag.value !== value) {
				setRenderText(bag.text, value);
				bag.value = value;
			}
		}) as ComponentBody<any>;

		const Counter = hmr(v1);
		const r = mount(Counter);
		expect(r.find('.leaf').textContent).toBe('v1:0');

		// First push state forward via a "new module" v1' that increments.
		// We achieve that here by swapping to v2 (which uses the same Symbol),
		// bumping via click, then swapping back to v1.
		flushSync(() => {
			(Counter as any)[HMR].update(hmr(v2));
		});
		expect(r.find('.leaf').textContent).toBe('v2:0');
		// Click to bump the state.
		r.click('#bump');
		expect(r.find('.leaf').textContent).toBe('v2:1');

		// Now swap BACK to v1 — the state should still be 1 (NOT reset to 0),
		// proving the hooks Map survived the body swap because both versions
		// used the same Symbol.for() key.
		flushSync(() => {
			(Counter as any)[HMR].update(hmr(v1));
		});
		expect(r.find('.leaf').textContent).toBe('v1:1');

		r.unmount();
	});

	it('refreshes null-guarded output but declines incompatible returned-value edits', async () => {
		const direct = await compileHmrComponent(
			`export function Foo(p) @{ <span>{p.label as string}</span> }`,
			'Foo',
		);
		const mixed = await compileHmrComponent(
			`export function Foo(p) @{ if (p.empty) return null; <span>{p.label as string}</span> }`,
			'Foo',
		);
		const returned = await compileHmrComponent(
			`export function Foo(p) @{ if (p.empty) return 'empty'; <span>{p.label as string}</span> }`,
			'Foo',
		);
		const r = mount(direct, { label: 'before', empty: false });
		try {
			flushSync(() => expect((direct as any)[HMR].update(mixed)).toBe(true));
			expect(r.find('span').textContent).toBe('before');
			r.update(direct, { label: 'hidden', empty: true });
			expect(r.container.textContent).toBe('');
			r.update(direct, { label: 'after', empty: false });
			expect(r.find('span').textContent).toBe('after');
			flushSync(() => expect((direct as any)[HMR].update(returned)).toBe(false));
			expect(r.find('span').textContent).toBe('after');
		} finally {
			r.unmount();
		}
	});

	it('retains an initial snapshot across edits without reusing an earlier mutable ref', async () => {
		const oldRef = await compileHmrComponent(
			`"use strong";
import { useLazyRef } from 'octane';
export function Value({ report }) @{
  const initial = useLazyRef(() => ({ label: 'old' }));
  <button onClick={() => report(initial)}>{'old'}</button>
}`,
			'Value',
		);
		const source = (version: string) => `"use strong";
import { useInitialValue } from 'octane';
export function Value() @{
  const initial = useInitialValue(() => ({ label: '${version}' }));
  <button>{('${version}:' + initial.label) as string}</button>
}`;
		const first = await compileHmrComponent(source('first'), 'Value');
		const second = await compileHmrComponent(source('second'), 'Value');
		const report = vi.fn();
		const view = mount(oldRef, { report });
		try {
			view.click('button');
			const holder = report.mock.calls[0][0];
			flushSync(() => expect((oldRef as any)[HMR].update(first)).toBe(true));
			expect(view.find('button').textContent).toBe('first:first');

			holder.current = { label: 'external' };
			flushSync(() => expect((oldRef as any)[HMR].update(second)).toBe(true));
			expect(view.find('button').textContent).toBe('second:first');
		} finally {
			view.unmount();
		}
	});

	it('webpack HMR preserves named and default wrapper identity across repeated updates', async () => {
		const { compile } = await import('octane/compiler');
		const runtime = new Proxy(
			{ hmr, HMR },
			{
				get(target, property) {
					return (target as any)[property] ?? (() => undefined);
				},
			},
		);
		const compileVersion = (version: number) =>
			compile(
				`export function Named() @{ <span>{'named ${version}'}</span> }\n` +
					`export default function Default() @{ <b>{'default ${version}'}</b> }\n`,
				'file.tsrx',
				{ hmr: 'webpack' },
			).code;
		const evaluate = (code: string, data: Record<string, any> | undefined) => {
			const transformed =
				code
					.replace(
						/^import\s*\{([\s\S]*?)\}\s*from\s*(['"])octane(?:\/internal\/client)?\2;/gm,
						(_match, imports: string) => {
							const properties = imports
								.split(',')
								.map((specifier) => specifier.trim().replace(/\s+as\s+/, ': '))
								.join(', ');
							return `const { ${properties} } = runtime;`;
						},
					)
					.replace(/\bexport let /g, 'let ')
					.replace(/export\s*\{\s*Default\s+as\s+default\s*\};/g, '')
					.replaceAll('import.meta.webpackHot', 'hot') + '\nreturn { Named, default: Default };';
			let dispose: ((value: Record<string, any>) => void) | undefined;
			let accepted = false;
			let invalidated = false;
			const hot = {
				data,
				dispose(callback: (value: Record<string, any>) => void) {
					dispose = callback;
				},
				accept() {
					accepted = true;
				},
				invalidate() {
					invalidated = true;
				},
			};
			const exports = Function('runtime', 'hot', transformed)(runtime, hot) as {
				Named: any;
				default: any;
			};
			const nextData: Record<string, any> = {};
			dispose?.(nextData);
			expect(accepted).toBe(true);
			expect(invalidated).toBe(false);
			return { exports, data: nextData };
		};

		const first = evaluate(compileVersion(1), undefined);
		const firstNamedBody = first.exports.Named[HMR].fn;
		const firstDefaultBody = first.exports.default[HMR].fn;
		const second = evaluate(compileVersion(2), first.data);
		expect(second.exports.Named).toBe(first.exports.Named);
		expect(second.exports.default).toBe(first.exports.default);
		expect(second.exports.Named[HMR].fn).not.toBe(firstNamedBody);
		expect(second.exports.default[HMR].fn).not.toBe(firstDefaultBody);

		const secondNamedBody = second.exports.Named[HMR].fn;
		const secondDefaultBody = second.exports.default[HMR].fn;
		const third = evaluate(compileVersion(3), second.data);
		expect(third.exports.Named).toBe(first.exports.Named);
		expect(third.exports.default).toBe(first.exports.default);
		expect(third.exports.Named[HMR].fn).not.toBe(secondNamedBody);
		expect(third.exports.default[HMR].fn).not.toBe(secondDefaultBody);

		const output = compileVersion(3);
		expect(output).toContain('const _$webpackHot = import.meta.webpackHot;');
		expect(output).toContain('_$webpackHot.dispose');
		expect(output).toContain('_$webpackHot.accept();');
		expect(output).not.toContain('import.meta.webpackHot.data');
		expect(output).not.toContain('import.meta.hot');
	});

	it('wraps plain return-JSX exports for both HMR dialects', async () => {
		const { compile } = await import('octane/compiler');
		const source =
			`export function Named() { return <span>{'named'}</span>; }\n` +
			`export default function Default() { return <b>{'default'}</b>; }\n`;
		const vite = compile(source, 'file.tsx', { hmr: 'vite' }).code;
		expect(vite).toContain('Named = _$hmr(Named);');
		expect(vite).toContain('Default = _$hmr(Default);');
		expect(vite).toContain('import.meta.hot.accept');

		const webpack = compile(source, 'file.tsx', { hmr: 'webpack' }).code;
		expect(webpack).toContain('export { Named };');
		expect(webpack).toContain('export { Default as default };');
		expect(webpack).toContain('_$webpackHot.dispose');
	});

	// Exported `const X = () => <jsx/>` compiled without an accept boundary, so
	// every edit to such a module reloaded the page.
	it('hot-updates an exported arrow component in place, keeping its state', async () => {
		const source = (version: number) => `/** @jsxImportSource octane */
			import { useState } from 'octane';
			export const App = () => {
				const [count, setCount] = useState(0);
				return <button id="bump" onClick={() => setCount(count + 1)}>{'v${version}:' + count}</button>;
			};
		`;
		const hot = webpackHotModule('/src/App.tsx');
		const r = mount(await hot.load(source(1)));
		try {
			r.click('#bump');
			expect(r.find('#bump').textContent).toBe('v1:1');
			await hot.load(source(2));
			flushSync(() => {});
			expect(hot.accepted).toBe(true);
			expect(hot.invalidated).toBe(false);
			expect(r.find('#bump').textContent).toBe('v2:1');
		} finally {
			r.unmount();
		}
	});

	// A TypeScript wrapper on the default export must not hide the binding.
	it.each([
		['Page'],
		['Page as typeof Page'],
		['Page satisfies typeof Page'],
		['Page!'],
		['(Page)'],
	])('hot-updates an arrow component exported through export default %s', async (exported) => {
		const source = (version: number) => `/** @jsxImportSource octane */
			const Page = (props: { label: string }) => <p>{'v${version} ' + props.label}</p>;
			export default ${exported};
		`;
		const load = async (version: number) =>
			(await compileHmrModule(source(version), ['default'], '/src/Page.tsx', {}, { hmr: 'vite' }))[
				'default'
			];
		const initial = await load(1);
		const r = mount(initial, { label: 'a' });
		try {
			expect(r.find('p').textContent).toBe('v1 a');
			const updated = await load(2);
			flushSync(() => expect((initial as any)[HMR].update(updated)).toBe(true));
			expect(r.find('p').textContent).toBe('v2 a');
		} finally {
			r.unmount();
		}
	});

	// Vite's accept callback compared a wrapped default as an anonymous value,
	// so it invalidated every update even after the binding was registered.
	it.each(['Page as typeof Page', 'Page satisfies typeof Page', 'Page!'])(
		'accepts a Vite update of export default %s without invalidating',
		async (exported) => {
			let accept: Parameters<TestHotContext['accept']>[0];
			let invalidated = false;
			const data: Record<string, unknown> = {};
			const load = async (version: number) => {
				const previousAccept = accept;
				accept = undefined;
				const Page = await compileHmrComponent(
					`/** @jsxImportSource octane */
					const Page = () => <p>{'v${version}'}</p>;
					export default ${exported};`,
					'default',
					'/src/Page.tsx',
					{},
					{
						hmr: 'vite',
						hot: {
							data,
							dispose() {},
							accept(callback) {
								accept = callback;
							},
							invalidate() {
								invalidated = true;
							},
						},
					},
				);
				flushSync(() => previousAccept?.({ default: Page }));
				return Page;
			};
			const r = mount(await load(1));
			try {
				await load(2);
				expect(invalidated).toBe(false);
				expect(r.find('p').textContent).toBe('v2');
			} finally {
				r.unmount();
			}
		},
	);

	// `export const X = memo(() => <jsx/>)` compiled without an accept boundary.
	it.each(['memo', 'aliasedMemo'])(
		'hot-updates a %s(arrow) export in place, keeping state and its memo wrapper',
		async (callee) => {
			const source = (version: number) => `/** @jsxImportSource octane */
				import { memo, memo as aliasedMemo, useState } from 'octane';
				export const Item = ${callee}((props: { label: string }) => {
					const [count, setCount] = useState(0);
					return <button id="bump" onClick={() => setCount(count + 1)}>{'v${version} ' + props.label + ':' + count}</button>;
				});
			`;
			const data: Record<string, unknown> = {};
			let accept: Parameters<TestHotContext['accept']>[0];
			let invalidated = false;
			const load = async (version: number) => {
				const previousAccept = accept;
				accept = undefined;
				const namespace = await compileHmrModule(
					source(version),
					['Item'],
					'/src/Item.tsx',
					{},
					{
						hmr: 'vite',
						hot: {
							data,
							dispose() {},
							accept(callback) {
								accept = callback;
							},
							invalidate() {
								invalidated = true;
							},
						},
					},
				);
				flushSync(() => previousAccept?.(namespace));
				return namespace['Item'];
			};
			const Item = await load(1);
			const r = mount(Item, { label: 'a' });
			try {
				r.click('#bump');
				expect(r.find('#bump').textContent).toBe('v1 a:1');
				expect(await load(2)).toBe(Item);
				expect(invalidated).toBe(false);
				expect(r.find('#bump').textContent).toBe('v2 a:1');
				expect((Item as any).__memo).toBe(true);
				r.update(Item, { label: 'b' });
				expect(r.find('#bump').textContent).toBe('v2 b:1');
			} finally {
				r.unmount();
			}
		},
	);

	// A `memo(hmr(fn))` block's body is the memo wrapper, so its hook cleanups
	// were not kept across a refresh and a retained signal read its disposed scope.
	it('keeps a hook-owned signal alive across a memo(arrow) refresh', async () => {
		const modules = { 'octane/signals/client': await import('octane/signals/client') };
		const source = (version: number) => `/** @jsxImportSource octane */
			import { memo } from 'octane';
			import { useSignal$ } from 'octane/signals/client';
			export const Item = memo(() => {
				const label$ = useSignal$('kept');
				return <p>{'v${version} ' + label$.get()}</p>;
			});
		`;
		const Item = await compileHmrComponent(source(1), 'Item', '/src/Item.tsx', modules, {
			hmr: 'vite',
		});
		const updated = await compileHmrComponent(source(2), 'Item', '/src/Item.tsx', modules, {
			hmr: 'vite',
		});
		const r = mount(Item);
		try {
			flushSync(() => expect((Item as any).type[HMR].update((updated as any).type)).toBe(true));
			expect(r.find('p').textContent).toBe('v2 kept');
		} finally {
			r.unmount();
		}
	});

	// `function X() {…}; export default X` compiled without an accept boundary.
	it.each([
		[
			'/src/Page.tsx',
			'function Page() { const [n, setN] = useState(0); return <button onClick={() => setN(n + 1)}>{VERSION + n}</button>; }',
		],
		[
			'/src/Page.tsrx',
			'function Page() @{ const [n, setN] = useState(0); <button onClick={() => setN(n + 1)}>{(VERSION + n) as string}</button> }',
		],
	])(
		'hot-updates a function declaration in %s exported through export default',
		async (filename, component) => {
			const data: Record<string, unknown> = {};
			let accept: Parameters<TestHotContext['accept']>[0];
			let invalidated = false;
			const load = async (version: number) => {
				const previousAccept = accept;
				accept = undefined;
				const Page = await compileHmrComponent(
					`/** @jsxImportSource octane */
				import { useState } from 'octane';
				${component.replace('VERSION', `'v${version}:'`)}
				export default Page;`,
					'default',
					filename,
					{},
					{
						hmr: 'vite',
						hot: {
							data,
							dispose() {},
							accept(callback) {
								accept = callback;
							},
							invalidate() {
								invalidated = true;
							},
						},
					},
				);
				flushSync(() => previousAccept?.({ default: Page }));
				return Page;
			};
			const Page = await load(1);
			const r = mount(Page);
			try {
				r.click('button');
				expect(r.find('button').textContent).toBe('v1:1');
				expect(await load(2)).toBe(Page);
				expect(invalidated).toBe(false);
				expect(r.find('button').textContent).toBe('v2:1');
			} finally {
				r.unmount();
			}
		},
	);

	it('leaves non-component arrow exports unwrapped', async () => {
		const { compile } = await import('octane/compiler');
		const source =
			`export const renderRow = () => <li />;\n` +
			`export const Label = 'label';\n` +
			`function helper() { return 1; }\nexport default helper;\n` +
			`export let Mutable = () => <b />;\n`;
		const { code } = compile(source, 'file.tsx', { hmr: 'vite' });
		expect(code).not.toContain('_$hmr(');
		expect(code).not.toContain('import.meta.hot');
		const off = compile(`export const Foo = () => <span />;\n`, 'file.tsx').code;
		expect(off).toContain('export const Foo =');
		expect(off).not.toContain('import.meta.hot');
	});

	it('hmr option off → no wrapping, no accept block', async () => {
		const { compile } = await import('octane/compiler');
		const src = "export function Foo() @{ <span>{'hi'}</span> }\n";
		const { code } = compile(src, 'file.tsrx'); // no { hmr: true }
		expect(code).not.toMatch(/hmr\(/);
		expect(code).not.toMatch(/import\.meta\.hot/);
	});

	it('hmr option off omits registry identities and source paths for direct hooks', async () => {
		// Production module ownership must not embed absolute development paths
		// or retain HMR's global Symbol registry entries.
		const { compile } = await import('octane/compiler');
		const src =
			"import { useState } from 'octane';\n" +
			'export function Foo() @{\n' +
			'  const [n, setN] = useState(0);\n' +
			'  <button onClick={() => setN(n + 1)}>{n as string}</button>\n' +
			'}\n';
		const { code } = compile(src, '/abs/path/to/file.tsrx'); // no { hmr: true }
		expect(code).not.toMatch(/Symbol\(/);
		expect(code).not.toMatch(/Symbol\.for/);
		expect(code).not.toMatch(/abs\/path/);
	});

	it('slotHooks (plain .ts pass) follows the same gate', async () => {
		const { slotHooks } = await import('../src/compiler/slot-hooks.js');
		const src =
			"import { useState } from 'octane';\n" +
			'export function useCounter() {\n' +
			'  const [n, setN] = useState(0);\n' +
			'  return [n, setN];\n' +
			'}\n';
		const dev = slotHooks(src, '/abs/custom.ts', { hmr: true });
		expect(dev?.code).toMatch(/Symbol\.for\("octane:\/abs\/custom\.ts:useCounter\.useState#0"\)/);
		const prod = slotHooks(src, '/abs/custom.ts');
		expect(prod?.code).toMatch(/_\$hookSlots\(1\)/);
		expect(prod?.code).toMatch(/const _h\$0 = \/\* @__PURE__ \*\/ Symbol\(_hs\$\);/);
		expect(prod?.code).not.toMatch(/Symbol\.for|abs\/custom/);
	});

	it('slots first-class subtemplate hooks once with the callable-helper ABI', async () => {
		const { compile } = await import('octane/compiler');
		const { code } = compile(
			`import { useState } from 'octane';
			 export function App() @{
			   const child = () => @{ const [value] = useState(1); <span>{value as string}</span> };
			   <div>{child}</div>
			 }`,
			'subtemplate-slots.tsrx',
			{ hmr: false },
		);
		const call = code.match(/useState\(1, ([^)]+)\)/);
		expect(call?.[1]).toMatch(/^_h\$\d+$/);
		expect(code).not.toMatch(/useState\(1, _h\$\d+, _h\$\d+\)/);
		expect(code).toMatch(/const _h\$\d+ = \/\* @__PURE__ \*\/ Symbol\(_hs\$(?: \+ \d+)?\);/);
	});

	it('avoids user bindings when naming full-compiler and surgical slot declarations', async () => {
		const { compile } = await import('octane/compiler');
		const source = `import { useState } from 'octane';
			const _hs$ = 'user base';
			const _$hookSlots = 'user helper';
			export function helper() { const _h$0 = 'user site'; return useState(1); }`;
		const full = compile(source, 'slot-names.tsrx', { hmr: false }).code;
		expect(full).toContain('hookSlots as _$hookSlots$1');
		expect(full).toContain('const _hs$$1 = /* @__PURE__ */ _$hookSlots$1(1);');
		expect(full).toMatch(/const _h\$0\$1 = \/\* @__PURE__ \*\/ Symbol\(_hs\$\$1\);/);
		expect(full).toContain('useStateWithGetter(1, _h$0$1)');

		const { slotHooks } = await import('../src/compiler/slot-hooks.js');
		const surgical = slotHooks(source, 'slot-names.ts')!.code;
		expect(surgical).toContain('hookSlots as _$hookSlots$');
		expect(surgical).toContain('const _hs$$ = /* @__PURE__ */ _$hookSlots$(1);');
		expect(surgical).toMatch(/const _h\$0\$ = \/\* @__PURE__ \*\/ Symbol\(_hs\$\$\);/);
		expect(surgical).toContain('useStateWithGetter(1, _h$0$)');
	});

	it('avoids a hookSlots helper collision in client and server component output', async () => {
		const { compile } = await import('octane/compiler');
		const source = `import { useState } from 'octane';
			const _$hookSlots = 'user helper';
			export function App() {
				const state = useState(1);
				return <div>{state[0] as string}</div>;
			}`;
		for (const mode of ['client', 'server'] as const) {
			const code = compile(source, `slot-helper-${mode}.tsrx`, { mode, hmr: false }).code;
			expect(code).toContain('hookSlots as _$hookSlots$1');
			expect(code).toContain('/* @__PURE__ */ _$hookSlots$1(1)');
		}
	});
});
