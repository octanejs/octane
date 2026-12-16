import { loadCompiledFixtureSource } from './_server-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { compile } from 'octane/compiler';
import * as ServerRT from 'octane/server';
import { mount, act, type MountResult } from './_helpers';
import { createElement, hydrateRoot, flushSync, type ComponentBody } from '../src/index.js';
import {
	App,
	EscapedGuardedMemoApp,
	GuardedAliasedMemoApp,
	GuardedExportedMemoApp,
	GuardedMemoApp,
	GuardedOwnerMemoApp,
	Mixed,
	MixedFragment,
	MixedInline,
	MixedList,
	MixedTransitionApp,
	NestedMixed,
	NestedMixedInline,
	NestedOutputless,
	Outputless,
	OutputlessTerminal,
	OptionalTransition,
	ReturnedContent,
	ReturnedOutputWithSibling,
	UndefinedBranch,
	type OptionalReturnProps,
	GuardedInlineChild,
	SetupTemplateCalls,
	ValueReturnInlineChild,
} from './_fixtures/non-jsx-return.tsrx';
import {
	OptionalTransition as TSXOptionalTransition,
	ReturnGuard,
	UndefinedBranch as TSXUndefinedBranch,
} from './_fixtures/jsx-return-branches.js';

const FIXTURE = join(process.cwd(), 'packages/octane/tests/_fixtures/non-jsx-return.tsrx');
const TSX_FIXTURE = join(process.cwd(), 'packages/octane/tests/_fixtures/jsx-return-branches.tsx');
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
function serverModule(fixture = FIXTURE): Record<string, any> {
	return loadCompiledFixtureSource(readFileSync(fixture, 'utf8'), {
		id: basename(fixture),
		mode: 'server',
		compileOptions: { mode: 'server' },
	});
}

it('preserves a directly rendered inline template across an early null return', () => {
	const props = { shown: true };
	const container = document.createElement('div');
	container.innerHTML = ServerRT.renderToString(serverModule()['GuardedInlineChild'], props).html;
	document.body.appendChild(container);
	const button = container.querySelector('button')!;
	expect(button.textContent).toBe('1');
	const errors: unknown[] = [];
	const root = hydrateRoot(container, GuardedInlineChild, props, {
		onRecoverableError: (error) => errors.push(error),
	});
	try {
		flushSync(() => {});
		flushSync(() => root.render(GuardedInlineChild, props));
		expect(container.querySelector('button')).toBe(button);
		flushSync(() => button.click());
		expect(button.textContent).toBe('2');
		flushSync(() => root.render(GuardedInlineChild, { shown: false }));
		expect(container.querySelector('button')).toBeNull();
		flushSync(() => root.render(GuardedInlineChild, props));
		expect(container.querySelector('button')?.textContent).toBe('2');
		expect(errors).toEqual([]);
	} finally {
		root.unmount();
		container.remove();
	}
});

// A function used as a component (`<Foo/>`) may return a non-JSX value — a
// primitive coerced to text, via an early return or the trailing return. The
// renderable return-path (childSlot) handles the coercion; "component-ness" is
// decided at the use-site, not by whether the declaration returns JSX.
describe('component that returns a non-JSX value', () => {
	it('renders the trailing primitive return (string)', () => {
		const r = mount(App as any, { foo: false, title: 'hello' });
		expect(r.find('div').textContent).toBe('hello');
		r.unmount();
	});

	it('renders the early-return primitive (number, coerced to text)', () => {
		const r = mount(App as any, { foo: true, title: 'hello' });
		expect(r.find('div').textContent).toBe('123');
		r.unmount();
	});
});

