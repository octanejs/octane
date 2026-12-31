import { afterEach, describe, expect, it } from 'vitest';
import { compile } from '../src/compiler/index.js';
import { createRoot, hydrateRoot } from '../src/index.js';
import { renderToString } from '../src/server/index.js';
import { act } from './_helpers.js';
import { evaluateCompiledFixtureCode, loadCompiledFixtureSource } from './_server-fixture.js';

// `onClick={() => save(user.id)}` must not read `user.id` while `user` is still
// null. A button often stays disabled until the value is there.

const dev = process.env['OCTANE_TEST_COMPILE_MODE'] !== 'prod';

type Page = { setup?: string; body?: string; module?: string; loaded?: unknown; strong?: false };

// The page sets `user` when `load` fires its listener, after the first render.
function source({ setup = '', body = '', module = '' }: Page, call: string): string {
	return `import { useEffect, useState } from 'octane';
${module}
export function App({ save, load }) @{
	const [user, setUser] = useState(null);
	useEffect(() => {
		const change = (event) => setUser(event.detail);
		load.addEventListener('load', change);
		return () => load.removeEventListener('load', change);
	});
	${setup}
	<main>${body || `<button disabled={!user} onClick={() => ${call}}>save</button>`}</main>
}`;
}

const user = { id: 7, team: { id: 7 } };

const pages: Record<string, [call: string, page?: Page]> = {
	'a field': ['save(user.id)'],
	'a field after `!`': ['save(user!.id)'],
	'a field of a field': ['save(user.team.id)'],
	'a field after `?.`': ['save(user?.team.id)'],
	'a block body': ['{ save(user.id); }'],
	'a block body with return': ['{ return save(user.id); }'],
	'a field in a string': ['save(Number(`${user.id}`) as any)'],
	'a field in a sum': ['save(user.id + 0)'],
	in: ["save('id' in user ? 7 : 0)"],
	instanceof: [
		'save(user.team instanceof user.type ? 7 : 0)',
		{ loaded: { ...user, type: Object } },
	],
	'a BigInt': ['save(user * 7n)', { loaded: 1n }],
	'an @if block': [
		'',
		{ body: '@if (save) { <button disabled={!user} onClick={() => save(user.id)}>save</button> }' },
	],
	'a value from outside in a row': [
		'',
		{
			body: '@for (const id of [1, 2]; key id) { <button disabled={!user} onClick={() => save(user.id)}>save</button> }',
		},
	],
	'a row that is still empty': [
		'',
		{
			strong: false,
			body: '@for (const row of [user]; index i; key i) { <button disabled={!row} onClick={() => save(row.id)}>save</button> }',
		},
	],
	'a row with an empty field': [
		'',
		{
			body: '@for (const row of [{ id: 1, user }, { id: 2, user }]; key row.id) { <button disabled={!user} onClick={() => save(row.user.id)}>save</button> }',
		},
	],
	'a .map() row that is still empty': [
		'',
		{
			strong: false,
			body: '{[user].map((row, i) => <button key={i} disabled={!row} onClick={() => save(row.id)}>save</button>)}',
		},
	],
	'a parameter that hides the row': [
		'',
		{
			body: '@for (const row of [{ id: 1 }, { id: 2 }]; key row.id) { <div>{((row) => <button disabled={!row} onClick={() => save(row.id)}>save</button>)(user)}</div> }',
		},
	],
	'a prop with a field': [
		'',
		{
			module:
				'function Save(props) @{ const save = props.save; <button disabled={!props.user} onClick={() => save(props.user.id)}>save</button> }',
			body: '<Save user={user} save={save} />',
		},
	],
	'props that the component replaces': [
		'',
		{
			module: `function Save(props) @{ const save = props.save; props = props.user;
				<button disabled={!props} onClick={() => save(props.id)}>save</button> }`,
			body: '<Save user={user} save={save} />',
		},
	],
	'an object of the module': [
		'',
		{
			strong: false,
			module: 'const store = { user: null };',
			setup: 'store.user = user;',
			body: '<button disabled={!user} onClick={() => save(store.user.id)}>save</button>',
		},
	],
	'a function of a script that loads later': [
		"lateScript('x')",
		{ setup: 'if (user) globalThis.lateScript = () => save(user.id);' },
	],
};

let host: HTMLElement;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(() => {
	root?.unmount();
	root = undefined;
	host?.remove();
	Reflect.deleteProperty(globalThis, 'lateScript');
});

