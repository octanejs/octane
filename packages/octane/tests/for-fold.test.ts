import { loadCompiledFixtureSource } from './_server-fixture.js';
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as ServerRT from 'octane/server';
import { mount } from './_helpers';
import { hydrateRoot, flushSync } from '../src/index.js';
import { RetList, AtList, RetListApp } from './_fixtures/for-fold.tsrx';

const FIXTURE = join(process.cwd(), 'packages/octane/tests/_fixtures/for-fold.tsrx');
function serverModule(): Record<string, any> {
	return loadCompiledFixtureSource(readFileSync(FIXTURE, 'utf8'), {
		id: 'for-fold.tsrx',
		mode: 'server',
		compileOptions: { mode: 'server' },
	});
}

const ITEMS = [
	{ id: 1, title: 'a' },
	{ id: 2, title: 'b' },
];

describe('folded @for (return-JSX) matches the inline @{} oracle', () => {
	it('byte-equal DOM with items', () => {
		const a = mount(RetList as any, { items: ITEMS });
		const b = mount(AtList as any, { items: ITEMS });
		expect(a.html()).toBe(b.html());
		expect(a.findAll('li').map((li) => li.textContent)).toEqual(['a', 'b']);
		a.unmount();
		b.unmount();
	});

	it('byte-equal DOM on the @empty branch', () => {
		const a = mount(RetList as any, { items: [] });
		const b = mount(AtList as any, { items: [] });
		expect(a.html()).toBe(b.html());
		expect(a.find('.empty').textContent).toBe('none');
		a.unmount();
		b.unmount();
	});

	it('keyed reconcile through the fold matches the oracle on re-render', () => {
		const a = mount(RetList as any, { items: ITEMS });
		const b = mount(AtList as any, { items: ITEMS });
		const reordered = [
			{ id: 2, title: 'b' },
			{ id: 1, title: 'a' },
			{ id: 3, title: 'c' },
		];
		a.update(RetList as any, { items: reordered });
		b.update(AtList as any, { items: reordered });
		expect(a.html()).toBe(b.html());
		expect(a.findAll('li').map((li) => li.textContent)).toEqual(['b', 'a', 'c']);
		a.unmount();
		b.unmount();
	});

	it('stateful add is interactive (keyed list grows)', () => {
		const r = mount(RetListApp as any);
		expect(r.findAll('li').map((li) => li.textContent)).toEqual(['a']);
		r.click('button');
		expect(r.findAll('li').map((li) => li.textContent)).toEqual(['a', 'x']);
		r.unmount();
	});
});

describe('folded @for hydrates against the @{} oracle markup', () => {
	it('SSR byte-equals the inline form and adopts on hydrate', async () => {
		const server = serverModule();
		const ret = await ServerRT.renderToString(server.RetList, { items: ITEMS });
		const at = await ServerRT.renderToString(server.AtList, { items: ITEMS });
		expect(ret.html).toBe(at.html);

		const container = document.createElement('div');
		document.body.appendChild(container);
		container.innerHTML = ret.html;
		const firstLi = container.querySelector('li') as HTMLElement;
		const root = hydrateRoot(container, RetList, { items: ITEMS });
		flushSync(() => {});
		expect(container.querySelector('li')).toBe(firstLi); // adopted, not rebuilt
		expect(Array.from(container.querySelectorAll('li')).map((li) => li.textContent)).toEqual([
			'a',
			'b',
		]);
		root.unmount();
		container.remove();
	});
});

describe('a folded @for key that reads its component', () => {
	const ROWS = '<li>{x as string}</li>';
	const FORMS = {
		'inline @{}': (key: string) =>
			`@{ const prefix = props.group; <ul>@for (const x of props.xs; key ${key}) { ${ROWS} }</ul> }`,
		'returned JSX': (key: string) =>
			`{ const prefix = props.group; return <ul>@for (const x of props.xs; key ${key}) { ${ROWS} }</ul>; }`,
		'setup value': (key: string) =>
			`@{ const prefix = props.group; const rows = @for (const x of props.xs; key ${key}) { ${ROWS} }; <ul>{rows}</ul> }`,
		'callback value': (key: string) =>
			`@{ const list = (prefix: string) => @for (const x of props.xs; key ${key}) { ${ROWS} }; <ul>{list(props.group)}</ul> }`,
	};
	const CASES = Object.keys(FORMS).flatMap((form) =>
		[false, true].flatMap((dev) => [
			{ form, dev, key: 'prefix + x' },
			{ form, dev, key: 'props.group + x' },
		]),
	);

	it.each(CASES)('$form, key $key (dev: $dev)', ({ form, key, dev }) => {
		const { App } = loadCompiledFixtureSource<any>(
			`export function App(props: { group: string; xs: string[] }) ${FORMS[form as keyof typeof FORMS](key)}`,
			{ id: 'for-fold-key.tsrx', mode: 'client', compileOptions: { dev } },
		);
		const r = mount(App, { group: 'g', xs: ['a', 'b'] });
		const [a, b] = r.findAll('li');
		r.update(App, { group: 'g', xs: ['b', 'a'] });
		expect(r.findAll('li').map((li) => li.textContent)).toEqual(['b', 'a']);
		expect(r.findAll('li')).toEqual([b, a]);
		// Another group gives every row another key, so no row survives.
		r.update(App, { group: 'h', xs: ['b', 'a'] });
		expect(r.findAll('li').map((li) => li.textContent)).toEqual(['b', 'a']);
		expect(r.findAll('li').filter((li) => li === a || li === b)).toEqual([]);
		r.unmount();
	});
});