describe('generic component return reconciliation', () => {
	function exercisesEveryShape(body: typeof Mixed | typeof NestedMixed) {
		const r = mount(body as any, { mode: 'host', label: 'one' });
		const host = r.find('.host');
		expect(host.textContent).toBe('one');

		r.update(body as any, { mode: 'host', label: 'two' });
		expect(r.find('.host')).toBe(host);
		expect(host.textContent).toBe('two');

		r.update(body as any, { mode: 'text', label: 'plain' });
		expect(r.container.textContent).toBe('plain');
		r.update(body as any, { mode: 'number', label: 'unused' });
		expect(r.container.textContent).toBe('42');
		r.update(body as any, { mode: 'null', label: 'unused' });
		expect(r.container.textContent).toBe('');
		r.update(body as any, { mode: 'host', label: 'before-void' });
		expect(r.container.textContent).toBe('before-void');
		r.update(body as any, { mode: 'void', label: 'unused' });
		expect(r.container.textContent).toBe('');
		r.update(body as any, { mode: 'host', label: 'before-undefined' });
		expect(r.container.textContent).toBe('before-undefined');
		r.update(body as any, { mode: 'undefined', label: 'unused' });
		expect(r.container.textContent).toBe('');
		r.update(body as any, { mode: 'array', label: 'unused' });
		expect(r.container.textContent).toBe('AB');
		expect(r.find('.array-a').nextElementSibling).toBe(r.find('.array-b'));

		r.update(body as any, { mode: 'host', label: 'again' });
		expect(r.find('.host').textContent).toBe('again');
		r.unmount();
	}

	it('preserves every return shape at a public root', () => {
		exercisesEveryShape(Mixed);
	});

	it('preserves every return shape through a nested component', () => {
		exercisesEveryShape(NestedMixed);
	});

	it('switches a shorthand component between early values and its compiled template', () => {
		const r = mount(NestedMixedInline as any, {
			mode: 'null',
			label: 'hidden',
			detail: true,
		});
		expect(r.container.textContent).toBe('');

		r.update(NestedMixedInline as any, { mode: 'inline', label: 'one', detail: true });
		const section = r.find('.mixed-inline');
		expect(section.textContent).toBe('onedetail');

		r.update(NestedMixedInline as any, { mode: 'inline', label: 'two', detail: false });
		expect(r.find('.mixed-inline')).toBe(section);
		expect(section.textContent).toBe('two');
		expect(r.findAll('.mixed-detail')).toHaveLength(0);

		r.update(NestedMixedInline as any, { mode: 'text', label: 'fallback', detail: false });
		expect(r.findAll('.mixed-inline')).toHaveLength(0);
		expect(r.container.textContent).toBe('fallback');

		r.update(NestedMixedInline as any, { mode: 'null', label: 'hidden', detail: false });
		expect(r.container.textContent).toBe('');

		r.update(NestedMixedInline as any, { mode: 'inline', label: 'before-void', detail: false });
		expect(r.container.textContent).toBe('before-void');
		r.update(NestedMixedInline as any, { mode: 'void', label: 'hidden', detail: false });
		expect(r.container.textContent).toBe('');

		r.update(NestedMixedInline as any, {
			mode: 'inline',
			label: 'before-undefined',
			detail: false,
		});
		expect(r.container.textContent).toBe('before-undefined');
		r.update(NestedMixedInline as any, {
			mode: 'undefined',
			label: 'hidden',
			detail: false,
		});
		expect(r.container.textContent).toBe('');

		r.update(NestedMixedInline as any, { mode: 'inline', label: 'again', detail: true });
		expect(r.findAll('.mixed-inline')).toHaveLength(1);
		expect(r.find('.mixed-inline').textContent).toBe('againdetail');
		r.unmount();
	});

	it('preserves a null return when the memoized component is called directly', () => {
		const r = mount(EscapedGuardedMemoApp);
		try {
			expect(r.find('span').textContent).toBe('null');
			expect(r.find('output').textContent).toBe('shown');
		} finally {
			r.unmount();
		}
	});

	it.each([
		['GuardedMemoApp', GuardedMemoApp],
		['GuardedOwnerMemoApp', GuardedOwnerMemoApp],
		['GuardedAliasedMemoApp', GuardedAliasedMemoApp],
		['GuardedExportedMemoApp', GuardedExportedMemoApp],
	] as const)('keeps %s across an early null return', (_name, CounterApp) => {
		const r = mount(CounterApp, { shown: false });
		try {
			expect(r.container.querySelector('button')).toBeNull();
			r.update(CounterApp, { shown: true });
			const button = r.find('button');
			expect(button.textContent).toBe('1');
			r.click('button');
			expect(button.textContent).toBe('2');
			r.update(CounterApp, { shown: true });
			expect(r.find('button')).toBe(button);
			r.update(CounterApp, { shown: false });
			expect(r.container.querySelector('button')).toBeNull();
			r.update(CounterApp, { shown: true });
			expect(r.find('button').textContent).toBe('2');
		} finally {
			r.unmount();
		}
	});

	it('holds an early returned value while its trailing template suspends in a transition', async () => {
		const initial = deferred<string>();
		const next = deferred<string>();
		const refs: string[] = [];
		const r = mount(MixedTransitionApp as any, {
			initialMode: 'text',
			initialPromise: initial.promise,
			nextMode: 'inline',
			nextPromise: next.promise,
			onRef: (node: Element | null) => refs.push(node === null ? 'clear' : 'set'),
		});
		const stage = r.find('.mixed-transition-stage');
		const committedText = stage.firstChild;
		expect(stage.textContent).toBe('committed');

		r.click('.mixed-transition-swap');
		expect(stage.firstChild).toBe(committedText);
		expect(stage.textContent).toBe('committed');
		expect(r.findAll('.mixed-transition-fallback')).toHaveLength(0);
		expect(r.find('.mixed-transition-pending').textContent).toBe('pending');
		expect(refs).toEqual([]);

		await act(() => next.resolve('ready'));
		expect(r.find('.mixed-transition-inline').textContent).toBe('ready');
		expect(r.findAll('.mixed-transition-fallback')).toHaveLength(0);
		expect(r.find('.mixed-transition-pending').textContent).toBe('idle');
		expect(refs).toEqual(['set']);
		r.unmount();
		expect(refs).toEqual(['set', 'clear']);
	});

	it('holds the trailing template while an early returned component suspends', async () => {
		const initial = deferred<string>();
		const next = deferred<string>();
		initial.resolve('inline-ready');
		await Promise.resolve();
		const r = mount(MixedTransitionApp as any, {
			initialMode: 'inline',
			initialPromise: initial.promise,
			nextMode: 'returned',
			nextPromise: next.promise,
		});
		await act(() => {});
		const inline = r.find('.mixed-transition-inline');
		expect(inline.textContent).toBe('inline-ready');

		r.click('.mixed-transition-swap');
		expect(r.find('.mixed-transition-inline')).toBe(inline);
		expect(inline.textContent).toBe('inline-ready');
		expect(r.findAll('.mixed-transition-fallback')).toHaveLength(0);

		await act(() => next.resolve('returned-ready'));
		expect(r.findAll('.mixed-transition-inline')).toHaveLength(0);
		expect(r.find('.mixed-transition-value').textContent).toBe('returned-ready');
		expect(r.findAll('.mixed-transition-fallback')).toHaveLength(0);
		r.unmount();
	});

	function exercisesOutputlessBody(body: typeof Outputless | typeof NestedOutputless) {
		const r = mount(body as any, { mode: 'host', label: 'unused', start: 1 });
		const host = r.find('.outputless-host');
		expect(host.textContent).toBe('1');

		// Setup runs even though the block has no template, so the hook slot keeps
		// its state across renders driven from inside the returned value.
		r.click('.outputless-host');
		expect(r.find('.outputless-host')).toBe(host);
		expect(host.textContent).toBe('2');

		r.update(body as any, { mode: 'text', label: 'plain', start: 1 });
		expect(r.findAll('.outputless-host')).toHaveLength(0);
		expect(r.container.textContent).toBe('plain');

		// No trailing output node and no matching return: the body renders nothing.
		r.update(body as any, { mode: 'none', label: 'unused', start: 1 });
		expect(r.container.textContent).toBe('');

		r.update(body as any, { mode: 'host', label: 'unused', start: 5 });
		expect(r.find('.outputless-host').textContent).toBe('2');
		r.unmount();
	}

	it('renders a `@{}` body whose only output comes from its own returns', () => {
		exercisesOutputlessBody(Outputless);
	});

	it('renders an outputless `@{}` body nested under a compiled template', () => {
		exercisesOutputlessBody(NestedOutputless);
	});

	// The sibling above proves the fall-through path still renders empty; this one
	// proves a body that always returns keeps every returned value, including the
	// `null` the runtime must not confuse with an already-emitted template.
	it('renders an outputless `@{}` body whose every path returns', () => {
		const r = mount(OutputlessTerminal as any, { mode: 'host', label: 'unused', start: 7 });
		expect(r.find('.terminal-host').textContent).toBe('7');

		r.update(OutputlessTerminal as any, { mode: 'text', label: 'plain', start: 7 });
		expect(r.findAll('.terminal-host')).toHaveLength(0);
		expect(r.container.textContent).toBe('plain');

		r.update(OutputlessTerminal as any, { mode: 'null', label: 'unused', start: 7 });
		expect(r.container.textContent).toBe('');

		r.update(OutputlessTerminal as any, { mode: 'host', label: 'unused', start: 7 });
		expect(r.find('.terminal-host').textContent).toBe('7');
		r.unmount();
	});

	it('threads folded-list cache dependencies through a returned template', () => {
		const items = [
			{ id: 1, label: 'one' },
			{ id: 2, label: 'two' },
		];
		const r = mount(MixedList as any, { items: null, prefix: 'hidden' });
		expect(r.container.textContent).toBe('');

		r.update(MixedList as any, { items, prefix: 'first' });
		const rows = r.findAll('.mixed-list li');
		expect(rows.map((row) => row.textContent)).toEqual(['first:one', 'first:two']);

		r.update(MixedList as any, { items, prefix: 'second' });
		const updatedRows = r.findAll('.mixed-list li');
		expect(updatedRows[0]).toBe(rows[0]);
		expect(updatedRows[1]).toBe(rows[1]);
		expect(updatedRows.map((row) => row.textContent)).toEqual(['second:one', 'second:two']);
		r.unmount();
	});
});

