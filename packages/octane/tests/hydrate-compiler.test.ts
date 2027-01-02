import { parseModule } from '@tsrx/core';
import { describe, expect, it } from 'vitest';
import { act, createRoot, flushSync, hydrateRoot } from '../src/index.js';
import { renderToString } from 'octane/server';
import { createOctaneCompiler } from '../src/compiler/bundler.js';
import { compile } from '../src/compiler/compile.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';
import { decodeMappings } from './_source-map.js';

const ROOT = '/project';
const FILE = '/project/src/App.tsrx';

function compiler() {
	return createOctaneCompiler({ root: ROOT, hmr: false, dev: false });
}

function walkAst(root: unknown, visit: (node: any) => void) {
	const seen = new WeakSet<object>();
	const walk = (node: any) => {
		if (node === null || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) walk(child);
			return;
		}
		if (seen.has(node)) return;
		seen.add(node);
		visit(node);
		for (const [key, value] of Object.entries(node)) {
			if (key === 'loc' || key === 'metadata' || key === 'parent') continue;
			walk(value);
		}
	};
	walk(root);
}

function dynamicImports(code: string): Set<string> {
	const requests = new Set<string>();
	walkAst(parseModule(code, 'compiled.js'), (node) => {
		if (node.type === 'ImportExpression' && typeof node.source?.value === 'string') {
			requests.add(node.source.value);
		}
	});
	return requests;
}

function staticImportLocals(code: string, request: string): string[] {
	const declaration = parseModule(code, 'compiled.js').body.find(
		(node: any) => node.type === 'ImportDeclaration' && node.source?.value === request,
	) as any;
	return declaration?.specifiers.map((specifier: any) => specifier.local.name) ?? [];
}

function hasStaticImport(code: string, request: string): boolean {
	return parseModule(code, 'compiled.js').body.some(
		(node: any) => node.type === 'ImportDeclaration' && node.source?.value === request,
	);
}

function identifierCallCount(code: string, name: string): number {
	let count = 0;
	walkAst(parseModule(code, 'compiled.js'), (node) => {
		if (node.type === 'CallExpression' && node.callee?.type === 'Identifier') {
			if (node.callee.name === name) count++;
		}
	});
	return count;
}

function nodeTypeCount(code: string, type: string): number {
	let count = 0;
	walkAst(parseModule(code, 'compiled.js'), (node) => {
		if (node.type === type) count++;
	});
	return count;
}

function runtimeExports(code: string): Set<string> {
	const names = new Set<string>();
	for (const node of parseModule(code, 'compiled.js').body as any[]) {
		if (node.type === 'ExportDefaultDeclaration') {
			names.add('default');
			continue;
		}
		if (node.type !== 'ExportNamedDeclaration') continue;
		for (const specifier of node.specifiers ?? []) names.add(specifier.exported.name);
		const declaration = node.declaration;
		if (declaration?.id?.name) names.add(declaration.id.name);
		for (const item of declaration?.declarations ?? []) {
			if (item.id?.type === 'Identifier') names.add(item.id.name);
		}
	}
	return names;
}

function topLevelRuntimeBindings(code: string): string[] {
	const names: string[] = [];
	for (const node of parseModule(code, 'compiled.js').body as any[]) {
		const declaration = node.type === 'ExportNamedDeclaration' ? node.declaration : node;
		if (declaration?.id?.name) names.push(declaration.id.name);
		for (const item of declaration?.declarations ?? []) {
			if (item.id?.type === 'Identifier') names.push(item.id.name);
		}
	}
	return names;
}

function hasReExport(code: string, request: string): boolean {
	return (parseModule(code, 'compiled.js').body as any[]).some(
		(node) => node.type === 'ExportNamedDeclaration' && node.source?.value === request,
	);
}

function dynamicImportClosureIdentifiers(code: string): Set<string> {
	const owners = new Set<any>();
	const functionTypes = new Set([
		'ArrowFunctionExpression',
		'FunctionDeclaration',
		'FunctionExpression',
	]);
	const findOwners = (node: any, functions: any[]) => {
		if (node === null || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) findOwners(child, functions);
			return;
		}
		const nextFunctions = functionTypes.has(node.type) ? [...functions, node] : functions;
		if (node.type === 'ImportExpression' && nextFunctions.length > 0) {
			owners.add(nextFunctions.at(-1));
		}
		for (const [key, value] of Object.entries(node)) {
			if (key === 'loc' || key === 'metadata' || key === 'parent') continue;
			findOwners(value, nextFunctions);
		}
	};
	findOwners(parseModule(code, 'compiled.js'), []);

	const identifiers = new Set<string>();
	for (const owner of owners) {
		walkAst(owner, (node) => {
			if (node.type === 'Identifier') identifiers.add(node.name);
		});
	}
	return identifiers;
}

function identifierArrays(code: string): string[][] {
	const values: string[][] = [];
	walkAst(parseModule(code, 'compiled.js'), (node) => {
		if (
			node.type === 'ArrayExpression' &&
			node.elements.every((element: any) => element?.type === 'Identifier')
		) {
			values.push(node.elements.map((element: any) => element.name));
		}
	});
	return values;
}

function mappedOriginalPosition(code: string, map: any, needle: string) {
	const offset = code.lastIndexOf(needle);
	expect(offset).toBeGreaterThanOrEqual(0);
	const prefix = code.slice(0, offset).split('\n');
	const line = prefix.length - 1;
	const column = prefix.at(-1)!.length;
	let traced: number[] | null = null;
	for (const segment of decodeMappings(map.mappings)[line] ?? []) {
		if (segment[0] > column) break;
		if (segment.length > 1) traced = segment;
	}
	expect(traced).not.toBeNull();
	return { line: traced![2], column: traced![3] };
}

