// A head tag leaves nothing in the page. So the text or the component beside it
// is still the only child, and the texts on its two sides are neighbors.
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as ServerRT from 'octane/server';
import { flushSync, hydrateRoot } from '../../src/index.js';
import { resetFloatResourceState } from '../../src/internal/client.js';
import { loadCompiledFixtureSource } from '../_server-fixture.js';

type Props = Record<string, unknown>;

const page = { name: 'Ada', count: 3, blank: '', flip: false };
const next = { name: 'Bob', count: 4, blank: 'filled', flip: true };

const forms = [
	['tsx', (body: string) => `{ return ${body}; }`],
	['tsrx', (body: string) => `{ return ${body}; }`],
	['tsrx', (body: string) => `@{ ${body} }`],
] as const;
const builds = forms.flatMap(([extension, render]) =>
	[true, false].map(
		(dev) => [`${render('…')} in .${extension}, dev: ${dev}`, extension, render, dev] as const,
	),
);

let container: HTMLElement;

afterEach(() => {
	container.remove();
	document.head.replaceChildren();
	resetFloatResourceState();
	vi.restoreAllMocks();
});

/** Render on the server, hydrate, and update. Nothing may be built again. */
function hydrate(
	[, extension, render, dev]: (typeof builds)[number],
	body: string,
	selector = 'main',
	first: Props = page,
) {
	const source = [
		`function Layout({ children }) ${render('<main><title>Shop</title>{children}</main>')}`,
		`function Page({ children }) ${render('<main><h1>Shop</h1>{children}</main>')}`,
		`function Pass({ children }) { return children; }`,
		`function Products() { return <main><input />Tea</main>; }`,
		`export function App({ name, count, blank, flip }) ${render(body)}`,
	].join('\n');
	const load = (mode: 'client' | 'server') =>
		loadCompiledFixtureSource(source, {
			id: `/virtual/content-beside-head-tag.${extension}`,
			mode,
			compileOptions: { dev },
		})['App'];
	const App = load('client');
	const { html, head } = ServerRT.renderToString(load('server'), first, {
		headChannel: 'separate',
	});
	document.head.innerHTML = head ?? '';
	container = document.createElement('div');
	container.innerHTML = html;
	document.body.append(container);
	const host = container.querySelector(selector)!;

	const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
	const recovered = vi.fn();
	const root = hydrateRoot(container, App, first, { onRecoverableError: recovered });
	flushSync(() => {});
	expect(recovered).not.toHaveBeenCalled();
	expect(errors).not.toHaveBeenCalled();
	expect(container.querySelector(selector)).toBe(host);

	const before = host.textContent;
	flushSync(() => root.render(App, next));
	expect(container.querySelector(selector)).toBe(host);
	const after = host.textContent;
	root.unmount();
	return { before, after };
}