describe('a handler reads a field when the event fires', () => {
	for (const strong of [false, true])
		for (const [name, [call, page = {}]] of Object.entries(pages)) {
			// Strong mode rejects the page itself, for another reason.
			if (strong && page.strong === false) continue;
			const load = (mode: 'client' | 'server') =>
				loadCompiledFixtureSource<{ App: any }>(source(page, call), {
					id: `event-early-reads-${name.replace(/\W+/g, '-')}${strong}.tsrx`,
					mode,
					compileOptions: { hmr: false, dev, strong },
				}).App;
			it.each([
				['rendered in the browser', false],
				['hydrated', true],
			] as const)(`${name}, %s${strong ? ', Strong mode' : ''}`, async (_how, hydrate) => {
				const saved: unknown[] = [];
				const target = new EventTarget();
				const props = { save: (value: unknown) => saved.push(value), load: target };
				host = document.createElement('div');
				document.body.append(host);
				if (hydrate) {
					host.innerHTML = renderToString(load('server'), props).html;
					const App = load('client');
					await act(async () => {
						root = hydrateRoot(host, App, props);
					});
				} else {
					root = createRoot(host);
					await act(async () => root!.render(load('client'), props));
				}
				expect(host.querySelector('button')!.textContent).toBe('save');
				await act(async () =>
					target.dispatchEvent(new CustomEvent('load', { detail: page.loaded ?? user })),
				);
				await act(async () => host.querySelector('button')!.click());
				expect(saved.map(Number)).toEqual([7]);
			});
		}
});

describe('a list keeps its fixed calls', () => {
	const compiled = (body: string) =>
		compile(
			`export function List(props) @{ const { rows, select } = props; <ul>${body}</ul> }`,
			'event-early-reads-list.tsrx',
			{
				mode: 'client',
				dev: false,
				hmr: false,
			},
		).code;

	it.each([
		['@for (const row of rows; key row.id) { <li onClick={() => select(row.id)}>x</li> }'],
		['@for (const row of rows; key row.id) { <li onClick={() => select(row.label)}>x</li> }'],
		[
			'@for (const row of rows; key row.user.id) { <li onClick={() => select(row.user.name)}>x</li> }',
		],
		[
			'@for (const row of rows; key row.id) { @if (row.on) { <li onClick={() => select(row.id)}>x</li> } }',
		],
		['{rows.map((row) => <li key={row.id}><b onClick={() => select(row.id)}>x</b></li>)}'],
		['<li onClick={() => select(props.id)}>x</li>'],
	])('%s', (body) => {
		const code = compiled(body);
		expect(code).toMatch(/evt1\(\w+, '\$oclick', select, /);
	});
});

describe('a handler in a split <Hydrate>', () => {
	it.each([
		['the row of a list', 'pick(row.id)', 'new'],
		[
			'the row of a list after another statement',
			'{ event.preventDefault(); pick(row.id); }',
			'new',
		],
		['a field of a global object', 'pick(document.title)', 'changed'],
	])('reads %s', async (_name, body, expected) => {
		const file = '/src/Page.tsrx';
		const authored = `import { Hydrate } from 'octane';
import { load } from 'octane/hydration';
export function App({ rows, save, change }) @{
	const pick = (value) => save(value);
	<main onClickCapture={change}>
		<Hydrate when={load()}>
			<ul>
				@for (const row of rows; key row.id) {
					<li><button onClick={(${body.startsWith('{') ? 'event' : ''}) => ${body}}>pick</button></li>
				}
			</ul>
		</Hydrate>
	</main>
}`;
		const part = './Page.tsrx?octane-hydrate=0';
		const evaluate = (query: string, mode: 'client' | 'server', modules = {}) =>
			evaluateCompiledFixtureCode<any>(
				compile(authored, file + query, { mode, dev, hmr: false }).code,
				file,
				mode,
				modules,
			);
		const saved: unknown[] = [];
		const title = document.title;
		const props = {
			rows: [{ id: 'new' }],
			save: (value: unknown) => saved.push(value),
			change: () => (document.title = 'changed'),
		};
		host = document.createElement('div');
		document.body.append(host);
		host.innerHTML = renderToString(evaluate('', 'server').App, props).html;
		const { App } = evaluate('', 'client', { [part]: evaluate(part.slice(11), 'client') });
		try {
			await act(async () => {
				root = hydrateRoot(host, App, props);
			});
			await act(async () => host.querySelector('button')!.click());
			expect(saved).toEqual([expected]);
		} finally {
			document.title = title;
		}
	});
});
