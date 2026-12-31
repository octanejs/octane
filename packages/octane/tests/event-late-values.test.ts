import { afterEach, describe, expect, it } from 'vitest';
import { compile } from '../src/compiler/index.js';
import { createRoot, flushSync, hydrateRoot } from '../src/index.js';
import { renderToString } from '../src/server/index.js';
import * as Fixture from './_fixtures/event-late-values.tsrx';
import { act } from './_helpers.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

// An event handler reads its variables when the event fires. The compiler reads
// the arguments of `() => fn(a, b)` while it renders, which must not show.

const dev = process.env['OCTANE_TEST_COMPILE_MODE'] !== 'prod';

type Page = { module?: string; setup?: string; change?: string; save?: string; head?: string };

// `change` runs in a handler of its own, which causes no render.
function source({
	module = "let word = 'old';",
	setup = '',
	change = "word = 'new';",
	save = '<button data-kind="save" onClick={() => save(word)}>save</button>',
	head = '{ save }',
}: Page): string {
	return `import { useEffect } from 'octane';
${module}
export function App(${head}) @{
	${setup}
	<main>
		<button data-kind="change" onClick={(event) => { ${change} }}>change</button>
		${save}
	</main>
}`;
}

const pages: Record<string, Page> = {
	'=': {},
	'+=': { module: "let word = 'n';", change: "word += 'ew';" },
	'??=': { module: 'let word;', change: "word ??= 'new';" },
	'++': {
		module: 'let count = 0;',
		change: 'count++;',
		save: `<button data-kind="save" onClick={() => save(count === 1 ? 'new' : 'old')}>save</button>`,
	},
	'an object pattern': { change: "({ a: word } = { a: 'new' });" },
	'an object pattern with a default': { change: "({ word = 'new' } = {});" },
	'an array pattern': { change: "[word] = ['new'];" },
	'for…of': { change: "for (word of ['a', 'new']);" },
	'for…in': { change: 'for (word in { new: 1 });' },
	'a function': {
		module: "let word = 'old'; function change() { word = 'new'; }",
		change: 'change();',
	},
	'an effect': { setup: "useEffect(() => { word = 'new'; }, []);", change: '' },
	'an @if block': {
		change: '',
		save: `@if (save) { <button data-kind="change" onClick={(event) => { word = 'new'; }}>change</button> }
		<button data-kind="save" onClick={() => save(word)}>save</button>`,
	},
	'an @for block': {
		change: '',
		save: `@for (const id of [1]; key id) { <button data-kind="change" onClick={(event) => { word = 'new'; }}>change</button> }
		<button data-kind="save" onClick={() => save(word)}>save</button>`,
	},
	'a local variable': { module: '', setup: "let word = 'old';" },
	'a prop': { module: '', head: "{ save, word = 'old' }" },
	'a parameter': {
		module: '',
		head: 'props',
		setup: 'const { save } = props;',
		change: "props = { word: 'new' };",
		save: '<button data-kind="save" onClick={() => save(props.word)}>save</button>',
	},
	'a field of the argument': {
		module: "let word = { value: 'old' };",
		change: "word = { value: 'new' };",
		save: '<button data-kind="save" onClick={() => save(word.value)}>save</button>',
	},
	'part of a string': {
		save: '<button data-kind="save" onClick={() => save(`${word}`)}>save</button>',
	},
	'a branch of the argument': {
		module: 'let ready = false;',
		change: 'ready = true;',
		save: `<button data-kind="save" onClick={() => save(ready ? 'new' : 'old')}>save</button>`,
	},
	'the called function': {
		module: "let send = (save) => save('old');",
		change: "send = (save) => save('new');",
		save: '<button data-kind="save" onClick={() => send(save)}>save</button>',
	},
	'a loop after the handler was created': {
		module: '',
		setup: `let word = 'old';
	const buttons = [];
	for (const next of ['old', 'new']) {
		word = next;
		buttons.push(<button key={next} data-kind="save" onClick={() => save(word)}>save</button>);
	}`,
		change: '',
		save: '<p>{buttons}</p>',
	},
	'a handler in a list': {
		save: '@for (const id of [1]; key id) { <button data-kind="save" onClick={() => save(word)}>save</button> }',
	},
	'a handler in a condition': {
		save: '@if (save) { <button data-kind="save" onClick={() => save(word)}>save</button> }',
	},
	'a handler in children': {
		module: "let word = 'old'; function Box({ children }) @{ <div>{children}</div> }",
		save: '<Box><button data-kind="save" onClick={() => save(word)}>save</button></Box>',
	},
	'a variable created further down': {
		module: '',
		setup: `const button = <button data-kind="save" onClick={() => save(word)}>save</button>;
	const word = 'new';`,
		change: '',
		save: '<p>{button}</p>',
	},
};