describe.each(builds)('beside a head tag, %s', (...build) => {
	const tags = {
		title: '<title>Shop</title>',
		meta: '<meta name="description" content="A shop" />',
		stylesheet: '<link rel="stylesheet" href="/shop.css" precedence="low" />',
		script: '<script async src="/shop.js" />',
		style: '<style href="shop" precedence="low">.a { color: red; }</style>',
	};

	it.each(Object.entries(tags))('hydrates it before and after a %s', (_name, tag) => {
		for (const body of [`<main>${tag}{name}</main>`, `<main>{name}${tag}</main>`]) {
			expect(hydrate(build, body)).toEqual({ before: 'Ada', after: 'Bob' });
			container.remove();
			document.head.replaceChildren();
			resetFloatResourceState();
		}
	});

	const { title } = tags;
	it.each([
		['a number', `<main>${title}{count}</main>`, '3', '4'],
		['a text that is empty at first', `<main>${title}{blank as string}</main>`, '', 'filled'],
		['a text that becomes an element', `<main>${title}{flip ? <b>{name}</b> : name}</main>`, 'Ada', 'Bob'], // prettier-ignore
		['the text of a layout', '<Layout>{name}</Layout>', 'Ada', 'Bob'],
		['text on both sides', `<main>{name as string}${title}{count as string}</main>`, 'Ada3', 'Bob4'], // prettier-ignore
		['static text and a text', `<main>Hi ${title}{name as string}</main>`, 'Hi Ada', 'Hi Bob'],
		['two head tags', `<main>${title}{name}${tags.meta}</main>`, 'Ada', 'Bob'],
	])('hydrates %s', (_name, body, before, after) => {
		expect(hydrate(build, body)).toEqual({ before, after });
	});

	it.each([
		['a component', `<>${title}<Page>{name}</Page></>`, 'ShopAda', 'ShopBob'],
		['a component before it', `<><Page><b>{name}</b></Page>${title}</>`, 'ShopAda', 'ShopBob'],
		['a component between two', `<>${title}<Page>{name}</Page>${tags.meta}</>`, 'ShopAda', 'ShopBob'], // prettier-ignore
		['a component with a condition', `<>${title}<Page>{count && <b>{name}</b>}</Page></>`, 'ShopAda', 'ShopBob'], // prettier-ignore
		['a component that returns its children', `<>${title}<Pass><main>{name}</main></Pass></>`, 'Ada', 'Bob'], // prettier-ignore
		['a layout with its own head tag', `<>${tags.meta}<Layout>{name}</Layout></>`, 'Ada', 'Bob'],
	])('hydrates %s in a fragment', (_name, body, before, after) => {
		expect(hydrate(build, body)).toEqual({ before, after });
	});

	if (build[1] === 'tsrx') {
		// The client keeps the component of a block without statements in its template.
		it.each([
			['a component in a block', `<>${title}@{ <Page>{name}</Page> }</>`],
			['a component in a block before it', `<>@{ <Page>{name}</Page> }${title}</>`],
			['a component in a nested block', `<>${title}@{ @{ <Page>{name}</Page> } }</>`],
			[
				'a component with a spread in a block',
				`<>${title}@{ <Page {...{ children: name }} /> }</>`,
			],
			['a component in a fragment in a block', `<>${title}@{ <><Page>{name}</Page></> }</>`],
			['a component after a block with a head tag', `<>@{ ${title} }<Page>{name}</Page></>`],
			['a component after an empty block', `<>@{ }<Page>{name}</Page></>`],
		])('hydrates %s', (_name, body) => {
			expect(hydrate(build, body)).toEqual({ before: 'ShopAda', after: 'ShopBob' });
		});
	}

	it('keeps a first line break in a <pre>', () => {
		const body = `<pre>${title}{name}</pre>`;
		const { before } = hydrate(build, body, 'pre', { ...page, name: '\nAda' });
		expect(before).toBe('\nAda');
	});
});

// A component with an early return returns its fragment as a value. In production
// the client then draws a small private component like <Products> in the template.
describe.each(builds.filter(([, , render]) => render('').startsWith('@')))(
	'after an early return, %s',
	(...build) => {
		it.each([
			['a small component after a head tag', '<><title>Shop</title><Products /></>', 'Tea', 'Tea'],
			['a small component before it', '<><Products /><title>Shop</title></>', 'Tea', 'Tea'],
			['a small component after an empty block', '<>@{ }<Products /></>', 'Tea', 'Tea'],
			['a component with children', '<><title>Shop</title><Page>{name}</Page></>', 'ShopAda', 'ShopBob'], // prettier-ignore
			['a component with children after an empty block', '<>@{ }<Page>{name}</Page></>', 'ShopAda', 'ShopBob'], // prettier-ignore
		])('hydrates %s', (_name, body, before, after) => {
			expect(hydrate(build, `if (!name) return null; ${body}`)).toEqual({ before, after });
		});
	},
);

it.each([
	['<meta itemProp>', '<main><meta itemProp="sku" content="7" />{name}</main>', 'main', ''],
	['the title of a drawing', '<svg><text><title>Chart</title>{name}</text></svg>', 'text', 'Chart'],
])('still counts %s, which stays in the page', (_name, body, selector, own) => {
	expect(hydrate(builds[0], body, selector)).toEqual({ before: `${own}Ada`, after: `${own}Bob` });
});