describe('Hydrate compiler splitting', () => {
	it('hydrates a Strong-mode linked-state component and remains interactive across Suspense', async () => {
		const source = `'use strong';
import { Suspense, use, useLinkedState } from 'octane';
function Draft(props) @{
  const [value, setValue] = useLinkedState(props.source, (next) => 'draft:' + next);
  if (props.resource !== null) use(props.resource);
  <button id="strong-draft" onClick={() => setValue(value + '!')}>{value as string}</button>
}
export function App(props) @{
  <Suspense fallback={<p id="strong-pending">loading</p>}>
    <Draft source={props.source} resource={props.resource} />
  </Suspense>
}
`;
		const id = '/src/StrongSuspense.tsrx';
		const server = loadCompiledFixtureSource(source, {
			id,
			mode: 'server',
			compileOptions: { strong: true },
		});
		const client = loadCompiledFixtureSource(source, {
			id,
			mode: 'client',
			compileOptions: { strong: true },
		});
		const container = document.createElement('div');
		container.innerHTML = renderToString(server.App, { source: 'first', resource: null }).html;
		const serverButton = container.querySelector('#strong-draft') as HTMLButtonElement;
		const root = hydrateRoot(container, client.App, { source: 'first', resource: null });

		try {
			flushSync(() => {});
			expect(container.querySelector('#strong-draft')).toBe(serverButton);
			expect(serverButton.textContent).toBe('draft:first');

			flushSync(() => serverButton.click());
			expect(serverButton.textContent).toBe('draft:first!');
			flushSync(() => root.render(client.App, { source: 'second', resource: null }));
			expect(container.querySelector('#strong-draft')).toBe(serverButton);
			expect(serverButton.textContent).toBe('draft:second');

			let resolve!: () => void;
			const resource = new Promise<void>((complete) => (resolve = complete));
			flushSync(() => root.render(client.App, { source: 'third', resource }));
			expect(container.querySelector('#strong-pending')?.textContent).toBe('loading');
			await act(() => resolve());
			expect(container.querySelector('#strong-draft')?.textContent).toBe('draft:third');
		} finally {
			root.unmount();
		}
	});

	it('keeps Strong-mode state migration valid across Suspense, server rendering, and hydrate chunks', () => {
		const source = `'use strong';
import { Hydrate, Suspense, useLinkedState } from 'octane';
export function App(props) @{
  const [value, setValue] = useLinkedState(props.value);
  <Suspense fallback={<p>loading</p>}>
    <Hydrate when={props.ready}>
      <button onClick={() => setValue('updated')}>{value as string}</button>
    </Hydrate>
  </Suspense>
}
`;
		const instance = createOctaneCompiler({ root: ROOT, hmr: false, dev: false, strong: true });
		const client = instance.transform(source, FILE, { environment: 'client' })!;
		const child = instance.transform(source, `${FILE}?octane-hydrate=0`, {
			environment: 'client',
		})!;
		const server = instance.transform(source, FILE, { environment: 'server' })!;

		expect(dynamicImports(client.code)).toEqual(new Set(['./App.tsrx?octane-hydrate=0']));
		expect(child.code).toContain('updated');
		expect(server.code).toContain('<button>');
		expect(server.code).not.toContain('updated');
		expect(client.map.sourcesContent).toEqual([source]);
		expect(child.map.sourcesContent).toEqual([source]);
		expect(server.map.sourcesContent).toEqual([source]);
	});

	it('rejects render-phase updates consistently for server rendering and hydrate chunks', () => {
		const source = `'use strong';
import { Hydrate, Suspense, useState } from 'octane';
export function App(props) @{
  const [value, setValue] = useState(props.value);
  if (value !== props.value) setValue(props.value);
  <Suspense fallback={<p>loading</p>}>
    <Hydrate when={props.ready}><p>{value as string}</p></Hydrate>
  </Suspense>
}
`;
		const instance = compiler();

		for (const [id, environment] of [
			[FILE, 'client'],
			[`${FILE}?octane-hydrate=0`, 'client'],
			[FILE, 'server'],
		] as const) {
			expect(() => instance.transform(source, id, { environment })).toThrow(
				/OCTANE_STRONG_RENDER_STATE_UPDATE|useLinkedState/,
			);
		}
	});

	it('extracts aliased direct children, closes over local values, and leaves server children inline', () => {
		const source = `
import { Hydrate as Deferred } from 'octane';
import { visible } from 'octane/hydration';
import { Reviews } from './Reviews.tsrx';
const moduleValue = 'module';
export function App(props) @{
  const local = props.label;
  <main>
    <Deferred when={visible()} fallback={<p data-client-fallback="yes">loading</p>}>
      <section data-deferred-only={local}><Reviews label={moduleValue} /></section>
    </Deferred>
    <p>eager-only</p>
  </main>
}
`;
		const instance = compiler();
		const client = instance.transform(source, FILE, { environment: 'client' })!;
		expect(dynamicImports(client.code)).toEqual(new Set(['./App.tsrx?octane-hydrate=0']));
		expect(client.code).toContain('eager-only');
		expect(client.code).toContain('data-client-fallback');
		expect(client.code).not.toContain('data-deferred-only');
		expect(staticImportLocals(client.code, './Reviews.tsrx')).toEqual([]);
		expect(identifierArrays(client.code)).toContainEqual(['local']);
		const loaderIdentifiers = dynamicImportClosureIdentifiers(client.code);
		expect(loaderIdentifiers).not.toContain('local');
		expect(loaderIdentifiers).not.toContain('moduleValue');

		const child = instance.transform(source, `${FILE}?octane-hydrate=0`, {
			environment: 'client',
		})!;
		expect(child.code).toContain('data-deferred-only');
		expect(child.code).not.toContain('eager-only');
		expect(child.code).toContain("const moduleValue = 'module'");
		expect(staticImportLocals(child.code, './Reviews.tsrx')).toEqual(['Reviews']);
		expect(child.map.sourcesContent).toEqual([source]);

		const server = instance.transform(source, FILE, { environment: 'server' })!;
		expect(dynamicImports(server.code)).toEqual(new Set());
		expect(server.code).toContain('data-deferred-only');
		expect(server.code).toContain('eager-only');
		expect(server.code).not.toContain('data-client-fallback');
		expect(server.map.sourcesContent).toEqual([source]);
	});

	it('keeps imports in only the independently compiled slices that reference them', () => {
		const source = `
import { Hydrate } from 'octane';
import './eager-side-effect.css';
import { Eager, Deferred } from './widgets.tsrx';
export function App() @{
  <><Eager /><Hydrate when={gate}><Deferred /></Hydrate></>
}
`;
		const instance = compiler();
		const root = instance.transform(source, FILE, { environment: 'client' })!;
		expect(staticImportLocals(root.code, './widgets.tsrx')).toEqual(['Eager']);
		expect(hasStaticImport(root.code, './eager-side-effect.css')).toBe(true);

		const child = instance.transform(source, `${FILE}?octane-hydrate=0`, {
			environment: 'client',
		})!;
		expect(staticImportLocals(child.code, './widgets.tsrx')).toEqual(['Deferred']);
		expect(hasStaticImport(child.code, './eager-side-effect.css')).toBe(false);
	});

	it('moves same-module declarations and their dependencies into the split child', () => {
		const source = `
import { Hydrate } from 'octane';
import { reviewPrefix } from './review-data.js';
const formatReview = (label) => reviewPrefix + label;
function Reviews(props) @{ <button>{formatReview(props.label) as string}</button> }
export function App(props) @{
  <Hydrate when={gate}><Reviews label={props.label} /></Hydrate>
}
`;
		const instance = compiler();
		const root = instance.transform(source, FILE, { environment: 'client' })!;
		expect(hasStaticImport(root.code, './review-data.js')).toBe(false);
		expect(identifierArrays(root.code)).toContainEqual(['props']);

		const child = instance.transform(source, `${FILE}?octane-hydrate=0`, {
			environment: 'client',
		})!;
		expect(staticImportLocals(child.code, './review-data.js')).toEqual(['reviewPrefix']);
		expect(child.code).toContain('reviewPrefix + label');
	});

	it.each(
		[false, true].flatMap((dev) =>
			(
				[
					['another component', `function Panel({ name }) @{ <Field name={name} /> }`],
					[
						'a component with children',
						`function Panel({ name }) @{ <Frame><Field name={name} /></Frame> }`,
					],
					[
						'a component that does the same',
						`function Inner({ name }) @{ <Field name={name} /> }
function Panel({ name }) @{ <Inner name={name} /> }`,
					],
					[
						'a context provider',
						`const Theme = createContext('plain');
function Panel({ name }) @{ <Theme value="dark"><Frame><Field name={name} /></Frame></Theme> }`,
					],
				] as const
			).flatMap(([output, declarations]) => [
				{
					dev,
					output,
					declarations,
					place: 'inside an element',
					content: '<div><Panel name={name} /></div>',
				},
				{ dev, output, declarations, place: 'as the whole part', content: '<Panel name={name} />' },
			]),
		),
	)(
		'keeps the server HTML of a part whose own component renders only $output, $place (dev=$dev)',
		async ({ dev, declarations, content }) => {
			const source = `
import { Hydrate, createContext, useState } from 'octane';
import { load } from 'octane/hydration';
function Field({ name }) @{
  const [count, setCount] = useState(0);
  <label>
    <input defaultValue="" />
    <button onClick={() => setCount(count + 1)}>{name + ' ' + count}</button>
  </label>
}
function Frame({ children }) @{ <section>{children}</section> }
${declarations}
export function App({ name }) @{ <main><Hydrate when={load()}>${content}</Hydrate></main> }
`;
			const query = '?octane-hydrate=0';
			const evaluate = (id: string, mode: 'client' | 'server', runtimeModules = {}) =>
				loadCompiledFixtureSource(source, {
					id,
					mode,
					compileOptions: { dev, hmr: false },
					runtimeModules,
				});
			const { App } = evaluate(FILE, 'client', {
				[`./App.tsrx${query}`]: evaluate(FILE + query, 'client'),
			});
			const { App: ServerApp } = evaluate(FILE, 'server');
			const host = document.createElement('div');
			host.innerHTML = renderToString(ServerApp, { name: 'Ada' }).html;
			document.body.append(host);
			const input = host.querySelector('input')!;
			const button = host.querySelector('button')!;
			input.value = 'typed';
			const errors: unknown[] = [];
			let root!: ReturnType<typeof hydrateRoot>;
			try {
				await act(async () => {
					root = hydrateRoot(
						host,
						App,
						{ name: 'Ada' },
						{ onRecoverableError: (error) => errors.push(error) },
					);
				});
				await act(async () => button.click());
				expect(button.textContent).toBe('Ada 1');
				expect(host.querySelector('input')).toBe(input);
				expect(input.value).toBe('typed');
				expect(errors).toEqual([]);
				await act(async () => root.render(App, { name: 'Grace' }));
				expect(host.querySelector('button')).toBe(button);
				expect(button.textContent).toBe('Grace 1');
				await act(async () => root.unmount());
				expect(host.childNodes).toHaveLength(0);
			} finally {
				root?.unmount();
				host.remove();
			}
		},
	);

	it('keeps sibling split declarations isolated and dependency-ordered', () => {
		const source = `
import { Hydrate } from 'octane';
const firstPrefix = 'first:';
const firstLabel = firstPrefix + 'item';
function First() @{ <span>{firstLabel}</span> }
const secondPrefix = 'second:';
const secondLabel = secondPrefix + 'item';
function Second() @{ <span>{secondLabel}</span> }
export function App() @{
  <>
    <Hydrate when={gate}><First /></Hydrate>
    <Hydrate when={gate}><Second /></Hydrate>
  </>
}
`;
		const instance = compiler();
		const root = instance.transform(source, FILE, { environment: 'client' })!;
		expect(root.code).not.toContain("'first:'");
		expect(root.code).not.toContain("'second:'");

		const first = instance.transform(source, `${FILE}?octane-hydrate=0`, {
			environment: 'client',
		})!;
		expect(first.code).toContain("'first:'");
		expect(first.code).not.toContain("'second:'");
		const firstBindings = topLevelRuntimeBindings(first.code);
		expect(firstBindings.indexOf('firstPrefix')).toBeLessThan(firstBindings.indexOf('firstLabel'));
		expect(firstBindings.indexOf('firstLabel')).toBeLessThan(firstBindings.indexOf('First'));

		const second = instance.transform(source, `${FILE}?octane-hydrate=1`, {
			environment: 'client',
		})!;
		expect(second.code).toContain("'second:'");
		expect(second.code).not.toContain("'first:'");
		const secondBindings = topLevelRuntimeBindings(second.code);
		expect(secondBindings.indexOf('secondPrefix')).toBeLessThan(
			secondBindings.indexOf('secondLabel'),
		);
		expect(secondBindings.indexOf('secondLabel')).toBeLessThan(secondBindings.indexOf('Second'));

		const server = instance.transform(source, FILE, { environment: 'server' })!;
		expect(server.code).toContain("'first:'");
		expect(server.code).toContain("'second:'");
	});

	it('keeps a module declaration eager when an ancestor binding shadows it', () => {
		const source = `
import { Hydrate } from 'octane';
const label = setupLabel();
export function App(label) @{
  <Hydrate when={true}><span>{label}</span></Hydrate>
}
`;
		const instance = compiler();
		const root = instance.transform(source, FILE, { environment: 'client' })!;
		expect(root.code).toContain('setupLabel()');

		const child = instance.transform(source, `${FILE}?octane-hydrate=0`, {
			environment: 'client',
		})!;
		expect(child.code).not.toContain('setupLabel()');
	});

	it('keeps a same-module child eager when retained output also references it', () => {
		const source = `
import { Hydrate } from 'octane';
import { reviewPrefix } from './review-data.js';
function Reviews(props) @{ <button>{(reviewPrefix + props.label) as string}</button> }
export function App(props) @{
  <><Reviews label="eager" /><Hydrate when={gate}><Reviews label={props.label} /></Hydrate></>
}
`;
		const instance = compiler();
		const root = instance.transform(source, FILE, { environment: 'client' })!;
		expect(staticImportLocals(root.code, './review-data.js')).toEqual(['reviewPrefix']);

		const child = instance.transform(source, `${FILE}?octane-hydrate=0`, {
			environment: 'client',
		})!;
		expect(hasStaticImport(child.code, './review-data.js')).toBe(false);
		expect(identifierArrays(root.code)).toContainEqual(['Reviews', 'props']);
	});

	for (const dev of [false, true]) {
		for (const variant of ['parameter', 'destructured', 'local', 'assigned', 'loop'] as const) {
			it(`keeps ${variant} component identities replaceable in a ${dev ? 'development' : 'production'} split child`, () => {
				const source = `
import { Hydrate } from 'octane';
export function Row(props) @{
  ${variant === 'assigned' ? 'if (props.next) Row = props.next;' : ''}
  <section data-piece={props.label}>{props.label as string}</section>
}
export function Many(props) ${variant === 'assigned' ? '{ return (' : '@{'}
  <><section data-piece={props.label}>{props.label as string}</section><aside data-piece={props.label + '!'}>{(props.label + '!') as string}</aside></>
${variant === 'assigned' ? '); }' : '}'}
${
	variant === 'assigned'
		? `export function replaceRow(next) { Row = next; }
export function getRow() { return Row; }
export function Consumer(props) @{
  <main>
    @for (const item of props.rows; key item.id) { <Row label={item.label} /> }
    <input id="consumer-tail" defaultValue="server draft" />
  </main>
}`
		: ''
}
export function App(${variant === 'destructured' ? '{ rows, Row, ready }' : `props${variant === 'parameter' ? ', Row' : ''}`}) @{
  ${variant === 'local' ? 'const Row = props.component;' : ''}
  <Hydrate when={${variant === 'destructured' ? 'ready' : 'props.ready'}}>
    ${
			variant === 'loop'
				? '@for (const Row of props.rows; key Row.id) { <Row label={Row.label} /> } <Row label="captured" />'
				: `@for (const item of ${variant === 'destructured' ? 'rows' : 'props.rows'}; key item.id) { <Row label={item.label} /> }`
		}
    <input id="split-tail" defaultValue="server draft" />
  </Hydrate>
}
`;
				const id = '/src/ReplaceableSplit.tsrx';
				const module = loadCompiledFixtureSource(source, {
					id,
					mode: 'client',
					compileOptions: { dev, hmr: false },
				});
				const query = loadCompiledFixtureSource(source, {
					id: id + '?octane-hydrate=0',
					mode: 'client',
					compileOptions: { dev, hmr: false },
				});
				const host = document.createElement('div');
				const root = createRoot(host);
				const pieces = () =>
					[...host.querySelectorAll('[data-piece]')].map((node) => node.textContent);
				const first = { id: 'first', label: 'first' };
				const second = { id: 'second', label: 'second' };
				const rows =
					variant === 'loop'
						? [Object.assign(module.Row, first), Object.assign(module.Many, second)]
						: [first, second];
				let props = { ready: true, rows, component: module.Row };
				const render = (Row: unknown) =>
					root.render(query.default, [variant === 'destructured' ? props.rows : props, Row]);
				const capturedRow = () => (variant === 'assigned' ? module.getRow() : module.Many);
				try {
					if (variant === 'assigned') {
						const initialRow = module.getRow();
						flushSync(() => root.render(initialRow, { label: 'setup', next: module.Many }));
						expect(pieces()).toEqual(['setup']);
						expect(module.getRow()).toBe(module.Many);
						module.replaceRow(initialRow);
					}
					flushSync(() => render(module.Row));
					const tail = host.querySelector<HTMLInputElement>('#split-tail')!;
					tail.value = 'edited draft';
					if (variant === 'loop') {
						expect(pieces()).toEqual(['first', 'second', 'second!', 'captured']);
					} else {
						expect(pieces()).toEqual(['first', 'second']);
						props = { ...props, component: module.Many };
						if (variant === 'assigned') module.replaceRow(module.Many);
						flushSync(() => render(capturedRow()));
						expect(pieces()).toEqual(['first', 'first!', 'second', 'second!']);
					}
					props = { ...props, rows: [rows[1]] };
					flushSync(() => render(variant === 'loop' ? module.Row : capturedRow()));
					expect(pieces()).toEqual(
						variant === 'loop' ? ['second', 'second!', 'captured'] : ['second', 'second!'],
					);
					props = { ...props, rows: [] };
					flushSync(() => render(variant === 'loop' ? module.Row : capturedRow()));
					expect(pieces()).toEqual(variant === 'loop' ? ['captured'] : []);
					expect(host.querySelector('#split-tail')).toBe(tail);
					expect(tail.value).toBe('edited draft');
					if (variant === 'assigned') {
						props = { ...props, rows };
						flushSync(() => root.render(module.Consumer, props));
						expect(pieces()).toEqual(['first', 'first!', 'second', 'second!']);
						const consumerTail = host.querySelector<HTMLInputElement>('#consumer-tail')!;
						consumerTail.value = 'edited consumer draft';
						props = { ...props, rows: [second] };
						flushSync(() => root.render(module.Consumer, props));
						expect(pieces()).toEqual(['second', 'second!']);
						props = { ...props, rows: [] };
						flushSync(() => root.render(module.Consumer, props));
						expect(pieces()).toEqual([]);
						expect(host.querySelector('#consumer-tail')).toBe(consumerTail);
						expect(consumerTail.value).toBe('edited consumer draft');

						const server = loadCompiledFixtureSource(source, {
							id,
							mode: 'server',
							compileOptions: { dev, hmr: false },
						});
						const initialServerRow = server.getRow();
						renderToString(initialServerRow, { label: 'setup', next: server.Many });
						expect(server.getRow()).toBe(server.Many);
						server.replaceRow(initialServerRow);
						server.replaceRow(server.Many);
						const serverHost = document.createElement('div');
						serverHost.innerHTML = renderToString(server.getRow(), { label: 'reassigned' }).html;
						expect(
							[...serverHost.querySelectorAll('[data-piece]')].map((node) => node.textContent),
						).toEqual(['reassigned', 'reassigned!']);
					}
				} finally {
					flushSync(() => root.unmount());
				}
				expect(host.childNodes).toHaveLength(0);
			});
		}
	}

	it('keeps dependent declarations eager when their module state is retained', () => {
		const source = `
import { Hydrate } from 'octane';
const reviewPrefix = 'review:';
const formatReview = (label) => reviewPrefix + label;
function Reviews(props) @{ <button>{formatReview(props.label) as string}</button> }
export function App(props) @{
  <><p>{reviewPrefix}</p><Hydrate when={gate}><Reviews label={props.label} /></Hydrate></>
}
`;
		const instance = compiler();
		const root = instance.transform(source, FILE, { environment: 'client' })!;
		expect(identifierArrays(root.code)).toContainEqual(['Reviews', 'props']);
	});

	it('keeps declarations eager when they depend on a retained public export', () => {
		const source = `
import { Hydrate } from 'octane';
export const reviewPrefix = 'review:';
const formatReview = (label) => reviewPrefix + label;
function Reviews(props) @{ <button>{formatReview(props.label) as string}</button> }
export function App(props) @{
  <Hydrate when={gate}><Reviews label={props.label} /></Hydrate>
}
`;
		const instance = compiler();
		const root = instance.transform(source, FILE, { environment: 'client' })!;
		expect(runtimeExports(root.code)).toEqual(new Set(['reviewPrefix', 'App']));
		expect(identifierArrays(root.code)).toContainEqual(['Reviews', 'props']);
	});

	it.each(
		[true, false].flatMap((dev) =>
			[
				['constant', 'const Unused = memo(Reviews);'],
				['chain of constants', 'const First = memo(Reviews);\nconst Second = { First };'],
				[
					'constant whose type is used',
					'const initial = { size: sizes[0] };\ntype Initial = typeof initial;',
				],
				['class with a static field', 'class Registry { static entry = Reviews; }'],
				[
					'class with a parameter property',
					'class Registry { static first = new Registry(); constructor(readonly entry = Reviews) {} }',
				],
				['enum', 'enum Size { First = 1, Last = sizes.length }'],
				['exported const enum', 'const enum Size { Last = sizes.length }\nexport { Size };'],
				['namespace', 'namespace Registry { export const entry = Reviews; }'],
				[
					'nested namespace',
					'namespace Registry.Entries { export enum Size { Last = sizes.length } }',
				],
			].map(([kind, declaration]) => [kind, dev, declaration] as const),
		),
	)(
		'hydrates a split child next to an otherwise unused %s (dev: %s)',
		async (_kind, dev, declaration) => {
			const source = `
import { Hydrate, memo } from 'octane';
import { load } from 'octane/hydration';
const sizes = ['small', 'large'];
function Reviews(props) @{ <button>{(props.label + sizes.length) as string}</button> }
${declaration}
export function App(props) @{
  <Hydrate when={load()}><Reviews label={props.label} /></Hydrate>
}
`;
			const compileOptions = { dev, hmr: false };
			const request = './App.tsrx?octane-hydrate=0';
			const child = loadCompiledFixtureSource(source, {
				id: `${FILE}?octane-hydrate=0`,
				mode: 'client',
				compileOptions,
			});
			const { App } = loadCompiledFixtureSource(source, {
				id: FILE,
				mode: 'client',
				compileOptions,
				runtimeModules: { [request]: child },
			});
			const { App: ServerApp } = loadCompiledFixtureSource(source, {
				id: FILE,
				mode: 'server',
				compileOptions,
			});
			const container = document.createElement('div');
			container.innerHTML = renderToString(ServerApp, { label: 'Reviews: ' }).html;
			const button = container.querySelector('button')!;
			expect(button.textContent).toBe('Reviews: 2');

			const errors: unknown[] = [];
			let root!: ReturnType<typeof hydrateRoot>;
			await act(async () => {
				root = hydrateRoot(
					container,
					App,
					{ label: 'Reviews: ' },
					{
						onRecoverableError: (error) => errors.push(error),
					},
				);
			});
			await act(async () => root.render(App, { label: 'Updated: ' }));
			expect(errors).toEqual([]);
			expect(container.querySelector('button')).toBe(button);
			expect(button.textContent).toBe('Updated: 2');
			root.unmount();
		},
	);

	it('moves a split child past an unused function that reads it', () => {
		const source = `
import { Hydrate } from 'octane';
import { reviewPrefix } from './review-data.js';
function Reviews(props) @{ <button>{(reviewPrefix + props.label) as string}</button> }
const labels = ['unused'];
function Unused() @{ <Reviews label={labels[0]} /> }
const AlsoUnused = () => @{ <Reviews label="unused" /> };
export function App(props) @{
  <Hydrate when={gate}><Reviews label={props.label} /></Hydrate>
}
`;
		const instance = compiler();
		const root = instance.transform(source, FILE, { environment: 'client' })!;
		expect(hasStaticImport(root.code, './review-data.js')).toBe(false);
		const child = instance.transform(source, `${FILE}?octane-hydrate=0`, {
			environment: 'client',
		})!;
		expect(staticImportLocals(child.code, './review-data.js')).toEqual(['reviewPrefix']);
	});

	it.each([
		['an enum', 'enum Size { Last = data.sizes.length }'],
		['a namespace', 'export namespace Registry { export const last = () => data.sizes.length; }'],
		['an import alias', 'import sizes = data.sizes;\nexport const last = sizes.length;'],
	])('keeps an import that only %s next to a split child reads', (_kind, declaration) => {
		const source = `
import { Hydrate } from 'octane';
import * as data from './review-data.js';
${declaration}
export function App() @{ <Hydrate when={gate}><button>Reviews</button></Hydrate> }
`;
		const root = compiler().transform(source, FILE, { environment: 'client' })!;
		expect(staticImportLocals(root.code, './review-data.js')).toEqual(['data']);
	});

	it('keeps a component of a split child with the namespace that it reads', () => {
		const source = `
import { Hydrate } from 'octane';
namespace Labels { export const prefix = 'review:'; }
function Reviews(props) @{ <button>{(Labels.prefix + props.label) as string}</button> }
export function App(props) @{
  <Hydrate when={gate}><Reviews label={props.label} /></Hydrate>
}
`;
		const root = compiler().transform(source, FILE, { environment: 'client' })!;
		expect(identifierArrays(root.code)).toContainEqual(['Reviews', 'props']);
	});

	it('gives a split child what an enum or a parameter property in it reads', () => {
		const source = `
import { Hydrate } from 'octane';
import { reviewPrefix, sizes } from './review-data.js';
function Reviews() @{
  enum Size { Last = sizes.length }
  class Review { constructor(readonly label = reviewPrefix) {} }
  <button>{(new Review().label + Size.Last) as string}</button>
}
export function App() @{ <Hydrate when={gate}><Reviews /></Hydrate> }
`;
		const child = compiler().transform(source, `${FILE}?octane-hydrate=0`, {
			environment: 'client',
		})!;
		expect(staticImportLocals(child.code, './review-data.js')).toEqual(['reviewPrefix', 'sizes']);
	});

	it('moves a split child past an enum and a namespace with a name of their own', () => {
		const source = `
import { Hydrate } from 'octane';
import { sizes } from './review-data.js';
enum Size { sizes = 1, Last = sizes }
namespace Registry { const sizes = [1]; export const last = sizes.length; }
declare namespace Types { const last: typeof sizes; }
export function App() @{
  <main title={Size.Last + Registry.last}>
    <Hydrate when={gate}><button>{sizes.length as string}</button></Hydrate>
  </main>
}
`;
		const root = compiler().transform(source, FILE, { environment: 'client' })!;
		expect(hasStaticImport(root.code, './review-data.js')).toBe(false);
	});

	it('keeps one module identity for declarations shared by sibling split children', () => {
		const source = `
import { Hydrate } from 'octane';
import { createReviews } from './review-data.js';
const Reviews = createReviews();
export function App() @{
  <>
    <Hydrate when={gate}><Reviews label="first" /></Hydrate>
    <Hydrate when={gate}><Reviews label="second" /></Hydrate>
  </>
}
`;
		const instance = compiler();
		const root = instance.transform(source, FILE, { environment: 'client' })!;
		expect(staticImportLocals(root.code, './review-data.js')).toEqual(['createReviews']);
		expect(identifierCallCount(root.code, 'createReviews')).toBe(1);
		expect(identifierArrays(root.code)).toContainEqual(['Reviews']);

		for (const path of ['0', '1']) {
			const child = instance.transform(source, `${FILE}?octane-hydrate=${path}`, {
				environment: 'client',
			})!;
			expect(hasStaticImport(child.code, './review-data.js')).toBe(false);
			expect(identifierCallCount(child.code, 'createReviews')).toBe(0);
		}
	});

	it('preserves authored public exports instead of moving their declarations', () => {
		const source = `
import { Hydrate } from 'octane';
export function Reviews(props) @{ <button>{props.label as string}</button> }
export function App(props) @{
  <Hydrate when={gate}><Reviews label={props.label} /></Hydrate>
}
`;
		const instance = compiler();
		const root = instance.transform(source, FILE, { environment: 'client' })!;
		expect(runtimeExports(root.code)).toEqual(new Set(['Reviews', 'App']));
		expect(identifierArrays(root.code)).toContainEqual(['Reviews', 'props']);

		const child = instance.transform(source, `${FILE}?octane-hydrate=0`, {
			environment: 'client',
		})!;
		expect(runtimeExports(child.code)).toEqual(new Set(['default']));
	});

	it('drops type-only edges while retaining value re-exports and deferred runtime imports', () => {
		const source = `
import { Hydrate } from 'octane';
import type { ReviewShape } from './review-types.js';
import { reviewPrefix, type RuntimeShape } from './review-data.js';
export { publicValue } from './public.js';
function Reviews(props: ReviewShape & RuntimeShape) @{
  <button>{(reviewPrefix + props.label) as string}</button>
}
export function App(props) @{
  <Hydrate when={gate}><Reviews label={props.label} /></Hydrate>
}
`;
		const instance = compiler();
		const root = instance.transform(source, FILE, { environment: 'client' })!;
		expect(hasStaticImport(root.code, './review-types.js')).toBe(false);
		expect(hasStaticImport(root.code, './review-data.js')).toBe(false);
		expect(hasReExport(root.code, './public.js')).toBe(true);

		const child = instance.transform(source, `${FILE}?octane-hydrate=0`, {
			environment: 'client',
		})!;
		expect(hasStaticImport(child.code, './review-types.js')).toBe(false);
		expect(staticImportLocals(child.code, './review-data.js')).toEqual(['reviewPrefix']);
		expect(hasReExport(child.code, './public.js')).toBe(false);
	});

	it('uses literal false as the only split opt-out', () => {
		const source = (split: string) => `
import { Hydrate } from 'octane';
export function App(enabled) @{
  <Hydrate when={gate} ${split}><span data-child="present" /></Hydrate>
}
`;
		const disabled = compiler().transform(source('split={false}'), FILE, {
			environment: 'client',
		})!;
		expect(dynamicImports(disabled.code)).toEqual(new Set());
		expect(disabled.code).toContain('data-child');

		const dynamic = compiler().transform(source('split={enabled}'), FILE, {
			environment: 'client',
		})!;
		expect(dynamicImports(dynamic.code)).toEqual(new Set(['./App.tsrx?octane-hydrate=0']));

		const defaulted = compiler().transform(source(''), FILE, { environment: 'client' })!;
		expect(dynamicImports(defaulted.code)).toEqual(new Set(['./App.tsrx?octane-hydrate=0']));
	});

	it('erases only the exact permanent-static descendant graph from the client', () => {
		const exact = `
import { Hydrate, Hydrate as StaticRange } from 'octane';
import { never as permanently } from 'octane/hydration';
import { StaticNavigation } from './StaticNavigation.tsrx';
export function App() @{
  <StaticRange split={false} when={permanently()}>
    <Hydrate when={gate}><StaticNavigation data-server-only="yes" /></Hydrate>
  </StaticRange>
}
`;
		const client = compiler().transform(exact, FILE, { environment: 'client' })!;
		expect(hasStaticImport(client.code, './StaticNavigation.tsrx')).toBe(false);
		expect(dynamicImports(client.code)).toEqual(new Set());
		expect(client.code).not.toContain('data-server-only');
		expect(client.code).toContain('__PermanentStaticHydrate');

		const server = compiler().transform(exact, FILE, { environment: 'server' })!;
		expect(hasStaticImport(server.code, './StaticNavigation.tsrx')).toBe(true);
		expect(server.code).toContain('data-server-only');
		expect(server.code).toContain('__octanePermanentStatic');

		const configured = `
import { Hydrate } from 'octane';
import { never } from 'octane/hydration';
import { StaticNavigation } from './StaticNavigation.tsrx';
export function App() @{
  <Hydrate split={false} when={never()} onHydrated={done}>
    <StaticNavigation data-server-only="yes" />
  </Hydrate>
}
`;
		const ordinary = compiler().transform(configured, FILE, { environment: 'client' })!;
		expect(hasStaticImport(ordinary.code, './StaticNavigation.tsrx')).toBe(true);
		expect(ordinary.code).toContain('data-server-only');
		expect(ordinary.code).not.toMatch(/__octanePermanentStatic|__PermanentStaticHydrate/);

		const empty = compiler().transform(
			`import { Hydrate } from 'octane'; import { never } from 'octane/hydration'; export function App() @{ <Hydrate split={false} when={never()} /> }`,
			FILE,
			{ environment: 'client' },
		)!;
		expect(dynamicImports(empty.code)).toEqual(new Set());
		expect(empty.code).toContain('__PermanentStaticHydrate');

		for (const inexact of [
			`import { Hydrate } from 'octane'; import { never } from 'octane/hydration'; import { StaticNavigation } from './StaticNavigation.tsrx'; export function App(options) @{ <Hydrate split={false} when={never()} {...options}><StaticNavigation data-server-only="yes" /></Hydrate> }`,
			`import { Hydrate } from 'octane'; import { never as importedNever } from 'octane/hydration'; import { StaticNavigation } from './StaticNavigation.tsrx'; export function App(importedNever) @{ <Hydrate split={false} when={importedNever()}><StaticNavigation data-server-only="yes" /></Hydrate> }`,
			`import { Hydrate } from 'octane'; import { never } from 'octane/hydration'; import { StaticNavigation } from './StaticNavigation.tsrx'; export function App() @{ <Hydrate split={false} when={never()} __static={true}><StaticNavigation data-server-only="yes" /></Hydrate> }`,
		]) {
			const retained = compiler().transform(inexact, FILE, { environment: 'client' })!;
			expect(hasStaticImport(retained.code, './StaticNavigation.tsrx')).toBe(true);
			expect(retained.code).toContain('data-server-only');
			expect(retained.code).not.toMatch(/__octanePermanentStatic|__PermanentStaticHydrate/);
		}
	});

	it('removes private declaration chains reachable only from a permanent-static range', () => {
		const source = `
import { Hydrate } from 'octane';
import { never } from 'octane/hydration';
import { StaticNavigation } from './StaticNavigation.tsrx';
function StaticLeaf() @{ <StaticNavigation data-server-only="leaf" /> }
function StaticShell() @{ <StaticLeaf /> }
function RetainedHelper() @{ <span data-client-retained="yes" /> }
export function App() @{
  <main>
    <Hydrate split={false} when={never()}><StaticShell /></Hydrate>
    <RetainedHelper />
  </main>
}
`;
		const client = compiler().transform(source, FILE, { environment: 'client' })!;
		expect(hasStaticImport(client.code, './StaticNavigation.tsrx')).toBe(false);
		expect(client.code).not.toContain('StaticLeaf');
		expect(client.code).not.toContain('StaticShell');
		expect(client.code).toContain('data-client-retained');

		const server = compiler().transform(source, FILE, { environment: 'server' })!;
		expect(hasStaticImport(server.code, './StaticNavigation.tsrx')).toBe(true);
		expect(server.code).toContain('data-server-only');

		const shared = source.replace('<RetainedHelper />', '<><StaticShell /><RetainedHelper /></>');
		const retained = compiler().transform(shared, FILE, { environment: 'client' })!;
		expect(hasStaticImport(retained.code, './StaticNavigation.tsrx')).toBe(true);
		expect(retained.code).toContain('data-server-only');

		const coupledInitializer = source.replace(
			'function StaticShell() @{ <StaticLeaf /> }',
			`const StaticShell = function StaticShell() @{ <StaticLeaf /> }, unrelated = observeClientModule();`,
		);
		const conservative = compiler().transform(coupledInitializer, FILE, {
			environment: 'client',
		})!;
		expect(conservative.code).toContain('observeClientModule');
		expect(hasStaticImport(conservative.code, './StaticNavigation.tsrx')).toBe(true);
	});

	it('preserves a permanent-static declaration graph exported by a later specifier', () => {
		const source = `
import { Hydrate } from 'octane';
import { never } from 'octane/hydration';
import { StaticNavigation } from './StaticNavigation.tsrx';
function StaticLeaf() @{ <StaticNavigation data-server-only="leaf" /> }
function StaticShell() @{ <StaticLeaf /> }
export { StaticShell as PublicStaticShell };
export function App() @{
  <Hydrate split={false} when={never()}><StaticShell /></Hydrate>
}
`;
		const client = compiler().transform(source, FILE, { environment: 'client' })!;
		expect(hasStaticImport(client.code, './StaticNavigation.tsrx')).toBe(true);
		expect(client.code).toContain('function StaticLeaf');
		expect(client.code).toContain('function StaticShell');
		expect(client.code).toContain('export { StaticShell as PublicStaticShell }');
	});

	// `export = …` has no ES-module lowering; the compiler rejects it outright
	// (typescript-runtime-lowering.test.ts), so it cannot retain a declaration.
	it.each([
		['a runtime enum initializer', 'export enum RuntimeValue { value = StaticShell() }'],
		[
			'a runtime namespace initializer',
			'export namespace RuntimeValue { export const value = StaticShell }',
		],
		['a runtime export-import alias', 'export import RuntimeAlias = StaticShell.Member;'],
		[
			'a TypeScript parameter-property default',
			'export class Retained { constructor(public shell = StaticShell) {} }',
		],
		[
			'a parameter default before a body var',
			'export function Retained(value = StaticShell) { var StaticShell; return value }',
		],
		[
			'a use outside a nested class static-block var',
			'export function Retained() { class Local { static { var StaticShell } } return StaticShell }',
		],
		[
			'a declaration name observed through direct eval',
			"export function Retained() { return eval('StaticShell') }",
		],
	])('does not erase a declaration referenced by %s', (_name, retainedSource) => {
		const source = `
import { Hydrate } from 'octane';
import { never } from 'octane/hydration';
function StaticShell() { return <b /> }
${retainedSource}
function App() {
  return <Hydrate split={false} when={never()}><StaticShell /></Hydrate>;
}
`;
		const client = compiler().transform(source, FILE, { environment: 'client' })!;
		expect(client.code).toContain('function StaticShell');
		expect(client.code).toContain('__PermanentStaticHydrate');
	});

	it('erases an inner permanent-static graph from an ordinary split child', () => {
		const source = `
import { Hydrate } from 'octane';
import { never } from 'octane/hydration';
import { StaticNavigation } from './StaticNavigation.tsrx';
export function App() @{
  <Hydrate when={gate}>
    <section>
      <Hydrate split={false} when={never()}>
        <StaticNavigation data-server-only="yes" />
      </Hydrate>
    </section>
  </Hydrate>
}
`;
		const root = compiler().transform(source, FILE, { environment: 'client' })!;
		expect(dynamicImports(root.code)).toEqual(new Set(['./App.tsrx?octane-hydrate=0']));
		const child = compiler().transform(source, `${FILE}?octane-hydrate=0`, {
			environment: 'client',
		})!;
		expect(hasStaticImport(child.code, './StaticNavigation.tsrx')).toBe(false);
		expect(dynamicImports(child.code)).toEqual(new Set());
		expect(child.code).not.toContain('data-server-only');
	});

	it('derives stable nested paths from the original source', () => {
		const source = `
import { Hydrate as Deferred } from 'octane';
export function App(props) @{
  <Deferred when={gate}>
    <article data-outer={props.outer}>
      <Deferred when={gate}><strong data-inner={props.inner}>inner</strong></Deferred>
    </article>
  </Deferred>
}
`;
		const root = compiler().transform(source, FILE, { environment: 'client' })!;
		expect(dynamicImports(root.code)).toEqual(new Set(['./App.tsrx?octane-hydrate=0']));

		const outer = compiler().transform(source, `${FILE}?octane-hydrate=0`, {
			environment: 'client',
		})!;
		expect(outer.code).toContain('data-outer');
		expect(outer.code).not.toContain('data-inner');
		expect(dynamicImports(outer.code)).toEqual(new Set(['./App.tsrx?octane-hydrate=0.0']));

		const inner = compiler().transform(source, `${FILE}?octane-hydrate=0.0`, {
			environment: 'client',
		})!;
		expect(inner.code).toContain('data-inner');
		expect(dynamicImports(inner.code)).toEqual(new Set());
	});

	it('keeps nested splitting active through a split-disabled parent', () => {
		const source = `
import { Hydrate } from 'octane';
export function App() @{
  <>
    <Hydrate when={gate} split={false}>
      <Hydrate when={gate}><b data-nested="yes" /></Hydrate>
    </Hydrate>
    <Hydrate when={gate}><i data-sibling="yes" /></Hydrate>
  </>
}
`;
		const root = compiler().transform(source, FILE, { environment: 'client' })!;
		expect(dynamicImports(root.code)).toEqual(
			new Set(['./App.tsrx?octane-hydrate=0.0', './App.tsrx?octane-hydrate=1']),
		);
		expect(root.code).not.toContain('data-nested');
		expect(root.code).not.toContain('data-sibling');
	});

	it.each(
		[false, true].flatMap((dev) =>
			(
				[
					[
						'only in the inner part',
						['0.0', '0'],
						`<Hydrate when={load()}><div><Hydrate when={load()}><Reviews /></Hydrate></div></Hydrate>`,
					],
					[
						'only in the innermost of three parts',
						['0.0.0', '0.0', '0'],
						`<Hydrate when={load()}><div><Hydrate when={load()}><section><Hydrate when={load()}><Reviews /></Hydrate></section></Hydrate></div></Hydrate>`,
					],
					[
						'below a split-disabled part',
						['0.0.0', '0'],
						`<Hydrate when={load()}><div><Hydrate when={load()} split={false}><section><Hydrate when={load()}><Reviews /></Hydrate></section></Hydrate></div></Hydrate>`,
					],
					[
						'in two inner parts',
						['0.1', '0.0', '0'],
						`<Hydrate when={load()}><div><Hydrate when={load()}><Reviews /></Hydrate><Hydrate when={load()}><Reviews /></Hydrate></div></Hydrate>`,
					],
					[
						'in the outer and the inner part',
						['0.0', '0'],
						`<Hydrate when={load()}><div><Reviews /><Hydrate when={load()}><Reviews /></Hydrate></div></Hydrate>`,
					],
					[
						'in one part and in the static text of the next',
						['0', '1'],
						`<main><Hydrate when={load()}><Reviews /></Hydrate><Hydrate when={load()}><p><Hydrate split={false} when={never()}><Reviews /></Hydrate></p></Hydrate></main>`,
					],
				] as const
			).map(([use, paths, content]) => ({ use, dev, paths, content })),
		),
	)(
		'hydrates parts with a same-module component used $use (dev=$dev)',
		async ({ dev, paths, content }) => {
			const source = `
import { Hydrate, useState } from 'octane';
import { load, never } from 'octane/hydration';
function Reviews() @{
  const [count, setCount] = useState(0);
  <button onClick={() => setCount(count + 1)}>{'Reviews ' + count}</button>
}
export function App() @{ ${content} }
`;
			const runtimeModules: Record<string, any> = {};
			const evaluate = (query: string, mode: 'client' | 'server') =>
				loadCompiledFixtureSource(source, {
					id: FILE + query,
					mode,
					compileOptions: { dev, hmr: false },
					runtimeModules,
				});
			for (const path of paths) {
				const query = `?octane-hydrate=${path}`;
				runtimeModules[`./App.tsrx${query}`] = evaluate(query, 'client');
			}
			const { App } = evaluate('', 'client');
			const { App: ServerApp } = evaluate('', 'server');
			const host = document.createElement('div');
			host.innerHTML = renderToString(ServerApp).html;
			document.body.append(host);
			const buttons = [...host.querySelectorAll('button')];
			const errors: unknown[] = [];
			let root!: ReturnType<typeof hydrateRoot>;
			try {
				await act(async () => {
					root = hydrateRoot(host, App, undefined, {
						onRecoverableError: (error) => errors.push(error),
					});
				});
				for (const button of buttons) await act(async () => button.click());
				expect(buttons.map((button) => button.textContent)).toEqual(
					buttons.map((button) => (button.closest('p') ? 'Reviews 0' : 'Reviews 1')),
				);
				expect([...host.querySelectorAll('button')]).toEqual(buttons);
				expect(errors).toEqual([]);
			} finally {
				root?.unmount();
				host.remove();
			}
		},
	);

	it('can derive a queried child in a fresh compiler instance', () => {
		const source = `
import { Hydrate } from 'octane';
export function App(props) @{
  <Hydrate when={gate}><aside data-value={props.value}>deferred</aside></Hydrate>
}
`;
		const first = compiler().transform(source, `${FILE}?octane-hydrate=0`, {
			environment: 'client',
		})!;
		const fresh = compiler().transform(source, `${FILE}?octane-hydrate=0`, {
			environment: 'client',
		})!;
		expect(fresh.code).toBe(first.code);
		expect(fresh.map).toEqual(first.map);
	});

	it('applies the same root, query, and server preparation through compile()', () => {
		const source = `
import { Hydrate } from 'octane';
export function App(props) @{
  <Hydrate when={gate} fallback={<i data-fallback="client" />}>
    <aside data-direct-compile={props.value}>deferred</aside>
  </Hydrate>
}
`;
		const root = compile(source, '/src/App.tsrx', { hmr: false });
		expect(dynamicImports(root.code)).toEqual(new Set(['./App.tsrx?octane-hydrate=0']));
		expect(root.code).not.toContain('data-direct-compile');

		const child = compile(source, '/src/App.tsrx?octane-hydrate=0', { hmr: false });
		expect(child.code).toContain('data-direct-compile');
		expect(child.map.sourcesContent).toEqual([source]);

		const server = compile(source, '/src/App.tsrx', { mode: 'server' });
		expect(server.code).toContain('data-direct-compile');
		expect(server.code).not.toContain('data-fallback');
	});

	it('keeps composed child expression mappings anchored to authored source', () => {
		const source = `
import { Hydrate } from 'octane';
export function App(props) @{
  const local = props.label;
  <Hydrate when={gate}><span data-label={local}>mapped</span></Hydrate>
}
`;
		const child = compiler().transform(source, `${FILE}?octane-hydrate=0`, {
			environment: 'client',
		})!;
		const original = mappedOriginalPosition(child.code, child.map, 'local');
		expect(source.split('\n')[original.line]).toContain('data-label={local}');
		expect(original.column).toBe(source.split('\n')[original.line].indexOf('local'));
	});

	it.each([false, true])(
		'hydrates a part that asks for a global which does not exist (dev=%s)',
		async (dev) => {
			const source = `
import { Hydrate } from 'octane';
import { load } from 'octane/hydration';
export function App() @{
  <Hydrate when={load()}><button>{typeof analytics === 'undefined' ? 'off' : 'on'}</button></Hydrate>
}
`;
			const evaluate = (query: string, mode: 'client' | 'server', runtimeModules = {}) =>
				loadCompiledFixtureSource(source, {
					id: FILE + query,
					mode,
					compileOptions: { dev, hmr: false },
					runtimeModules,
				});
			const { App } = evaluate('', 'client', {
				'./App.tsrx?octane-hydrate=0': evaluate('?octane-hydrate=0', 'client'),
			});
			const { App: ServerApp } = evaluate('', 'server');
			const host = document.createElement('div');
			host.innerHTML = renderToString(ServerApp).html;
			const button = host.querySelector('button');
			let root!: ReturnType<typeof hydrateRoot>;
			await act(async () => {
				root = hydrateRoot(host, App);
			});
			expect(host.innerHTML).toContain('off');
			expect(host.querySelector('button')).toBe(button);
			root.unmount();
		},
	);

	it.each([
		['word', "const word = 'text';"],
		['word', "if (gate) { var word = 'text'; }"],
		['Number', "for (var Number of ['text']);"],
	])('passes on `%s` when a class `static` block around a part has `%s`', (name, statement) => {
		const source = `
import { Hydrate } from 'octane';
export const parse = (value) => Number(value);
export class Page {
  static {
    ${statement}
    Page.View = function View() @{ <Hydrate when={gate}><p>{${name} as string}</p></Hydrate> };
  }
}
`;
		const root = compiler().transform(source, FILE, { environment: 'client' })!;
		expect(identifierArrays(root.code)).toContainEqual([name]);
	});

	it.each([
		['a component', (view) => `export function View() @{ ${view} }`],
		['a class `static` block', (view) => `export class Page { static { Page.view = ${view}; } }`],
	])('imports `row` for a part next to an `@for (var row of rows)` in %s', (_place, page) => {
		const source = `
import { Hydrate } from 'octane';
import { row, rows } from './rows';
${page(
	'<div>@for (var row of rows) { <i>{row as string}</i> }<Hydrate when={gate}><p>{row as string}</p></Hydrate></div>',
)}
`;
		const root = compiler().transform(source, FILE, { environment: 'client' })!;
		const part = compiler().transform(source, `${FILE}?octane-hydrate=0`, {
			environment: 'client',
		})!;
		expect(identifierArrays(root.code)).not.toContainEqual(['row']);
		expect(part.code).toContain("import { row } from './rows'");
	});

	it.each([
		['a namespace', 'namespace Names { export const list = VIEW; export const first = row; }'],
		[
			'an enum',
			'export function names() { const list = VIEW; enum Names { First = row.length } return [list, Names.First]; }',
		],
	])('keeps the import `row` that %s reads next to an `@for (var row of rows)`', (_name, code) => {
		const source = `
import { Hydrate } from 'octane';
import { row, rows } from './rows';
${code.replace('VIEW', '<ul>@for (var row of rows) { <li>{row as string}</li> }</ul>')}
export function View() @{ <main><Hydrate when={gate}><p>{row as string}</p></Hydrate></main> }
`;
		const root = compiler().transform(source, FILE, { environment: 'client' })!;
		const part = compiler().transform(source, `${FILE}?octane-hydrate=0`, {
			environment: 'client',
		})!;
		expect(root.code).toContain("import { row, rows } from './rows'");
		expect(identifierArrays(root.code)).not.toContainEqual(['row']);
		expect(part.code).toContain("import { row } from './rows'");
	});

	it('only recognizes direct static Hydrate imports and respects lexical shadowing', () => {
		const namespace = `
import * as Octane from 'octane';
export function App() @{ <Octane.Hydrate when={gate}><b>child</b></Octane.Hydrate> }
`;
		expect(
			dynamicImports(compiler().transform(namespace, FILE, { environment: 'client' })!.code),
		).toEqual(new Set());

		const indirect = `
import { Hydrate } from 'octane';
const Wrapped = Hydrate;
export function App() @{ <Wrapped when={gate}><b>child</b></Wrapped> }
`;
		expect(
			dynamicImports(compiler().transform(indirect, FILE, { environment: 'client' })!.code),
		).toEqual(new Set());

		const shadowed = `
import { Hydrate as Deferred } from 'octane';
export function App(Deferred) @{ <Deferred when={gate}><b>child</b></Deferred> }
`;
		expect(
			dynamicImports(compiler().transform(shadowed, FILE, { environment: 'client' })!.code),
		).toEqual(new Set());
	});

	it('limits directive bindings that shadow Hydrate to their own arm', () => {
		// Only the `@default` arm still renders the imported Hydrate.
		const arm = `
import { Hydrate as Deferred } from 'octane';
import { Custom } from './Custom.tsrx';
export function App(props) @{
  @switch (props.kind) {
    @case 'local': {
      const Deferred = Custom;
      <Deferred when={gate}><b>local</b></Deferred>
    }
    @default: {
      <Deferred when={gate}><b>imported</b></Deferred>
    }
  }
}
`;
		expect(
			dynamicImports(compiler().transform(arm, FILE, { environment: 'client' })!.code),
		).toEqual(new Set(['./App.tsrx?octane-hydrate=0']));

		// `@empty` renders without a row, so the loop binding does not reach it.
		const empty = `
import { Hydrate as Deferred } from 'octane';
export function App(props) @{
  <ul>
    @for (const Deferred of props.rows) { <li>{Deferred as string}</li> }
    @empty { <Deferred when={gate}><b>empty</b></Deferred> }
  </ul>
}
`;
		expect(
			dynamicImports(compiler().transform(empty, FILE, { environment: 'client' })!.code),
		).toEqual(new Set(['./App.tsrx?octane-hydrate=0']));
	});

	it('preserves nested component hooks and ordinary-function receivers in split children', () => {
		const source = `
import { Hydrate, useState } from 'octane';
import { Renderer } from './Renderer.tsrx';
export function App() @{
  <Hydrate when={gate}>
    <Renderer
      component={function Inline() { const [value] = useState('ready'); return <span>{value}</span>; }}
      behavior={{ read() { return super.read(); } }}
    />
    <button onClick={function () { this.disabled = true; }}>go</button>
  </Hydrate>
}
`;
		const instance = compiler();
		const root = instance.transform(source, FILE, { environment: 'client' })!;
		expect(dynamicImports(root.code)).toEqual(new Set(['./App.tsrx?octane-hydrate=0']));
		expect(staticImportLocals(root.code, './Renderer.tsrx')).toEqual([]);

		const child = instance.transform(source, `${FILE}?octane-hydrate=0`, {
			environment: 'client',
		})!;
		expect(runtimeExports(child.code)).toEqual(new Set(['default']));
		expect(staticImportLocals(child.code, './Renderer.tsrx')).toEqual(['Renderer']);
		expect(identifierCallCount(child.code, 'useState')).toBeGreaterThan(0);
		expect(nodeTypeCount(child.code, 'ThisExpression')).toBeGreaterThan(0);
		expect(nodeTypeCount(child.code, 'Super')).toBeGreaterThan(0);
	});

	it('keeps scoped-style hashes identical across client and server compiles of a split module', () => {
		// Scope hashes are position-derived, and the client extraction and server
		// fallback strip shift a trailing <style> differently. The compiles must
		// agree on the emitted hash classes or every server-rendered scope class
		// hydration-mismatches.
		const source = `
import { Hydrate } from 'octane';
import { Reviews } from './Reviews.tsrx';
export function App() @{
  <section class="host">
    <Hydrate when={gate} fallback={<p>Loading</p>}>
      <Reviews />
    </Hydrate>
    <style>
      .host { color: red; }
    </style>
  </section>
}
`;
		const instance = compiler();
		const hashes = (code: string) => new Set(code.match(/tsrx-[0-9a-z]+/g) ?? []);
		const client = hashes(instance.transform(source, FILE, { environment: 'client' })!.code);
		const server = hashes(instance.transform(source, FILE, { environment: 'server' })!.code);
		expect(client.size).toBeGreaterThan(0);
		expect(client).toEqual(server);
	});

	it('keeps owning scoped styles while erasing permanent-static runtime children', () => {
		const source = `
import { Hydrate } from 'octane';
import { never } from 'octane/hydration';
import { StaticNavigation } from './StaticNavigation.tsrx';
export function App() @{
  <main class="host">
    <Hydrate split={false} when={never()}>
      <section class="static"><StaticNavigation /></section>
      <style>
        .host, .static { color: red; }
      </style>
    </Hydrate>
    <p class="live">Live sibling</p>
  </main>
}
`;
		const hashes = (code: string) => new Set(code.match(/tsrx-[0-9a-z]+/g) ?? []);
		const clientCode = compile(source, FILE, { hmr: false }).code;
		const serverCode = compile(source, FILE, { hmr: false, mode: 'server' }).code;
		expect(hasStaticImport(clientCode, './StaticNavigation.tsrx')).toBe(false);
		expect(clientCode).not.toContain('StaticNavigation');
		// The erased children still own their sheet on the client, under the
		// server's hash. The block's scope is the boundary's children list: the
		// server stamps the static section and keeps `.static`, while `.host`
		// (the container, outside the scope) prunes on both sides; the client
		// never renders the erased section, so its copy prunes `.static` too —
		// hydration adopts the server's sheet by hash. The live sibling outside
		// the boundary carries no hash on either side.
		expect(serverCode).toContain('/* (unused) .host,*/ .static.tsrx-');
		expect(serverCode).toContain('static tsrx-');
		expect(clientCode).toContain('/* (unused) .host, .static { color: red; }*/');
		expect(clientCode).not.toContain('live tsrx-');
		expect(serverCode).not.toContain('live tsrx-');
		expect(hashes(clientCode).size).toBeGreaterThan(0);
		expect(hashes(clientCode)).toEqual(hashes(serverCode));
	});

	const assigning = (declaration: string, handler: string, attributes = 'when={gate}') =>
		`import { Hydrate } from 'octane'; ${declaration}
export function App({ gate }) @{ <main><b>{count as string}</b><Hydrate ${attributes}><button onClick={${handler}}>+</button></Hydrate></main> }`;
	const transformPart = (source: string, part = '0') =>
		compiler().transform(source, `${FILE}?octane-hydrate=${part}`, { environment: 'client' });

	it.each([
		'() => { count++; }',
		'() => { count += 2; }',
		'() => { [count] = [1]; }',
		'() => { ({ count = 1 } = {}); }',
		'() => { for (count of [1, 2]) {} }',
		'() => { (count as any) = 1; }',
		'() => { const later = () => { count = 1; }; later(); }',
	])('reports a split child that assigns an outer variable: %s', (handler) => {
		const source = assigning('let count = 0;', handler);
		let thrown: any = null;
		try {
			transformPart(source);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toMatchObject({
			code: 'OCTANE_HYDRATE_CAPTURE_ASSIGNMENT',
			filename: '/src/App.tsrx',
			loc: { line: 2 },
		});
		expect(thrown.message).toContain('`count`');
		expect(thrown.message).toContain('split={false}');
	});

	it('does not suggest split={false} for an independent child that assigns an outer variable', () => {
		const source = assigning('let count = 0;', '() => { count++; }', 'independent when={gate}');
		expect(() => transformPart(source)).toThrow(
			/cannot assign `count`.*state of a child component/,
		);
	});

	it.each([
		['a parameter', 'let count = 0;', '(count) => { count = 1; }'],
		['a variable of the handler', 'let count = 0;', '() => { let count = 1; count++; }'],
		['a loop variable', 'let count = 0;', '() => { for (let count of [1]) count++; }'],
		['a function outside', 'let count = 0; function add() { count++; }', '() => add()'],
		['a field', 'const count = { value: 0 };', '() => { count.value++; }'],
	])('allows a split child to change %s', (_name, declaration, handler) => {
		expect(() => transformPart(assigning(declaration, handler))).not.toThrow();
	});

	it('allows assignments to a module variable that moves with the split child', () => {
		const source = `import { Hydrate } from 'octane'; let count = 0;
export function App({ gate }) @{ <Hydrate when={gate}><button onClick={() => { count++; }}>+</button></Hydrate> }`;
		expect(transformPart(source)?.code).toContain('let count = 0');
	});

	it('ignores assignments in static children of a split child', () => {
		const source = `import { Hydrate } from 'octane'; import { never } from 'octane/hydration'; let count = 0;
export function App({ gate }) @{ <main><b>{count as string}</b><Hydrate when={gate}><section><Hydrate split={false} when={never()}><button onClick={() => { count++; }}>+</button></Hydrate></section></Hydrate></main> }`;
		expect(() => transformPart(source)).not.toThrow();
	});

	it.each([
		{
			code: 'OCTANE_HYDRATE_FUNCTION_CHILD',
			source: `import { Hydrate } from 'octane'; export function App() @{ <Hydrate when={gate}>{() => <b />}</Hydrate> }`,
		},
		{
			code: 'OCTANE_HYDRATE_DIRECT_HOOK',
			source: `import { Hydrate, useState as state } from 'octane'; export function App() @{ <Hydrate when={gate}>{state(0)}</Hydrate> }`,
		},
		{
			code: 'OCTANE_HYDRATE_THIS_CAPTURE',
			source: `import { Hydrate } from 'octane'; export function App() @{ <Hydrate when={gate}>{this.value}</Hydrate> }`,
		},
		{
			code: 'OCTANE_HYDRATE_SUPER_CAPTURE',
			source: `import { Hydrate } from 'octane'; class Base {} class App extends Base { render() { return <Hydrate when={gate}>{super.value}</Hydrate> } }`,
		},
		{
			code: 'OCTANE_HYDRATE_DIRECT_CHILDREN',
			source: `import { Hydrate } from 'octane'; export function App(child) @{ <Hydrate when={gate} children={child}></Hydrate> }`,
		},
		{
			code: 'OCTANE_HYDRATE_SPLIT_STYLE',
			source: `import { Hydrate } from 'octane'; export function App() @{ <div><style>.x { color: red; }</style><p class="x">out</p><Hydrate when={gate}><span class="x">in</span></Hydrate></div> }`,
		},
	])('reports unsupported extraction as $code', ({ source, code }) => {
		let thrown: any = null;
		try {
			compiler().transform(source, FILE, { environment: 'client' });
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toMatchObject({ code, filename: '/src/App.tsrx' });
		expect(thrown.message).toContain('split={false}');
	});

	it.each([
		{
			code: 'OCTANE_HYDRATE_THIS_CAPTURE',
			source: `import { Hydrate } from 'octane'; class App { render() { return <Hydrate when={gate}><button onClick={() => this.value} /></Hydrate> } }`,
		},
		{
			code: 'OCTANE_HYDRATE_SUPER_CAPTURE',
			source: `import { Hydrate } from 'octane'; class Base { read() {} } class App extends Base { render() { return <Hydrate when={gate}><button onClick={() => super.read()} /></Hydrate> } }`,
		},
	])('still reports lexical arrow capture as $code', ({ source, code }) => {
		let thrown: any = null;
		try {
			compiler().transform(source, FILE, { environment: 'client' });
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toMatchObject({ code, filename: '/src/App.tsrx' });
		expect(thrown.message).toContain('split={false}');
	});

	it('does not apply extraction diagnostics after the literal opt-out', () => {
		const source = `
import { Hydrate, useState as state } from 'octane';
export function App() @{
  <Hydrate when={gate} split={false}>{state(0)}</Hydrate>
}
`;
		expect(() => compiler().transform(source, FILE, { environment: 'client' })).not.toThrow();
	});

	it('compiles a complete style scope that sits entirely inside a split child', () => {
		// Plan S8.5: the block and the hosts it stamps are all inside the
		// boundary, so both compiles keep the authored-position hash.
		const source = `
import { Hydrate } from 'octane';
export function App() @{
  <Hydrate when={gate}>
    <div>
      <style>.x { color: red; }</style>
      <span class="x">inside</span>
    </div>
  </Hydrate>
}
`;
		const hashes = (code: string) => new Set(code.match(/tsrx-[0-9a-z]+/g) ?? []);
		const instance = compiler();
		const parent = instance.transform(source, FILE, { environment: 'client' })!;
		const child = instance.transform(source, `${FILE}?octane-hydrate=0`, {
			environment: 'client',
		})!;
		const server = instance.transform(source, FILE, { environment: 'server' })!;
		expect(dynamicImports(parent.code)).toEqual(new Set(['./App.tsrx?octane-hydrate=0']));
		expect(hashes(child.code).size).toBeGreaterThan(0);
		expect(hashes(child.code)).toEqual(hashes(server.code));
		expect(child.code).toContain('.x.tsrx-');
		expect(server.code).toContain('.x.tsrx-');
		expect(server.code).toContain('class="x tsrx-');
	});

	it('rejects a style scope that straddles a split boundary', () => {
		const source = `
import { Hydrate } from 'octane';
export function App() @{
  <div>
    <style>.x { color: red; }</style>
    <p class="x">outside</p>
    <Hydrate when={gate}>
      <span class="x">inside</span>
    </Hydrate>
  </div>
}
`;
		let thrown: any = null;
		try {
			compiler().transform(source, FILE, { environment: 'client' });
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toMatchObject({ code: 'OCTANE_HYDRATE_SPLIT_STYLE', filename: '/src/App.tsrx' });
		expect(thrown.message).toContain('straddle a split Hydrate boundary');
		expect(thrown.message).toContain('split={false}');
	});

	it('reports a straddling style in a later component at its authored location', () => {
		const source = `import { Hydrate } from 'octane';
export function First() @{ <Hydrate when={true}><span>first</span></Hydrate> }
export function Second() @{
  <div>
    <Hydrate when={true}><span class="x">second</span></Hydrate>
    <style>.x { color: red; }</style>
  </div>
}`;
		expect(() => compiler().transform(source, FILE, { environment: 'client' })).toThrowError(
			expect.objectContaining({
				code: 'OCTANE_HYDRATE_SPLIT_STYLE',
				filename: '/src/App.tsrx',
				loc: expect.objectContaining({ line: 6, column: 4 }),
			}),
		);
	});

	it('rejects a style scope that straddles a split boundary through a namespaced host', () => {
		// A namespaced host is stamped by the style-scope pass. If the
		// straddle check missed it, a parent-list <style> would extract
		// while the server still stamped the host — disagreeing class lists.
		const source = `
import { Hydrate } from 'octane';
export function App() @{
  <div>
    <style>.x { color: red; }</style>
    <Hydrate when={gate}>
      <svg:rect class="x" />
    </Hydrate>
  </div>
}
`;
		let thrown: any = null;
		try {
			compiler().transform(source, FILE, { environment: 'client' });
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toMatchObject({ code: 'OCTANE_HYDRATE_SPLIT_STYLE', filename: '/src/App.tsrx' });
		expect(thrown.message).toContain('straddle a split Hydrate boundary');
		expect(thrown.message).toContain('split={false}');
	});

	it('permits scoped styles under split={false} and inside nested split-child functions', () => {
		// split={false} keeps children in the owning component, so its style
		// scope stays whole; a style nested in a function never joined that
		// scope, so extraction may move it freely.
		const optedOut = `import { Hydrate } from 'octane'; export function App() @{ <Hydrate when={gate} split={false}><div class="x"><style>.x { color: red; }</style></div></Hydrate> }`;
		expect(() => compiler().transform(optedOut, FILE, { environment: 'client' })).not.toThrow();
		const nested = `import { Hydrate } from 'octane'; import { Renderer } from './Renderer.tsrx'; export function App() @{ <Hydrate when={gate}><Renderer component={function Inline() @{ <div class="x"><style>.x { color: red; }</style></div> }} /></Hydrate> }`;
		expect(() => compiler().transform(nested, FILE, { environment: 'client' })).not.toThrow();
	});

	it('omits fallback work from safe server-only object spreads', () => {
		const source = `
import { Hydrate } from 'octane';
export function App() @{
  const singleUse = { when: gate, fallback: singleFallback(), label: 'single' };
  const shared = { when: gate, fallback: sharedFallback() };
  consume(shared);
  <>
    <Hydrate split={false} {...{ when: gate, fallback: inlineFallback(), label: 'inline' }}><b /></Hydrate>
    <Hydrate split={false} {...singleUse}><i /></Hydrate>
    <Hydrate split={false} {...shared}><u /></Hydrate>
    <Hydrate split={false} {...dynamicOptions()}><em /></Hydrate>
  </>
}
`;
		const client = compile(source, '/src/App.tsrx', { hmr: false });
		expect(identifierCallCount(client.code, 'inlineFallback')).toBe(1);
		expect(identifierCallCount(client.code, 'singleFallback')).toBe(1);
		expect(identifierCallCount(client.code, 'sharedFallback')).toBe(1);
		expect(identifierCallCount(client.code, 'dynamicOptions')).toBe(1);

		const server = compile(source, '/src/App.tsrx', { mode: 'server' });
		expect(identifierCallCount(server.code, 'inlineFallback')).toBe(0);
		expect(identifierCallCount(server.code, 'singleFallback')).toBe(0);
		expect(identifierCallCount(server.code, 'sharedFallback')).toBe(1);
		expect(identifierCallCount(server.code, 'dynamicOptions')).toBe(1);
	});

	it('emits a stable strict-independent island template and parent-free activation module', () => {
		const source = `
import { Hydrate } from 'octane';
import { choose } from './actions';
export function App(props) @{
  <Hydrate independent when={props.ready}>
    <button class="choice" onClick={() => choose(props.city)}>{props.city as string}</button>
    <style>.choice { color: red; }</style>
  </Hydrate>
}
`;
		const instance = compiler();
		const client = instance.transform(source, FILE, { environment: 'client' })!;
		const server = instance.transform(source, FILE, { environment: 'server' })!;
		const fresh = compiler().transform(source, FILE, { environment: 'client' })!;

		expect(client.independentWidgets).toEqual(server.independentWidgets);
		expect(client.independentWidgets).toEqual(fresh.independentWidgets);
		expect(client.independentWidgets).toEqual([
			expect.objectContaining({
				version: 1,
				boundaryId: expect.stringMatching(/^w:[a-f0-9]+$/),
				moduleId: '/src/App.tsrx',
				exportName: 'default',
				request: './App.tsrx?octane-hydrate=0',
				captureSchema: [{ name: 'props', type: 'json' }],
				parentDependencies: false,
			}),
		]);
		expect(dynamicImports(client.code)).toEqual(new Set(['./App.tsrx?octane-hydrate=0']));
		expect(client.code).toContain('__independent');
		expect(client.code).toContain('__independentLoad');
		expect(client.code).not.toContain('__data');
		expect(server.code).toContain('__independent');
		expect(dynamicImports(server.code)).toEqual(new Set());

		const child = instance.transform(source, `${FILE}?octane-hydrate=0`, {
			environment: 'client',
		})!;
		expect(child.code).toContain('createIndependentHydrateActivator');
		expect(child.code).toContain('export default');
		expect(child.code).toContain('.choice.tsrx-');
	});

	it('rejects independent ownership that is dynamic, spread-coupled, or split-disabled', () => {
		for (const [source, code] of [
			[
				`import { Hydrate } from 'octane'; export function App(props) @{ <Hydrate independent={props.independent} when={true}><b /></Hydrate> }`,
				'OCTANE_HYDRATE_INDEPENDENT_LITERAL',
			],
			[
				`import { Hydrate } from 'octane'; export function App(props) @{ <Hydrate independent when={true} {...props}><b /></Hydrate> }`,
				'OCTANE_HYDRATE_INDEPENDENT_SPREAD',
			],
			[
				`import { Hydrate } from 'octane'; export function App() @{ <Hydrate independent split={false} when={true}><b /></Hydrate> }`,
				'OCTANE_HYDRATE_INDEPENDENT_SPLIT',
			],
		] as const) {
			let thrown: unknown;
			try {
				compiler().transform(source, FILE, { environment: 'client' });
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toMatchObject({ code });
		}
	});

	it('rejects parent lifecycle captures but permits callbacks over serializable inputs', () => {
		const parentOwned = `
import { Hydrate, useRef } from 'octane';
export function App() @{
  const mapRef = useRef(null);
  <Hydrate independent when={true}><button onClick={() => mapRef.current?.focus()}>focus</button></Hydrate>
}
`;
		let thrown: unknown;
		try {
			compiler().transform(parentOwned, FILE, { environment: 'client' });
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toMatchObject({ code: 'OCTANE_HYDRATE_INDEPENDENT_OWNER_CAPTURE' });

		const serializable = `
import { Hydrate } from 'octane';
import { choose } from './actions';
export function App(props) @{
  <Hydrate independent when={true}><button onClick={() => choose(props.city)}>{props.city as string}</button></Hydrate>
}
`;
		expect(() => compiler().transform(serializable, FILE, { environment: 'client' })).not.toThrow();
	});

	it('checks component parameter defaults as owner initializers', () => {
		const source = (params: string) => `
import { Hydrate, useRef } from 'octane';
import { interaction } from 'octane/hydration';
import { choose } from './actions';
export function App(${params}) @{
  <Hydrate independent when={interaction()}><button onClick={() => choose(value)}>Choose</button></Hydrate>
}
`;
		for (const params of ['{ value = useRef(null) }', 'value = new Map()']) {
			expect(() =>
				compiler().transform(source(params), FILE, { environment: 'client' }),
			).toThrowError(expect.objectContaining({ code: 'OCTANE_HYDRATE_INDEPENDENT_OWNER_CAPTURE' }));
		}
		const result = compiler().transform(source("{ value = 'Allowed' }"), FILE, {
			environment: 'client',
		});
		if (!result || !('independentWidgets' in result))
			throw new Error('Missing independent widget metadata');
		expect(result.independentWidgets?.[0]?.captureSchema).toEqual([
			{ name: 'value', type: 'json' },
		]);
	});

	for (const authoring of ['template', 'jsx'] as const) {
		for (const dev of [false, true]) {
			for (const environment of ['client', 'server'] as const) {
				const file = authoring === 'template' ? FILE : FILE.replace('.tsrx', '.tsx');
				const sourceWithCapture = (setup: string, unrelated: string) => `
import { Hydrate, useRef, useState } from 'octane';
import { interaction } from 'octane/hydration';
import { choose } from './actions';
export function App(props) ${authoring === 'template' ? '@{' : '{'}
  ${setup}
  ${authoring === 'template' ? '' : 'return'} <Hydrate independent when={interaction()}>
    <button onClick={() => choose(value)}>Choose</button>
  </Hydrate>${authoring === 'template' ? '' : ';'}
}
function Unrelated() { ${unrelated} return null; }
`;
				it.each([
					'let owner; owner = useRef(null); const value = owner;',
					'let owner; owner = useState(0); const value = { owner };',
					'let owner; [owner] = useState(0); const value = owner;',
					"let owner = 'Allowed'; owner = props.parentValue; const value = { owner };",
					"let owner = 'Allowed'; if (props.enabled) owner = props.parentValue; const value = owner;",
					"let owner = 'Allowed'; (() => { owner = props.parentValue; })(); const value = owner;",
					"let owner = 'Allowed'; function change() { owner = props.parentValue; } const value = { owner };",
					'let owner = 0; owner++; const alias = owner; const value = { alias };',
				])(
					`rejects captures through an assigned intermediate binding: %s (${authoring}, dev=${dev}, ${environment})`,
					(setup) => {
						expect(() =>
							createOctaneCompiler({ root: ROOT, hmr: false, dev }).transform(
								sourceWithCapture(setup, "const owner = 'Unrelated';"),
								file,
								{ environment },
							),
						).toThrowError(
							expect.objectContaining({ code: 'OCTANE_HYDRATE_INDEPENDENT_OWNER_CAPTURE' }),
						);
					},
				);

				it(`accepts immutable aliases despite intermediate-name writes in other scopes (${authoring}, dev=${dev}, ${environment})`, () => {
					for (const setup of [
						"const owner = 'Allowed'; const value = owner;",
						"let owner = 'Allowed'; const value = { owner };",
						"const owner = { label: 'Allowed' }; const value = { owner };",
						"const value = { owner: 'Allowed' }; let owner; owner = useRef(null);",
						"const owner = 'Allowed'; { let owner; owner = useRef(null); } const value = { owner };",
						"const owner = 'Allowed'; const change = (owner) => { owner = useRef(null); }; const value = owner;",
						"const owner = 'Allowed'; try {} catch (owner) { owner = props.parentValue; } const value = owner;",
					]) {
						const result = createOctaneCompiler({ root: ROOT, hmr: false, dev }).transform(
							sourceWithCapture(setup, 'let owner; owner = useRef(null);'),
							file,
							{ environment },
						);
						if (!result || !('independentWidgets' in result))
							throw new Error('Missing independent widget metadata');
						expect(result.independentWidgets).toEqual([
							expect.objectContaining({ captureSchema: [{ name: 'value', type: 'json' }] }),
						]);
					}
				});

				it(`checks assignments outside each sibling widget separately (${authoring}, dev=${dev}, ${environment})`, () => {
					const source = `import { Hydrate } from 'octane';
import { interaction } from 'octane/hydration';
import { choose } from './actions';
export function App() ${authoring === 'template' ? '@{' : '{'}
  let owner = 'Allowed';
  const value = owner;
  ${authoring === 'template' ? '' : 'return'} <main>
    <Hydrate independent when={interaction()}><button onClick={() => { owner = 'Changed'; choose(value); }}>Choose</button></Hydrate>
    <Hydrate independent when={interaction()}><button onClick={() => choose(value)}>Sibling</button></Hydrate>
  </main>${authoring === 'template' ? '' : ';'}
}`;
					expect(() =>
						createOctaneCompiler({ root: ROOT, hmr: false, dev }).transform(source, file, {
							environment,
						}),
					).toThrowError(
						expect.objectContaining({
							code: 'OCTANE_HYDRATE_INDEPENDENT_OWNER_CAPTURE',
							message: expect.stringContaining('capture `value`'),
						}),
					);
				});
				it(`accepts serializable captures despite unrelated same-name locals (${authoring}, dev=${dev}, ${environment})`, () => {
					for (const unrelated of ['const value = useRef(null);', 'let value = 0; value++;']) {
						for (const setup of [
							"const value = 'Allowed';",
							"const data = 'Allowed'; const value = { label: data };",
							"const owner = useRef(null); const value = { owner: 'Allowed' };",
							"type Data = { label: string }; const value = { label: 'Allowed' } as Data;",
							"const { value = 'Allowed' } = props;",
							"const [value = { label: 'Allowed' }] = props.list;",
						]) {
							const result = createOctaneCompiler({ root: ROOT, hmr: false, dev }).transform(
								sourceWithCapture(setup, unrelated),
								file,
								{ environment },
							);
							if (!result || !('independentWidgets' in result))
								throw new Error('Missing independent widget metadata');
							expect(result.independentWidgets?.[0]?.captureSchema).toEqual([
								{ name: 'value', type: 'json' },
							]);
						}
					}
				});

				it(`rejects parent-owned captures despite unrelated same-name data (${authoring}, dev=${dev}, ${environment})`, () => {
					for (const setup of [
						'const value = useRef(null);',
						'const owner = useRef(null); const value = owner;',
						'const owner = useRef(null); const value = { owner };',
						'const owner = useRef(null); const value = owner.current;',
						'const value = useRef(null).current;',
						'const [owner] = useState(0); const value = owner;',
						"let value = 'Allowed'; value = 'Changed';",
						// Pattern defaults and declarations are initializers too.
						'const { value = useRef(null) } = props;',
						'const { value = new Map() } = props;',
						'const [value = useState(0)] = props.list;',
						'const owner = useRef(null); const { value = owner } = props;',
						'const { nested: { value = useRef(null) } = {} } = props;',
						'function value() { return 1; }',
						'class value {}',
					]) {
						expect(() =>
							createOctaneCompiler({ root: ROOT, hmr: false, dev }).transform(
								sourceWithCapture(setup, "const value = 'Unrelated';"),
								file,
								{ environment },
							),
						).toThrowError(
							expect.objectContaining({ code: 'OCTANE_HYDRATE_INDEPENDENT_OWNER_CAPTURE' }),
						);
					}
				});
			}
		}
	}
});
