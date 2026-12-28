import { afterEach, describe, expect, it } from 'vitest';
import { parseModule } from '@tsrx/core';
import { compile } from 'octane/compiler';
import { renderToString } from 'octane/server';
import * as Signals from 'octane/signals';
import { loadCompiledFixtureSource } from '../_server-fixture.js';
import { initializeHydrationEventCapture } from '../../src/hydration/event-capture.js';
import { registerSignalOwnerDocument } from '../../src/signals/early-values.js';

const SOURCE = `
import { signal$ } from 'octane/signals';
const draft$ = signal$('hello');
const enabled$ = signal$(true);
export function App() @{
	<>
		<input value={draft$} />
		<input type="checkbox" checked={enabled$} />
		<p title={draft$} aria-hidden={enabled$} style={{ color: draft$, opacity: enabled$ }}>
			{draft$}
		</p>
	</>
}
`;

// Server markup quotes the site; a client template needs no quotes around it.
function controlSites(code: string) {
	return [...code.matchAll(/data-octane-input=(?:\\?"(i:[^"\\]+)\\?"|(i:[^\s"\\>]+))/g)].map(
		(match) => match[1] ?? match[2],
	);
}

function callArguments(code: string, callee?: string) {
	const argumentsList: any[][] = [];
	const visit = (node: any) => {
		if (node === null || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child);
			return;
		}
		if (
			node.type === 'CallExpression' &&
			(callee === undefined || (node.callee.type === 'Identifier' && node.callee.name === callee))
		)
			argumentsList.push(node.arguments);
		for (const [key, value] of Object.entries(node)) {
			if (key !== 'metadata' && key !== 'loc' && key !== 'parent') visit(value);
		}
	};
	visit(parseModule(code, 'compiled.js'));
	return argumentsList;
}

