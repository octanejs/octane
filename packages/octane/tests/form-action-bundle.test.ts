// @vitest-environment node

import { resolve } from 'node:path';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { compile } from 'octane/compiler';

const TESTS = import.meta.dirname;
const DOM_GLOBALS = [
	'window',
	'document',
	'navigator',
	'Node',
	'Element',
	'HTMLElement',
	'SVGElement',
	'Text',
	'Comment',
	'DocumentFragment',
	'Event',
	'EventTarget',
	'MutationObserver',
	'HTMLInputElement',
	'HTMLSelectElement',
	'HTMLTextAreaElement',
	'HTMLFormElement',
	'FormData',
	'getComputedStyle',
	'requestAnimationFrame',
	'cancelAnimationFrame',
];

// esbuild's JS API cannot run inside Vitest's jsdom realm, so the production
// bundle executes against an explicitly installed DOM instead.
async function withDom<T>(run: (window: JSDOM['window']) => Promise<T>): Promise<T> {
	const { window } = new JSDOM('<!doctype html><html><body></body></html>', {
		url: 'http://localhost/',
	});
	const previous = new Map<string, PropertyDescriptor | undefined>();
	for (const key of DOM_GLOBALS) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		const value = key === 'window' ? window : (window as any)[key];
		if (value !== undefined)
			Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
	}
	try {
		return await run(window);
	} finally {
		for (const [key, descriptor] of previous) {
			if (descriptor === undefined) delete (globalThis as any)[key];
			else Object.defineProperty(globalThis, key, descriptor);
		}
		window.close();
	}
}

// Bundle a compiled component together with the production runtime, keeping
// declaration names so reachability can be read from the output. The
// compiler-proven void root mirrors the specialized starter entries; the
// generic createRoot output handler retains the descriptor renderer, whose
// spread and host-prop paths own function form actions by design.
async function bundleApp(source: string, extraEntry = '', define: Record<string, string> = {}) {
	const { code } = compile(source, resolve(TESTS, 'form-action-bundle.tsrx'), {
		mode: 'client',
		dev: false,
		hmr: false,
	});
	const result = await build({
		stdin: {
			contents: `${code}\nexport { __createVoidRoot as createRoot } from 'octane/internal/client';\n${extraEntry}`,
			loader: 'js',
			resolveDir: resolve(TESTS, '..'),
			sourcefile: 'form-action-bundle-entry.js',
		},
		bundle: true,
		define: { 'process.env.NODE_ENV': JSON.stringify('production'), ...define },
		format: 'esm',
		logLevel: 'silent',
		minifyWhitespace: true,
		minifySyntax: true,
		platform: 'browser',
		target: 'esnext',
		treeShaking: true,
		write: false,
	});
	return result.outputFiles[0].text;
}

function submit(window: JSDOM['window'], form: HTMLFormElement) {
	const event = new window.Event('submit', { bubbles: true, cancelable: true });
	form.dispatchEvent(event);
	return event.defaultPrevented;
}

async function load(text: string) {
	return (await import(`data:text/javascript;base64,${Buffer.from(text).toString('base64')}`)) as {
		App: any;
		createRoot: typeof import('../src/index.js').createRoot;
		flushSync: typeof import('../src/index.js').flushSync;
	};
}