const undefinedReturns = [
	{
		name: 'TSRX undefined ternary',
		body: UndefinedBranch,
		fixture: FIXTURE,
		export: 'UndefinedBranch',
	},
	{
		name: 'TSX undefined ternary',
		body: TSXUndefinedBranch,
		fixture: TSX_FIXTURE,
		export: 'UndefinedBranch',
	},
	{
		name: 'TSX optional ViewTransition',
		body: TSXOptionalTransition,
		fixture: TSX_FIXTURE,
		export: 'OptionalTransition',
	},
];
const clientUndefinedReturns = [
	...undefinedReturns,
	{ name: 'TSRX optional ViewTransition', body: OptionalTransition },
];

function optionalProps(
	shown: boolean,
	label: string,
	log: OptionalReturnProps['log'],
	onRef: OptionalReturnProps['onRef'],
	empty?: OptionalReturnProps['empty'],
): OptionalReturnProps {
	return { shown, item: shown ? { title: label } : undefined, label, log, onRef, empty };
}

// A `() => @{ … }` whose body can return is a function that returns its output,
// wherever it is written. Declared in setup, a host may call it while rendering
// or from an event handler, as it may call the same function written inline as
// the prop. Rendered directly as a child, it switches between its returned
// values and its template.
describe('a template function that can return', () => {
	function expectCalls(r: MountResult) {
		expect(r.find('p b').textContent).toBe('x');
		r.click('button');
		expect(r.find('output b').textContent).toBe('x');
	}

	it('is callable from setup at render time and from an event handler', () => {
		const r = mount(SetupTemplateCalls, { text: 'x' });
		try {
			expectCalls(r);
			r.update(SetupTemplateCalls, { text: '' });
			expect(r.find('p').textContent).toBe('');
			r.click('button');
			expect(r.find('output').textContent).toBe('');
		} finally {
			r.unmount();
		}
	});

	it('is callable from setup in a Strong module', () => {
		const strong = loadCompiledFixtureSource<{ App: ComponentBody }>(
			`'use strong';
import { useState, type OctaneNode } from 'octane';
function RenderTimeHost(props: { render: (text: string) => OctaneNode }) @{
	<p>{props.render('x')}</p>
}
function EventHost(props: { render: (text: string) => OctaneNode }) @{
	const [called, setCalled] = useState<OctaneNode>(null);
	<>
		<button onClick={() => setCalled(props.render('x'))}>{'call'}</button>
		<output>{called}</output>
	</>
}
export function App() @{
	const render = (value: string) => @{
		if (!value) return null;
		<b>{value as string}</b>
	};
	<main>
		<RenderTimeHost render={render} />
		<EventHost render={render} />
	</main>
}`,
			{ id: 'strong-setup-template-calls.tsrx', mode: 'client' },
		);
		const r = mount(strong.App);
		try {
			expectCalls(r);
		} finally {
			r.unmount();
		}
	});

	it('server-renders the call and hydrates it', async () => {
		const { html } = await ServerRT.renderToString(serverModule()['SetupTemplateCalls'], {
			text: 'x',
		});
		const container = document.createElement('div');
		document.body.appendChild(container);
		container.innerHTML = html;
		expect(container.querySelector('p b')?.textContent).toBe('x');
		const errors: unknown[] = [];
		const root = hydrateRoot(
			container,
			SetupTemplateCalls,
			{ text: 'x' },
			{
				onRecoverableError: (error) => errors.push(error),
			},
		);
		try {
			flushSync(() => {});
			expect(container.querySelector('p b')?.textContent).toBe('x');
			flushSync(() => container.querySelector('button')!.click());
			expect(container.querySelector('output b')?.textContent).toBe('x');
			expect(errors).toEqual([]);
		} finally {
			root.unmount();
			container.remove();
		}
	});

	it('switches a direct child between its returned values and its template', () => {
		const r = mount(ValueReturnInlineChild, { mode: 'template' });
		try {
			r.click('button');
			expect(r.find('main').textContent).toBe('2');
			r.update(ValueReturnInlineChild, { mode: 'text' });
			expect(r.find('main').textContent).toBe('plain');
			r.update(ValueReturnInlineChild, { mode: 'none' });
			expect(r.find('main').textContent).toBe('');
			r.update(ValueReturnInlineChild, { mode: 'template' });
			expect(r.find('main').textContent).toBe('2');
		} finally {
			r.unmount();
		}
	});
});