let host: HTMLElement;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(() => {
	root?.unmount();
	root = undefined;
	host?.remove();
});

function mount(): HTMLElement {
	host = document.createElement('div');
	document.body.append(host);
	return host;
}

async function clickThrough(saved: unknown[]): Promise<void> {
	for (const button of host.querySelectorAll<HTMLElement>('[data-kind="change"]'))
		await act(async () => button.click());
	expect(saved).toEqual([]);
	const button = host.querySelector<HTMLElement>('[data-kind="save"]')!;
	await act(async () => button.click());
	expect(saved).toEqual(['new']);
}

describe('a handler reads a changed variable when the event fires', () => {
	for (const [name, page] of Object.entries(pages)) {
		const id = `event-late-values-${name.replace(/\W+/g, '-')}.tsrx`;
		const load = (mode: 'client' | 'server') =>
			loadCompiledFixtureSource<{ App: any }>(source(page), {
				id,
				mode,
				compileOptions: { hmr: false, dev },
			});

		it(`${name}, rendered in the browser`, async () => {
			const saved: unknown[] = [];
			root = createRoot(mount());
			const { App } = load('client');
			await act(async () => root!.render(App, { save: (value: unknown) => saved.push(value) }));
			await clickThrough(saved);
		});

		it(`${name}, hydrated`, async () => {
			const saved: unknown[] = [];
			const props = { save: (value: unknown) => saved.push(value) };
			mount().innerHTML = renderToString(load('server').App, props).html;
			const button = host.querySelector('[data-kind="save"]');
			const { App } = load('client');
			await act(async () => {
				root = hydrateRoot(host, App, props);
			});
			expect(host.querySelector('[data-kind="save"]')).toBe(button);
			await clickThrough(saved);
		});
	}

	it.each(['Editor', 'ImportedDraft', 'CopyAddress', 'CopyTitle'] as const)(
		'%s saves what was typed, twice',
		(name) => {
			const saved: string[] = [];
			root = createRoot(mount());
			flushSync(() => root!.render(Fixture[name], { save: (value: string) => saved.push(value) }));
			const input = host.querySelector('input')!;
			for (const value of ['first', 'second']) {
				input.value = value;
				input.dispatchEvent(new InputEvent('input', { bubbles: true }));
				host.querySelector('button')!.click();
			}
			expect(saved.map((value) => value.replace('#', ''))).toEqual(['first', 'second']);
		},
	);
});

describe('a handler that reads only fixed values keeps its row unchanged', () => {
	// Another variable of the same name, or a field of that name, is assigned.
	const module = `import { Hydrate } from 'octane';
import { load } from 'octane/hydration';
import { pick } from './pick';
let word = 0; let id = 0; export function change() { word = 1; id = 1; }`;

	it.each([
		['a field of the row', '', 'select(row.id)'],
		['an imported function', '', 'pick(row.id)'],
		['a local variable of a reassigned name', 'const word = rows.length;', 'select(word)'],
		[
			'a variable assigned before the list',
			'let last = 0; if (rows.length) last = 1;',
			'select(last)',
		],
	])('%s', (_name, setup, call) => {
		const list = `<ul>
		@for (const row of rows; key row.id) {
			<li onClick={() => ${call}}>{row.id as string}</li>
		}
	</ul>`;
		const compiled = (output: string, query = '') =>
			compile(
				`${module}
export function List({ rows, select }) @{
	${setup}
	${output}
}`,
				`event-late-values-list.tsrx${query}`,
				{ mode: 'client', dev: false, hmr: false },
			).code;
		for (const code of [
			compiled(list),
			compiled(`<Hydrate when={load()}>${list}</Hydrate>`, '?octane-hydrate=0'),
		]) {
			expect(code).toContain('$oclick');
			expect(code).not.toMatch(/\(\) =>\s*(select|pick)\(/);
		}
	});
});