describe('direct signal bindings', () => {
	it('preserves distinct child identities for an explicitly routed runtime', () => {
		const route = { module: 'custom-child-runtime', imported: new Set(['bindSignalChild']) };
		const options = { dev: false, hmr: false, __runtimeImportRoutes: [route] };
		const { code } = compile(
			`import 'octane/signals';
export function App(props) @{ <main>{props.first}<i />{props.second}</main> }`,
			'/src/routed-child-identities.tsrx',
			options,
		);
		const aliases = parseModule(code, 'routed-child-identities.js').body.flatMap((statement) =>
			statement.type === 'ImportDeclaration' && statement.source.value === route.module
				? statement.specifiers
						.filter(
							(specifier) =>
								specifier.type === 'ImportSpecifier' &&
								specifier.imported.type === 'Identifier' &&
								specifier.imported.name === 'bindSignalChild',
						)
						.map((specifier) => specifier.local.name)
				: [],
		);
		expect(aliases).toHaveLength(1);
		const sites = callArguments(code, aliases[0]).map((args) => args[5]?.value);
		expect(sites.every((site) => typeof site === 'string' && site.length > 0)).toBe(true);
		expect(new Set(sites).size).toBe(2);
	});

	it.each([
		['textarea alias', '<textarea value={props.read(handle)} />', 'draft$', 'edited'],
		['textarea spread', '<textarea {...{ value: props.read(handle) }} />', 'draft$', 'edited'],
		[
			'textarea final alias',
			'<textarea {...{ value: "old" }} value={props.read(handle)} />',
			'draft$',
			'edited',
		],
		[
			'select alias',
			'<select value={props.read(choice$)}><option value="a">A</option><option value="b">B</option></select>',
			'choice$',
			'b',
		],
		[
			'select spread',
			'<select {...{ value: props.read(choice$) }}><option value="a">A</option><option value="b">B</option></select>',
			'choice$',
			'b',
		],
		['input alias', '<input value={props.read(handle)} />', 'draft$', 'edited'],
		[
			'checkbox alias',
			'<input type="checkbox" checked={props.read(enabled$)} />',
			'enabled$',
			true,
		],
		[
			'checkbox spread',
			'<input type="checkbox" {...{ checked: props.read(enabled$) }} />',
			'enabled$',
			true,
		],
		[
			'textarea scalar winner',
			'<textarea value={props.read(handle)} {...{ value: "last" }} />',
			null,
			'last',
		],
		[
			'textarea duplicate scalar winner',
			'<textarea value={props.read(handle)} value="last" />',
			null,
			'last',
		],
		[
			'select scalar winner',
			'<select value={props.read(choice$)} {...{ value: "b" }}><option value="a">A</option><option value="b">B</option></select>',
			null,
			'b',
		],
		[
			'checkbox scalar winner',
			'<input type="checkbox" checked={props.read(enabled$)} {...{ checked: true }} />',
			null,
			true,
		],
	] as const)(
		'hands compiled %s metadata to the first browser signal read',
		(name, markup, binding, edit) => {
			const source = `import { signal$ } from 'octane/signals';
export const draft$ = signal$('server');
export const choice$ = signal$('a');
export const enabled$ = signal$(false);
export function App(props) @{ const handle = draft$; ${markup} }`;
			for (const dev of [false, true]) {
				const id = `/src/control-${name}-${dev}.tsrx`;
				const options = {
					id,
					compileOptions: { dev },
					runtimeModules: { 'octane/signals': Signals },
				};
				const server = loadCompiledFixtureSource(source, { ...options, mode: 'server' });
				let reads = 0;
				const { html } = renderToString(server.App, {
					read: (value: unknown) => {
						reads++;
						return value;
					},
				});
				expect(reads).toBe(1);
				const container = document.createElement('div');
				container.innerHTML = html;
				document.body.appendChild(container);
				try {
					const control = container.querySelector('input,textarea,select') as HTMLInputElement;
					const encoded = control.getAttribute('data-octane-signal-control');
					if (binding === null) {
						expect(encoded).toBeNull();
						expect(typeof edit === 'boolean' ? control.checked : control.value).toBe(edit);
						continue;
					}
					expect(encoded).not.toBeNull();
					const [, scopeKey, entries] = JSON.parse(encoded!);
					expect(entries).toHaveLength(1);
					expect(entries[0][2]).toBe(typeof edit === 'boolean' ? 'checked' : 'value');
					const documentOwner = Object.freeze({ scopeKey });
					const owner = { scopeKey, documentOwner, instanceOwner: {}, instanceKey: 'root' };
					registerSignalOwnerDocument(owner, document);
					initializeHydrationEventCapture(document);
					if (typeof edit === 'boolean') control.checked = edit;
					else control.value = edit as string;
					control.dispatchEvent(new Event('input', { bubbles: true }));
					if (control.tagName === 'SELECT')
						control.dispatchEvent(new Event('change', { bubbles: true }));
					// The client declaration is evaluated only after the native edit. Its
					// first read must adopt that edit through the SSR-emitted identity.
					const client = loadCompiledFixtureSource(source, { ...options, mode: 'client' });
					expect(Signals.runWithSignalOwner(owner, () => client[binding as string].get())).toBe(
						edit,
					);
				} finally {
					container.remove();
				}
			}
		},
	);

	it('serializes direct signal values in text, attributes, styles and controls', () => {
		const { App } = loadCompiledFixtureSource(SOURCE, {
			id: '/src/signal-bindings.tsrx',
			mode: 'server',
			runtimeModules: { 'octane/signals': Signals },
		});
		const { html } = renderToString(App, {});
		expect(html).toContain('value="hello"');
		expect(html).toContain('checked');
		expect(html).toContain('title="hello"');
		expect(html).toContain('aria-hidden="true"');
		expect(html).toContain('color:hello');
		const fragment = document.createElement('template');
		fragment.innerHTML = html;
		expect(fragment.content.querySelector('p')?.textContent).toBe('hello');
	});

	it('emits the same stable writable-control sites on client and server', () => {
		const client = compile(SOURCE, '/src/signal-bindings.tsrx', { hmr: false }).code;
		const server = compile(SOURCE, '/src/signal-bindings.tsrx', {
			mode: 'server',
			hmr: false,
		}).code;
		expect(controlSites(client)).toEqual(controlSites(server));
		expect(new Set(controlSites(client)).size).toBe(2);
		expect(server).toContain('ssrSignalControlValue');
		expect(server).toContain('ssrSignalControlAttrs');
		expect(server).toContain('enableServerSignalBindings(1)');
		for (const strong of [false, true]) {
			for (const dev of [false, true]) {
				for (const content of [
					'@if (props.show) { <><input name="fileAttachments" type="hidden" value={props.value$}/></> }',
					'@for (const item of props.items; key item.id) { <input value={item.value$}/> }',
					'@switch (props.choice) { @case "one": { <input value={props.value$}/> } @default: { <input value={props.other$}/> } }',
				]) {
					const source = `import 'octane/signals'; export function Example(props) @{ <form>${content}</form> }`;
					const client = compile(source, '/src/nested-signal-controls.tsrx', {
						strong,
						dev,
						hmr: false,
					}).code;
					const server = compile(source, '/src/nested-signal-controls.tsrx', {
						strong,
						dev,
						hmr: false,
						mode: 'server',
					}).code;
					expect(controlSites(client).sort()).toEqual(controlSites(server).sort());
					expect(new Set(controlSites(client)).size).toBe(controlSites(client).length);
				}
			}
		}
	});

	it('treats explicit get reads as one-way scalar bindings', () => {
		const { code } = compile(
			`import { signal$ } from 'octane/signals';
const draft$ = signal$('hello');
export function App() @{ <input value={draft$.get()} /> }`,
			'/src/signal-get.tsrx',
			{ hmr: false },
		);
		expect(code).not.toContain('bindSignalValue');
		expect(code).not.toContain('data-octane-input');
		expect(code).toContain('setValue');
	});

	it('keeps prop-passed capabilities available without eager signal activation', () => {
		const { code } = compile(
			`import 'octane/signals';
			export function Field(props) @{
				const label = props.label;
				<label title={label}>{label as string}</label>
			}`,
			'/src/signal-prop.tsrx',
			{ hmr: false },
		);
		expect(code).toContain('bindSignalAttribute');
		expect(code).toContain('bindSignalText');
		expect(code).not.toContain('enableSignalBindings(1)');
	});

	it('compiles opaque holes in signal-free modules with plain writers', () => {
		const source = `export function Field(props) @{
			const label = props.label;
			<label title={label} class={props.tone}>
				{label as string}
				<input value={props.draft} />
				<input {...props.control} />
				<div {...props.host} />
				<textarea>{props.note as string}</textarea>
			</label>
		}`;
		for (const dev of [false, true]) {
			const client = compile(source, '/src/plain-holes.tsrx', { dev, hmr: false }).code;
			expect(client).not.toMatch(/bindSignal|enableSignalBindings|data-octane-input/);
			const server = compile(source, '/src/plain-holes.tsrx', {
				dev,
				hmr: false,
				mode: 'server',
			}).code;
			expect(server).not.toMatch(/ssrSignal|enableServerSignalBindings|data-octane-input/);
		}
		// A type-only signals import, or the compiler option, admits opaque handles.
		const typed = compile(
			`import type { SignalHandle } from 'octane/signals';\n${source}`,
			'/src/typed-holes.tsrx',
			{ hmr: false },
		).code;
		expect(typed).toContain('bindSignalText');
		expect(typed).toContain('bindSignalAttribute');
		const opaque = compile(source, '/src/plain-holes.tsrx', {
			hmr: false,
			opaqueSignalHandles: true,
		}).code;
		expect(opaque).toContain('bindSignalText');
		expect(opaque).toContain('bindSignalAttribute');
		expect(
			compile(source, '/src/plain-holes.tsrx', {
				hmr: false,
				mode: 'server',
				opaqueSignalHandles: true,
			}).code,
		).toContain('ssrSignalValue');
		// `$`-named handle syntax still binds without the import, on both sides,
		// including inside object, conditional, logical, and comma spreads.
		const suffixed = `export function Field(props) @{
			<label title={props.label$}>
				{(props.fallback ?? props.count$) as string}
				<input {...{ value: props.draft$ }} />
				<div {...(props.alt ?? props.host$)} />
				<span {...(0, { title: props.label$ })} />
			</label>
		}`;
		const client = compile(suffixed, '/src/suffixed-holes.tsrx', { hmr: false }).code;
		expect(client).toContain('bindSignalAttribute');
		expect(client).toContain('bindSignalText');
		expect(client).toContain('bindCompiledSignalHostPropSources');
		expect(client).toContain('data-octane-input');
		// Any type-only wrapper around nested `$` syntax keeps the binding.
		for (const wrapped of ['satisfies string', 'as string']) {
			const code = compile(
				`export function Field(props) @{ <b title={(props.fallback ?? props.title$) ${wrapped}}>{'x'}</b> }`,
				'/src/wrapped-holes.tsrx',
				{ hmr: false },
			).code;
			expect(code, wrapped).toContain('bindSignalAttribute');
		}
		const server = compile(suffixed, '/src/suffixed-holes.tsrx', {
			hmr: false,
			mode: 'server',
		}).code;
		expect(server).toContain('ssrSignalValue');
		expect(server).toContain('data-octane-input');
	});

	it('keeps Strong render calculations in signal-free modules on plain writers', () => {
		// Strong caches each calculation in a compiler-named local. None of those
		// names may read as `$` handle syntax.
		const source = `"use strong";
		function format(value) {
			return value.toFixed(1);
		}
		export function Range(props) @{
			<p title={format(props.low) + ' to ' + format(props.high)}>
				<span>{format(props.low) as string}</span>
				<span>{format(props.high) as string}</span>
			</p>
		}`;
		const client = compile(source, '/src/strong-calculations.tsrx', {
			dev: false,
			hmr: false,
		}).code;
		expect(client).not.toMatch(/bindSignal|enableSignalBindings/);
	});

	it('passes each prop-driven attribute binding its statically selected writer', () => {
		const source = `import 'octane/signals';
		export function Link(props) @{
			<a title={props.label} href={props.href} data-id={props.id} aria-label={props.label} hidden={props.hidden}>{'x'}</a>
		}`;
		const prod = compile(source, '/src/signal-writer.tsrx', { dev: false, hmr: false }).code;
		expect(prod).toMatch(/'title',[^)]*_\$setPlainAttribute\)/);
		expect(prod).toMatch(/'href',[^)]*_\$setURLAttribute\)/);
		expect(prod).toMatch(/'data-id',[^)]*_\$setStringData\)/);
		expect(prod).toMatch(/'aria-label',[^)]*_\$setAriaAttribute\)/);
		expect(prod).toMatch(/'hidden',[^)]*_\$setBooleanAttribute\)/);
		// Production never reaches the generic writer for a statically admitted name.
		expect(prod).not.toContain('_$setAttribute');
		const dev = compile(source, '/src/signal-writer.tsrx', { dev: true, hmr: false }).code;
		expect(dev).toMatch(/'title',[^)]*_\$setAttribute\)/);
	});

	it('keeps SVG boolean attributes on the writer that stringifies booleans', () => {
		const source = `import 'octane/signals';
		export function Icon(props) @{ <svg focusable={props.focusable} /> }`;
		const prod = compile(source, '/src/signal-svg.tsrx', { dev: false, hmr: false }).code;
		expect(prod).toMatch(/'focusable',[^)]*_\$setAttribute\)/);
	});

	it('routes a non-suffixed writable alias through runtime capability validation', () => {
		const { code } = compile(
			`import { signal$ } from 'octane/signals';
			const draft$ = signal$('hello');
			export function Field() @{
				const handle = draft$;
				<textarea value={handle} />
			}`,
			'/src/signal-alias.tsrx',
			{ hmr: false },
		);
		expect(code).toContain('bindSignalValue');
		expect(code).toContain('data-octane-input');
	});

	it('emits stable structural component invocation sites in client and server output', () => {
		const source = `function Child() @{ <span /> }
		export function App() @{ <main><Child /><Child /></main> }`;
		const client = compile(source, '/src/component-sites.tsrx', { hmr: false }).code;
		const server = compile(source, '/src/component-sites.tsrx', {
			mode: 'server',
			hmr: false,
		}).code;
		const sites = (code: string) =>
			callArguments(code).flatMap((args) =>
				args.flatMap((argument) =>
					argument.type === 'Literal' && /^c:/.test(argument.value) ? [argument.value] : [],
				),
			);
		expect(new Set(sites(client)).size).toBe(2);
		expect(sites(client)).toEqual(sites(server));
	});

	it('routes spreads and mixed style sources through the capability-aware host collector', () => {
		const source = `export function Field(props) @{
		<>
			<input {...props.control} />
			<div {...props.host} />
			<section style={{ ...props.style, left: props.left$, opacity: props.opacity }} />
		</>
	}`;
		const client = compile(source, '/src/signal-spread.tsrx', {
			hmr: false,
			opaqueSignalHandles: true,
		}).code;
		const server = compile(source, '/src/signal-spread.tsrx', {
			mode: 'server',
			hmr: false,
			opaqueSignalHandles: true,
		}).code;
		expect(client).toContain('bindCompiledSignalHostPropSources');
		expect(callArguments(client, '_$enableOrderedInputSources')).toHaveLength(1);
		expect(client).toContain('snapshotSpread');
		expect(client).toContain('data-octane-input');
		expect(server).toContain('ssrSnapshotSpread');
		expect(server).toContain('ssrSignalControlAttrs');
		expect(
			callArguments(server).some(
				(args) =>
					args[0]?.type === 'MemberExpression' &&
					args[0].object?.name === 'props' &&
					args[0].property?.name === 'control' &&
					args[1]?.type === 'Literal' &&
					/^b:/.test(args[1].value),
			),
		).toBe(true);
		expect(server).toContain('enableServerSignalBindings(1, true)');
	});

	it('keeps signal-free server modules on the cold path', () => {
		const server = compile(`export function App() @{ <p>plain</p> }`, '/src/plain.tsrx', {
			mode: 'server',
			hmr: false,
		}).code;
		expect(server).not.toContain('enableServerSignalBindings');
		const scalar = `export function App(props) @{ <p>{props.label as string}</p> }`;
		expect(compile(scalar, '/src/potential-signal.tsrx', { mode: 'server' }).code).not.toContain(
			'enableServerSignalBindings',
		);
		const native = compile(`import 'octane/signals';\n${scalar}`, '/src/native-signal.tsrx', {
			mode: 'server',
		}).code;
		expect(native).toContain('enableServerSignalBindings(1)');
		expect(native).not.toContain('enableServerSignalBindings(1, true)');
	});

	it('keeps the adopted parser tree immutable', () => {
		process.env.OCTANE_COMPILE_FROZEN_AST = '1';
		expect(() => compile(SOURCE, '/src/signal-frozen.tsrx', { hmr: false })).not.toThrow();
	});

	afterEach(() => {
		delete process.env.OCTANE_COMPILE_FROZEN_AST;
	});
});