describe('undefined component output', () => {
	it('preserves its committed child when a later sibling suspends before empty output commits', async () => {
		const log: string[] = [];
		const record = (entry: string) => log.push(entry);
		const onRef = vi.fn<(node: HTMLButtonElement | null) => void>();
		const props = (shown: boolean, label: string, read = () => 'ready') => ({
			...optionalProps(shown, label, record, onRef),
			read,
		});
		const gate = deferred<void>();
		const r = mount(ReturnedOutputWithSibling as any, props(true, 'accepted'));
		try {
			await act(() => {});
			const button = r.find('.returned-content');
			await act(() => r.click('.returned-content'));
			expect(button.textContent).toBe('accepted:1:1');

			await act(() =>
				r.update(
					ReturnedOutputWithSibling as any,
					props(false, 'discarded', () => {
						throw gate.promise;
					}),
				),
			);
			expect(r.find('.returned-content')).toBe(button);
			expect(r.find('.returned-sibling').textContent).toBe('ready');
			expect(button.textContent).toBe('accepted:1:1');
			expect(onRef).toHaveBeenLastCalledWith(button);
			expect(log).toEqual(['mount']);
			await act(() => r.click('.returned-content'));
			expect(button.textContent).toBe('accepted:2:2');

			await act(() =>
				r.update(
					ReturnedOutputWithSibling as any,
					props(false, 'hidden', () => 'latest'),
				),
			);
			expect(r.findAll('.returned-content')).toEqual([]);
			expect(button.isConnected).toBe(false);
			expect(r.find('.returned-sibling').textContent).toBe('latest');
			expect(onRef).toHaveBeenLastCalledWith(null);
			expect(log).toEqual(['mount', 'cleanup']);
			await act(() => gate.resolve());
			expect(r.findAll('.returned-content')).toEqual([]);
			expect(r.find('.returned-sibling').textContent).toBe('latest');
			expect(log).toEqual(['mount', 'cleanup']);

			await act(() => r.update(ReturnedOutputWithSibling as any, props(true, 'again')));
			expect(r.find('.returned-content').textContent).toBe('again:2:0');
			await act(() => r.click('.returned-content'));
			expect(r.find('.returned-content').textContent).toBe('again:3:1');
		} finally {
			gate.resolve();
			r.unmount();
		}
		expect(log).toEqual(['mount', 'cleanup', 'mount', 'cleanup']);
	});

	it('clears an ordinary createElement component returning undefined', async () => {
		const log: string[] = [];
		const record = (entry: string) => log.push(entry);
		const onRef = vi.fn<(node: HTMLButtonElement | null) => void>();
		const onIncrement = vi.fn();
		const props = (shown: boolean, label: string) => optionalProps(shown, label, record, onRef);
		const body = (props: OptionalReturnProps) =>
			props.shown
				? createElement(ReturnedContent, {
						label: props.label,
						count: 0,
						onIncrement,
						log: props.log,
						onRef: props.onRef,
					})
				: undefined;
		const r = mount(body as any, props(false, 'hidden'));
		try {
			await act(() => {});
			expect(r.container.textContent).toBe('');
			expect(log).toEqual([]);
			for (const label of ['one', 'two']) {
				await act(() => r.update(body as any, props(true, label)));
				const button = r.find('.returned-content');
				expect(button.textContent).toBe(`${label}:0:0`);
				await act(() => r.click('.returned-content'));
				expect(button.textContent).toBe(`${label}:0:1`);
				await act(() => r.update(body as any, props(false, 'hidden')));
				expect(r.container.textContent).toBe('');
				expect(button.isConnected).toBe(false);
				expect(onRef).toHaveBeenLastCalledWith(null);
			}
			expect(onIncrement).toHaveBeenCalledTimes(2);
			expect(log).toEqual(['mount', 'cleanup', 'mount', 'cleanup']);
		} finally {
			r.unmount();
		}
		expect(log).toEqual(['mount', 'cleanup', 'mount', 'cleanup']);
	});

	it.each([
		...clientUndefinedReturns,
		{ name: 'TSX bare return', body: ReturnGuard, empty: 'bare' as const },
		{ name: 'TSX fallthrough', body: ReturnGuard, empty: 'fallthrough' as const },
	])('clears and remounts $name without retaining its child', async (testCase) => {
		const log: string[] = [];
		const record = (entry: string) => log.push(entry);
		const onRef = vi.fn<(node: HTMLButtonElement | null) => void>();
		const empty = 'empty' in testCase ? testCase.empty : undefined;
		const props = (shown: boolean, label: string) =>
			optionalProps(shown, label, record, onRef, empty);
		const body = testCase.body as any;
		const r = mount(body, props(false, 'hidden'));
		try {
			await act(() => {});
			expect(r.container.textContent).toBe('');
			expect(log).toEqual([]);

			let parentCount = 0;
			for (const label of ['one', 'two', 'three']) {
				await act(() => r.update(body, props(true, label)));
				const button = r.find('.returned-content') as HTMLButtonElement;
				expect(button.textContent).toBe(`${label}:${parentCount}:0`);
				expect(onRef).toHaveBeenLastCalledWith(button);

				await act(() => r.click('.returned-content'));
				parentCount++;
				expect(button.textContent).toBe(`${label}:${parentCount}:1`);

				await act(() => r.update(body, props(false, 'hidden')));
				expect(r.container.textContent).toBe('');
				expect(r.findAll('.returned-content')).toEqual([]);
				expect(button.isConnected).toBe(false);
				expect(onRef).toHaveBeenLastCalledWith(null);
				expect(log).toEqual(Array.from({ length: parentCount }, () => ['mount', 'cleanup']).flat());

				// Rendering empty again does not unmount an already removed child twice.
				await act(() => r.update(body, props(false, 'still hidden')));
				expect(log).toEqual(Array.from({ length: parentCount }, () => ['mount', 'cleanup']).flat());
			}
		} finally {
			r.unmount();
		}
		expect(log).toEqual(['mount', 'cleanup', 'mount', 'cleanup', 'mount', 'cleanup']);
	});

	it.each(
		undefinedReturns.flatMap((testCase) =>
			[false, true].map((initialShown) => ({ ...testCase, initialShown })),
		),
	)(
		'adopts, clears and remounts server-rendered $name (initial shown=$initialShown)',
		async (testCase) => {
			const log: string[] = [];
			const record = (entry: string) => log.push(entry);
			const onRef = vi.fn<(node: HTMLButtonElement | null) => void>();
			const props = (shown: boolean, label: string) => optionalProps(shown, label, record, onRef);
			const server = serverModule(testCase.fixture);
			const { html } = await ServerRT.renderToString(
				server[testCase.export],
				props(testCase.initialShown, 'hydrated'),
			);
			const container = document.createElement('div');
			container.innerHTML = html;
			document.body.appendChild(container);
			const serverButton = container.querySelector<HTMLButtonElement>('.returned-content');
			const diagnostics: unknown[][] = [];
			const error = vi
				.spyOn(console, 'error')
				.mockImplementation((...args) => diagnostics.push(args));
			const warning = vi
				.spyOn(console, 'warn')
				.mockImplementation((...args) => diagnostics.push(args));
			let root: ReturnType<typeof hydrateRoot> | undefined;
			try {
				if (testCase.initialShown) expect(serverButton?.textContent).toBe('hydrated:0:0');
				else expect(container.textContent).toBe('');
				await act(() => {
					root = hydrateRoot(
						container,
						testCase.body as any,
						props(testCase.initialShown, 'hydrated'),
						{
							onRecoverableError: (error) => diagnostics.push(['recoverable', error]),
						},
					);
				});
				expect(diagnostics).toEqual([]);
				if (testCase.initialShown) {
					expect(container.querySelector('.returned-content')).toBe(serverButton);
				} else {
					expect(container.querySelector('.returned-content')).toBeNull();
					expect(log).toEqual([]);
					expect(onRef).not.toHaveBeenCalled();
					await act(() =>
						flushSync(() => root!.render(testCase.body as any, props(true, 'hydrated'))),
					);
				}
				const button = container.querySelector<HTMLButtonElement>('.returned-content')!;
				expect(button.textContent).toBe('hydrated:0:0');
				expect(onRef).toHaveBeenLastCalledWith(button);
				await act(() => button.click());
				expect(button.textContent).toBe('hydrated:1:1');

				await act(() =>
					flushSync(() => root!.render(testCase.body as any, props(false, 'hidden'))),
				);
				expect(container.textContent).toBe('');
				expect(button.isConnected).toBe(false);
				expect(onRef).toHaveBeenLastCalledWith(null);
				expect(log).toEqual(['mount', 'cleanup']);

				await act(() => flushSync(() => root!.render(testCase.body as any, props(true, 'again'))));
				const remounted = container.querySelector<HTMLButtonElement>('.returned-content')!;
				expect(remounted.textContent).toBe('again:1:0');
				await act(() => remounted.click());
				expect(remounted.textContent).toBe('again:2:1');
			} finally {
				try {
					root?.unmount();
				} finally {
					container.remove();
					error.mockRestore();
					warning.mockRestore();
				}
			}
			expect(log).toEqual(['mount', 'cleanup', 'mount', 'cleanup']);
			expect(onRef).toHaveBeenLastCalledWith(null);
			expect(diagnostics).toEqual([]);
		},
	);
});