describe('production form-action reachability', () => {
	it('keeps the submit interception and transition graph out of event-only bundles', async () => {
		const text = await bundleApp(
			`export function App(props: { onClick: () => void }) @{ <button onClick={props.onClick}>go</button> }`,
		);
		expect(text).not.toMatch(/function handleFormSubmit\(/);
		expect(text).not.toMatch(/function runTransition\(/);
		expect(text).not.toMatch(/function (?:maybeEnqueueRestore|maybeFlushDiscrete)\(/);

		await withDom(async (window) => {
			const { App, createRoot } = await load(text);
			let clicks = 0;
			const container = window.document.createElement('div');
			window.document.body.append(container);
			const root = createRoot(container);
			try {
				root.render(App, { onClick: () => clicks++ });
				container.querySelector('button')!.click();
				expect(clicks).toBe(1);
			} finally {
				root.unmount();
			}
		});
	});

	it('can exclude function actions from opaque spreads while preserving native submits', async () => {
		const text = await bundleApp(
			`export function App(props: { fields: Record<string, unknown>; onSubmit: () => void }) @{
				<form {...props.fields} onSubmit={props.onSubmit}><button>go</button></form>
			}`,
			"export { flushSync } from 'octane';",
			{ __OCTANE_FUNCTION_FORM_ACTIONS__: 'false' },
		);
		expect(/function (?:handleFormSubmit|runTransition|beginTransitionSlice)\(/.test(text)).toBe(
			false,
		);

		await withDom(async (window) => {
			const { App, createRoot, flushSync } = await load(text);
			const container = window.document.createElement('div');
			window.document.body.append(container);
			const errors: unknown[] = [];
			const root = createRoot(container, { onUncaughtError: (error) => errors.push(error) });
			let submits = 0;
			const render = (action: unknown) =>
				flushSync(() => root.render(App, { fields: { action }, onSubmit: () => submits++ }));
			try {
				render('/post');
				const form = container.querySelector('form')!;
				expect(form.getAttribute('action')).toBe('/post');
				expect(submit(window, form)).toBe(false);
				expect(submits).toBe(1);
				render(null);
				expect(form.hasAttribute('action')).toBe(false);
				render(() => {});
				expect(errors.map(String)).toEqual([expect.stringContaining('#376')]);
			} finally {
				root.unmount();
			}
		});
	});

	it('retains submit interception for authored function form actions', async () => {
		const text = await bundleApp(
			`export function App(props: { action: (data: FormData) => void }) @{ <form action={props.action}><button>go</button></form> }`,
		);
		expect(text).toMatch(/function handleFormSubmit\(/);

		await withDom(async (window) => {
			const { App, createRoot } = await load(text);
			const calls: boolean[] = [];
			const container = window.document.createElement('div');
			window.document.body.append(container);
			const root = createRoot(container);
			try {
				root.render(App, {
					action: (data: FormData) => calls.push(data instanceof window.FormData),
				});
				const event = new window.Event('submit', { bubbles: true, cancelable: true });
				container.querySelector('form')!.dispatchEvent(event);
				expect(event.defaultPrevented).toBe(true);
				expect(calls).toEqual([true]);
			} finally {
				root.unmount();
			}
		});
	});

	it('keeps submit interception out when every action is a primitive by syntax', async () => {
		const text = await bundleApp(
			`export function App(props: { eager: boolean }) @{
				<form action={props.eager ? '/eager' : '/'}>
					<button formAction={props.eager ? 'javascript:save()' : null}>go</button>
				</form>
			}`,
			"export { flushSync } from 'octane';",
		);
		expect(text).not.toMatch(/function handleFormSubmit\(/);
		expect(text).not.toMatch(/function runTransition\(/);

		await withDom(async (window) => {
			const { App, createRoot, flushSync } = await load(text);
			const container = window.document.createElement('div');
			window.document.body.append(container);
			const root = createRoot(container);
			try {
				root.render(App, { eager: false });
				const form = container.querySelector('form')!;
				const button = form.querySelector('button')!;
				expect(form.getAttribute('action')).toBe('/');
				expect(button.hasAttribute('formaction')).toBe(false);
				flushSync(() => root.render(App, { eager: true }));
				expect(form.getAttribute('action')).toBe('/eager');
				expect(button.getAttribute('formaction')).toMatch(/^javascript:throw /);
				expect(submit(window, form)).toBe(false);
				flushSync(() => root.render(App, { eager: false }));
				expect(form.getAttribute('action')).toBe('/');
				expect(button.hasAttribute('formaction')).toBe(false);
			} finally {
				root.unmount();
			}
		});
	});

	// A type assertion is the author's claim, not a proof: the value still decides.
	it('retains submit interception for an action only asserted to be a string', async () => {
		const text = await bundleApp(
			`export function App(props: { action: unknown }) @{ <form action={props.action as string}><button>go</button></form> }`,
		);
		expect(text).toMatch(/function handleFormSubmit\(/);

		await withDom(async (window) => {
			const { App, createRoot } = await load(text);
			const calls: number[] = [];
			const container = window.document.createElement('div');
			window.document.body.append(container);
			const root = createRoot(container);
			try {
				root.render(App, { action: () => calls.push(1) });
				const form = container.querySelector('form')!;
				expect(submit(window, form)).toBe(true);
				expect(calls).toEqual([1]);
				expect(form.hasAttribute('action')).toBe(false);
			} finally {
				root.unmount();
			}
		});
	});
});

describe('production controlled-event reachability', () => {
	it('restores an input first controlled by a native listener after capture stops bubbling', async () => {
		const text = await bundleApp(
			`import { createElement } from 'octane';
			export function App(props: { attributes: Record<string, unknown>; onCapture: (event: Event) => void; onInput: () => void }) @{
				const input = createElement('input', { ...props.attributes, onInputCapture: props.onCapture, onInput: props.onInput });
				<div>{input}</div>
			}`,
			"export { flushSync } from 'octane';",
		);
		expect(text).toMatch(/function maybeEnqueueRestore\(/);

		await withDom(async (window) => {
			const { App, createRoot, flushSync } = await load(text);
			const container = window.document.createElement('div');
			window.document.body.append(container);
			const root = createRoot(container);
			const calls: string[] = [];
			const handlers = {
				onCapture: (event: Event) => calls.push((event.target as HTMLInputElement).value),
				onInput: () => calls.push('bubble'),
			};
			try {
				flushSync(() => root.render(App, { attributes: {}, ...handlers }));
				const input = container.querySelector('input')!;
				input.addEventListener('input', (event: Event) => {
					flushSync(() => root.render(App, { attributes: { value: 'kept' }, ...handlers }));
					input.value = 'uncommitted';
					event.stopPropagation();
				});
				input.value = 'edit';
				input.dispatchEvent(new window.Event('input', { bubbles: true }));
				expect(container.querySelector('input')).toBe(input);
				expect(calls).toEqual(['edit']);
				expect(input.value).toBe('uncommitted');
				await Promise.resolve();
				expect(input.value).toBe('kept');
			} finally {
				root.unmount();
			}
		});
	});

	it('restores nested edits across roots and remains active after another root unmounts', async () => {
		const text = await bundleApp(
			`export function App(props: { value: string; onInput: () => void }) @{
				<input value={props.value} onInput={props.onInput} />
			}`,
		);
		expect(text).toMatch(/function maybeEnqueueRestore\(/);

		await withDom(async (window) => {
			const { App, createRoot } = await load(text);
			const firstContainer = window.document.createElement('div');
			const secondContainer = window.document.createElement('div');
			window.document.body.append(firstContainer, secondContainer);
			const first = createRoot(firstContainer);
			const second = createRoot(secondContainer);
			let replacement: ReturnType<typeof createRoot> | undefined;
			const calls: string[] = [];
			try {
				second.render(App, { value: 'second', onInput: () => calls.push('second') });
				const secondInput = secondContainer.querySelector('input')!;
				first.render(App, {
					value: 'first',
					onInput: () => {
						calls.push('first');
						secondInput.value = 'nested';
						secondInput.dispatchEvent(new window.Event('input', { bubbles: true }));
						calls.push(secondInput.value);
					},
				});
				const firstInput = firstContainer.querySelector('input')!;
				firstInput.value = 'outer';
				firstInput.dispatchEvent(new window.Event('input', { bubbles: true }));
				expect(calls).toEqual(['first', 'second', 'nested']);
				expect(firstInput.value).toBe('first');
				expect(secondInput.value).toBe('second');

				first.unmount();
				secondInput.value = 'later';
				secondInput.dispatchEvent(new window.Event('input', { bubbles: true }));
				expect(secondInput.value).toBe('second');
				expect(calls).toEqual(['first', 'second', 'nested', 'second']);

				replacement = createRoot(firstContainer);
				replacement.render(App, { value: 'replacement', onInput: () => calls.push('replacement') });
				const replacementInput = firstContainer.querySelector('input')!;
				replacementInput.value = 'new edit';
				replacementInput.dispatchEvent(new window.Event('input', { bubbles: true }));
				expect(replacementInput.value).toBe('replacement');
				expect(calls).toEqual(['first', 'second', 'nested', 'second', 'replacement']);
			} finally {
				first.unmount();
				second.unmount();
				replacement?.unmount();
			}
		});
	});
});

// The generic child renderer (any renderable hole) renders host and Fragment
// descriptors. Only an element factory that can carry a function form action or
// a Fragment ref installs those paths: compiled JSX whose props name them or
// spread, and the public createElement/cloneElement factories.
const FRAGMENT_INSTANCE = /\bFragmentInstance\s*=\s*class\b|\bclass FragmentInstance\b/;

describe('production descriptor capability reachability', () => {
	it('keeps form actions and Fragment refs out of a renderable hole whose descriptors cannot carry them', async () => {
		const text = await bundleApp(
			`export function App(props: { label: unknown }) @{
				const item = <li class="item">{'x'}</li>;
				<ul>{props.label}{item}</ul>
			}`,
		);
		expect(text).toMatch(/function childSlot\(/);
		expect(text).not.toMatch(/function handleFormSubmit\(/);
		expect(text).not.toMatch(/function runTransition\(/);
		expect(text).not.toMatch(FRAGMENT_INSTANCE);

		await withDom(async (window) => {
			const { App, createRoot } = await load(text);
			const container = window.document.createElement('div');
			window.document.body.append(container);
			const root = createRoot(container);
			try {
				root.render(App, { label: 'text' });
				expect(container.textContent).toBe('textx');
				expect(container.querySelector('li.item')?.textContent).toBe('x');
			} finally {
				root.unmount();
			}
		});
	});

	it('installs submit interception for a function action on a value-position descriptor', async () => {
		const text = await bundleApp(
			`export function App(props: { action: (data: FormData) => void }) @{
				const form = <form action={props.action}><button>go</button></form>;
				<div>{form}</div>
			}`,
		);
		expect(text).toMatch(/function handleFormSubmit\(/);
		expect(text).not.toMatch(FRAGMENT_INSTANCE);

		await withDom(async (window) => {
			const { App, createRoot } = await load(text);
			const calls: boolean[] = [];
			const container = window.document.createElement('div');
			window.document.body.append(container);
			const root = createRoot(container);
			try {
				root.render(App, {
					action: (data: FormData) => calls.push(data instanceof window.FormData),
				});
				expect(submit(window, container.querySelector('form')!)).toBe(true);
				expect(calls).toEqual([true]);
			} finally {
				root.unmount();
			}
		});
	});

	it('installs submit interception for a spread on a value-position descriptor', async () => {
		const text = await bundleApp(
			`export function App(props: { formProps: Record<string, unknown> }) @{
				const form = <form {...props.formProps}><button>go</button></form>;
				<div>{form}</div>
			}`,
		);
		expect(text).toMatch(/function handleFormSubmit\(/);

		await withDom(async (window) => {
			const { App, createRoot } = await load(text);
			const calls: number[] = [];
			const container = window.document.createElement('div');
			window.document.body.append(container);
			const root = createRoot(container);
			try {
				root.render(App, { formProps: { action: () => calls.push(1) } });
				expect(submit(window, container.querySelector('form')!)).toBe(true);
				expect(calls).toEqual([1]);
			} finally {
				root.unmount();
			}
		});
	});

	it('installs every descriptor capability through the public createElement', async () => {
		const text = await bundleApp(
			`import { createElement, Fragment } from 'octane';
			export function App(props: { action: () => void; fragmentRef: { current: unknown } }) @{
				const form = createElement('form', { action: props.action }, createElement('button', null, 'go'));
				const group = createElement(Fragment, { ref: props.fragmentRef }, createElement('span', null, 'a'));
				<div>{form}{group}</div>
			}`,
			"export { flushSync } from 'octane';",
		);
		expect(text).toMatch(/function handleFormSubmit\(/);
		expect(text).toMatch(FRAGMENT_INSTANCE);

		await withDom(async (window) => {
			const { App, createRoot, flushSync } = await load(text);
			const calls: number[] = [];
			const fragmentRef = { current: null as any };
			const container = window.document.createElement('div');
			window.document.body.append(container);
			const root = createRoot(container);
			try {
				flushSync(() => root.render(App, { action: () => calls.push(1), fragmentRef }));
				expect(submit(window, container.querySelector('form')!)).toBe(true);
				expect(calls).toEqual([1]);
				expect(typeof fragmentRef.current?.getClientRects).toBe('function');
			} finally {
				root.unmount();
			}
		});
	});

	it('installs Fragment refs for a ref on a value-position Fragment descriptor', async () => {
		const text = await bundleApp(
			`import { Fragment } from 'octane';
			export function App(props: { fragmentRef: { current: unknown } }) @{
				const group = <Fragment ref={props.fragmentRef}><span>{'a'}</span></Fragment>;
				<div>{group}</div>
			}`,
			"export { flushSync } from 'octane';",
		);
		expect(text).toMatch(FRAGMENT_INSTANCE);
		expect(text).not.toMatch(/function handleFormSubmit\(/);

		await withDom(async (window) => {
			const { App, createRoot, flushSync } = await load(text);
			const fragmentRef = { current: null as any };
			const container = window.document.createElement('div');
			window.document.body.append(container);
			const root = createRoot(container);
			try {
				flushSync(() => root.render(App, { fragmentRef }));
				expect(container.querySelector('div > span')?.textContent).toBe('a');
				expect(typeof fragmentRef.current?.getClientRects).toBe('function');
			} finally {
				root.unmount();
			}
		});
	});

	it('keeps the capabilities out when spread props reach a module component', async () => {
		const text = await bundleApp(
			`function Label(props: { text: string; title?: string }) @{
				<span title={props.title}>{props.text}</span>
			}
			export function App(props: { rest: { text: string; title?: string } }) @{
				const label = <Label {...props.rest} />;
				<div>{label}</div>
			}`,
		);
		expect(text).toMatch(/function childSlot\(/);
		expect(text).not.toMatch(/function handleFormSubmit\(/);
		expect(text).not.toMatch(FRAGMENT_INSTANCE);

		await withDom(async (window) => {
			const { App, createRoot } = await load(text);
			const container = window.document.createElement('div');
			window.document.body.append(container);
			const root = createRoot(container);
			try {
				root.render(App, { rest: { text: 'hi', title: 't' } });
				expect(container.querySelector('span[title="t"]')?.textContent).toBe('hi');
			} finally {
				root.unmount();
			}
		});
	});

	it('installs submit interception when a parameter shadows a module component name', async () => {
		const text = await bundleApp(
			`function Form(props: { children?: unknown }) @{
				<section>{props.children}</section>
			}
			export function App({ Form, action }: { Form: any; action: () => void }) @{
				const form = <Form action={action}><button>go</button></Form>;
				<div>{form}</div>
			}`,
		);
		expect(text).toMatch(/function handleFormSubmit\(/);

		await withDom(async (window) => {
			const { App, createRoot } = await load(text);
			const calls: number[] = [];
			const container = window.document.createElement('div');
			window.document.body.append(container);
			const root = createRoot(container);
			try {
				root.render(App, { Form: 'form', action: () => calls.push(1) });
				expect(submit(window, container.querySelector('form')!)).toBe(true);
				expect(calls).toEqual([1]);
			} finally {
				root.unmount();
			}
		});
	});

	it('installs submit interception when a parameter shadows the Fragment import', async () => {
		const text = await bundleApp(
			`import { Fragment } from 'octane';
			export function Group(props: { children?: unknown }) @{
				const group = <Fragment>{props.children}</Fragment>;
				<div>{group}</div>
			}
			export function App({ Fragment, action }: { Fragment: any; action: () => void }) @{
				const form = <Fragment action={action}><button>go</button></Fragment>;
				<div>{form}</div>
			}`,
		);
		expect(text).toMatch(/function handleFormSubmit\(/);

		await withDom(async (window) => {
			const { App, createRoot } = await load(text);
			const calls: number[] = [];
			const container = window.document.createElement('div');
			window.document.body.append(container);
			const root = createRoot(container);
			try {
				root.render(App, { Fragment: 'form', action: () => calls.push(1) });
				expect(submit(window, container.querySelector('form')!)).toBe(true);
				expect(calls).toEqual([1]);
			} finally {
				root.unmount();
			}
		});
	});
});