describe('compiled `@{}` value-return classification', () => {
	const source = `
import { createElement, useState } from 'octane';
function EarlyString(p) @{ if (p.early) return 'early'; <span>final</span> }
function EarlyDescriptor(p) @{ if (p.early) return createElement('em', null, 'early'); <span>final</span> }
function EarlyArray(p) @{ if (p.early) return ['a', 'b']; <span>final</span> }
function EarlyVoid(p) @{ if (p.early) return; <span>final</span> }
function EarlyUndefined(p) @{ if (p.early) return undefined; <span>final</span> }
function VoidStateful() @{ const [value] = useState(0); <i>{value as string}</i> }
export function Parent(p) @{
	<><EarlyString early={p.early}/><EarlyDescriptor early={p.early}/><EarlyArray early={p.early}/><EarlyVoid early={p.early}/><EarlyUndefined early={p.early}/><VoidStateful/></>
}`;

	it('keeps renderable value returns on the generic component path', () => {
		const code = compile(source, 'value-return.tsrx', { hmr: false }).code;
		expect(code).not.toMatch(
			/_\$componentSlotLite\([^;]*, Early(String|Descriptor|Array|Undefined),/,
		);
		expect(code).not.toContain('EarlyString.$$singleRoot');
		expect(code).not.toContain('EarlyDescriptor.$$singleRoot');
		expect(code).not.toContain('EarlyArray.$$singleRoot');
		// autoMemo guards eligible value-returning calls outside the ordinary
		// generic return-reconciliation helper; it does not change that helper ABI.
		expect(code).toContain('return undefined ?? null;');
		// A bare return is an empty template branch in production, so EarlyVoid
		// takes the lite path, as during HMR, without retaining return
		// reconciliation. Module functions cannot resolve to a host string, so
		// they skip the generic entry's dynamic-tag capability.
		expect(code).not.toMatch(/_\$componentSlot\(/);
		expect(code.match(/_\$componentSlotFunction\(/g)).toHaveLength(4);
		expect(code.match(/_\$componentSlotVoid\(/g)).toHaveLength(1);
		expect(code).toMatch(/_\$componentSlotLite\([^;]*, EarlyVoid,/);
	});

	it('uses the generic component path during HMR', () => {
		const code = compile(source, 'value-return.tsrx', { hmr: true }).code;
		expect(code).not.toContain('componentSlotVoid');
		expect(code.match(/_\$componentSlotFunction\(/g)).toHaveLength(5);
		expect(code.match(/_\$componentSlotLite\(/g)).toHaveLength(1);
	});
});

// The `@{ … }` tail return IS the block's output. With no output node in the
// block that tail is `null`: load-bearing wherever the body can fall through
// (the runtime reads a fallen-through `undefined` as "this body already emitted
// its template"), unreachable when the body's own returns cover every path.
// Reachability is a property of the emitted body, so assert it there — a render
// cannot distinguish a dropped tail from an unreachable one.
describe('outputless `@{}` tail return', () => {
	const emit = (body: string) =>
		compile(`export function A(props) @{${body}}`, 'outputless.tsrx', { hmr: false }).code;

	it('keeps the tail `null` when the body can fall through', () => {
		const code = emit('\n\tif (props.a) return props.label;\n');
		expect(code.match(/\breturn\b/g)).toHaveLength(2);
		expect(code).toContain('return null;');
	});

	it('keeps the tail when an `if` has no `else`', () => {
		const code = emit('\n\tif (props.a) { return props.a; }\n');
		expect(code).toContain('return null;');
	});

	it('drops the unreachable tail when every path already returns', () => {
		const code = emit('\n\tconst x = props.a;\n\treturn x;\n');
		expect(code.match(/\breturn\b/g)).toHaveLength(1);
		expect(code).not.toContain('return null;');
	});

	it('drops the tail when both arms of an if/else return', () => {
		const code = emit('\n\tif (props.a) { return props.a; } else { return props.b; }\n');
		expect(code.match(/\breturn\b/g)).toHaveLength(2);
		expect(code).not.toContain('return null;');
	});

	it('drops the tail when the body ends in a throw', () => {
		const code = emit("\n\tif (props.a) return props.a;\n\tthrow new Error('unreachable');\n");
		expect(code).not.toContain('return null;');
	});
});

// SSR + hydration: a verbatim `function Foo(props)` returning a primitive is now
// callable on the server too, because the server ABI is props-first (it used to
// call `Foo(scope, props)`, binding props to the scope). This proves the ABI
// unification — the server renders the primitive and the client adopts it.
describe('non-JSX return on the server (props-first ABI)', () => {
	it('SSR renders the trailing primitive return', async () => {
		const server = serverModule();
		const { html } = await ServerRT.renderToString(server.App, { foo: false, title: 'hello' });
		expect(html).toContain('hello');
	});

	it('SSR renders the early-return primitive', async () => {
		const server = serverModule();
		const { html } = await ServerRT.renderToString(server.App, { foo: true, title: 'hello' });
		expect(html).toContain('123');
	});

	it('hydrates the server-rendered primitive (adopts, stays consistent)', async () => {
		const server = serverModule();
		const { html } = await ServerRT.renderToString(server.App, { foo: false, title: 'hello' });
		const container = document.createElement('div');
		document.body.appendChild(container);
		container.innerHTML = html;
		const div = container.querySelector('div') as HTMLElement;
		const root = hydrateRoot(container, App, { foo: false, title: 'hello' });
		flushSync(() => {});
		expect(container.querySelector('div')).toBe(div); // adopted, not rebuilt
		expect(div.textContent).toBe('hello');
		root.unmount();
		container.remove();
	});

	it('hydrates and then switches a mixed shorthand output', async () => {
		const server = serverModule();
		const props = { mode: 'inline', label: 'server', detail: true };
		const { html } = await ServerRT.renderToString(server.MixedInline, props);
		const container = document.createElement('div');
		document.body.appendChild(container);
		container.innerHTML = html;
		const section = container.querySelector('.mixed-inline');

		const root = hydrateRoot(container, MixedInline as any, props);
		flushSync(() => {});
		expect(container.querySelector('.mixed-inline')).toBe(section);
		expect(section?.textContent).toBe('serverdetail');

		flushSync(() =>
			root.render(MixedInline as any, { mode: 'text', label: 'client', detail: false }),
		);
		expect(container.querySelector('.mixed-inline')).toBeNull();
		expect(container.textContent).toBe('client');

		flushSync(() =>
			root.render(MixedInline as any, { mode: 'inline', label: 'again', detail: false }),
		);
		expect(container.querySelectorAll('.mixed-inline')).toHaveLength(1);
		expect(container.querySelector('.mixed-inline')?.textContent).toBe('again');
		root.unmount();
		container.remove();
	});

	it.each([
		['GuardedMemoApp', GuardedMemoApp],
		['GuardedOwnerMemoApp', GuardedOwnerMemoApp],
		['GuardedAliasedMemoApp', GuardedAliasedMemoApp],
		['GuardedExportedMemoApp', GuardedExportedMemoApp],
	] as const)('adopts %s before switching to an early null return', async (name, App) => {
		const server = serverModule();
		const { html } = await ServerRT.renderToString(server[name], { shown: true });
		const container = document.createElement('div');
		document.body.appendChild(container);
		container.innerHTML = html;
		const button = container.querySelector('button');
		const root = hydrateRoot(container, App, { shown: true });
		try {
			flushSync(() => {});
			expect(button?.textContent).toBe('1');
			expect(container.querySelector('button')).toBe(button);
			flushSync(() => button?.click());
			flushSync(() => root.render(App, { shown: false }));
			expect(container.querySelector('button')).toBeNull();
			flushSync(() => root.render(App, { shown: true }));
			expect(container.querySelector('button')?.textContent).toBe('2');
		} finally {
			root.unmount();
			container.remove();
		}
	});

	it('renders and hydrates a `@{}` body that has no output node', async () => {
		const server = serverModule();
		const props = { mode: 'host', label: 'unused', start: 3 };
		const { html } = await ServerRT.renderToString(server.NestedOutputless, props);
		expect(html).toContain('3');

		const container = document.createElement('div');
		document.body.appendChild(container);
		container.innerHTML = html;
		const host = container.querySelector('.outputless-host');

		const root = hydrateRoot(container, NestedOutputless as any, props);
		flushSync(() => {});
		expect(container.querySelector('.outputless-host')).toBe(host);
		expect(host?.textContent).toBe('3');

		flushSync(() => root.render(NestedOutputless as any, { ...props, mode: 'none' }));
		expect(container.querySelector('.outputless-host')).toBeNull();
		expect(container.textContent).toBe('');
		root.unmount();
		container.remove();
	});

	it('server-renders the empty output of an outputless `@{}` body', async () => {
		const server = serverModule();
		const { html } = await ServerRT.renderToString(server.Outputless, {
			mode: 'none',
			label: 'unused',
			start: 0,
		});
		const container = document.createElement('div');
		document.body.appendChild(container);
		container.innerHTML = html;
		expect(container.textContent).toBe('');
		container.remove();
	});

	it('hydrates every root of a mixed shorthand fragment before switching outputs', async () => {
		const server = serverModule();
		const props = { empty: false, label: 'server' };
		const { html } = await ServerRT.renderToString(server.MixedFragment, props);
		const container = document.createElement('div');
		document.body.appendChild(container);
		container.innerHTML = html;
		const first = container.querySelector('.mixed-fragment-a');
		const second = container.querySelector('.mixed-fragment-b');

		const root = hydrateRoot(container, MixedFragment as any, props);
		flushSync(() => {});
		expect(container.querySelector('.mixed-fragment-a')).toBe(first);
		expect(container.querySelector('.mixed-fragment-b')).toBe(second);
		expect(container.textContent).toBe('serverB');

		flushSync(() => root.render(MixedFragment as any, { empty: true, label: 'hidden' }));
		expect(container.textContent).toBe('');

		flushSync(() => root.render(MixedFragment as any, { empty: false, label: 'again' }));
		expect(container.querySelectorAll('.mixed-fragment-a')).toHaveLength(1);
		expect(container.querySelectorAll('.mixed-fragment-b')).toHaveLength(1);
		expect(container.textContent).toBe('againB');
		root.unmount();
		container.remove();
	});

	it('rebuilds a mismatched mixed shorthand fragment inside its live root range', async () => {
		const server = serverModule();
		const props = { empty: false, label: 'client' };
		const { html } = await ServerRT.renderToString(server.MixedFragment, props);
		const container = document.createElement('div');
		document.body.appendChild(container);
		container.innerHTML = html;
		container.querySelector('.mixed-fragment-b')!.outerHTML =
			'<em class="mixed-fragment-b">stale</em>';
		const root = hydrateRoot(container, MixedFragment as any, props);
		flushSync(() => {});
		expect(container.querySelectorAll('.mixed-fragment-a')).toHaveLength(1);
		expect(container.querySelectorAll('span.mixed-fragment-b')).toHaveLength(1);
		expect(container.querySelector('em')).toBeNull();
		expect(container.textContent).toBe('clientB');

		flushSync(() => root.render(MixedFragment as any, { empty: true, label: 'hidden' }));
		expect(container.textContent).toBe('');
		root.unmount();
		container.remove();
	});
});
