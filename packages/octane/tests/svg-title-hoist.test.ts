import { afterEach, describe, expect, it, vi } from 'vitest';
import * as ServerRT from 'octane/server';
import { flushSync, hydrateRoot } from '../src/index.js';
import { mount } from './_helpers';
import { loadCompiledFixtureSource, loadServerFixture } from './_server-fixture.js';
import {
	DirectReturnedSvgTitle,
	LexicalSvgTitles,
	ReturnedDirectiveTitles,
	ReturnedMixedTitles,
	TemplateHtmlTitle,
	TemplateSvgTitle,
} from './_fixtures/svg-title-hoist.tsrx';

const FIXTURE = 'packages/octane/tests/_fixtures/svg-title-hoist.tsrx';
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const server = loadServerFixture(FIXTURE);

function moveServerHeadElement(element: Element): void {
	const precedingServerNode = element.previousSibling;
	const followingServerNode = element.nextSibling;
	if (precedingServerNode?.nodeType === Node.COMMENT_NODE) {
		document.head.append(precedingServerNode);
	}
	document.head.append(element);
	if (followingServerNode?.nodeType === Node.COMMENT_NODE) {
		document.head.append(followingServerNode);
	}
}

afterEach(() => {
	for (const node of document.head.querySelectorAll(
		'[data-opaque-boundary-document-title], [data-lexical-document-title], [data-opaque-boundary-html-title], [data-directive-document-title]',
	)) {
		node.remove();
	}
});

describe('title placement across HTML and SVG namespaces', () => {
	it('keeps a lexically nested SVG title inline while hoisting its HTML sibling', () => {
		const mounted = mount(LexicalSvgTitles as any, {
			documentTitle: 'Chart dashboard',
			svgTitle: 'Chart tooltip',
		});
		const svg = mounted.find('#lexical-svg-title-boundary');
		const path = mounted.find('#lexical-svg-title-boundary path');
		const svgTitle = mounted.find('[data-lexical-svg-title]');
		const documentTitle = document.head.querySelector('[data-lexical-document-title]');

		expect(svg.contains(path)).toBe(true);
		expect(path.contains(svgTitle)).toBe(true);
		expect(svgTitle.namespaceURI).toBe('http://www.w3.org/2000/svg');
		expect(svgTitle.textContent).toBe('Chart tooltip');
		expect(documentTitle?.textContent).toBe('Chart dashboard');
		expect(mounted.container.querySelector('[data-lexical-document-title]')).toBeNull();
		mounted.unmount();
	});

	it('keeps an SVG title inside the component-chosen namespace while hoisting an HTML title', () => {
		const mounted = mount(ReturnedMixedTitles as any, {
			documentTitle: 'Mailbox dashboard',
			svgTitle: 'Warning icon',
		});
		const svg = mounted.find('#nested-svg-title-boundary') as SVGSVGElement;
		const svgTitle = mounted.find('[data-opaque-boundary-svg-title="nested"]') as SVGTitleElement;
		const documentTitle = document.head.querySelector(
			'[data-opaque-boundary-document-title]',
		) as HTMLTitleElement | null;

		expect(svg.contains(svgTitle)).toBe(true);
		expect(svgTitle.namespaceURI).toBe('http://www.w3.org/2000/svg');
		expect(svgTitle.textContent).toBe('Warning icon');
		expect(documentTitle?.textContent).toBe('Mailbox dashboard');
		expect(document.head.querySelector('[data-opaque-boundary-svg-title="nested"]')).toBeNull();
		expect(mounted.container.querySelector('[data-opaque-boundary-document-title]')).toBeNull();

		mounted.update(ReturnedMixedTitles as any, {
			documentTitle: 'Updated dashboard',
			svgTitle: 'Updated warning',
		});
		expect(mounted.find('#nested-svg-title-boundary')).toBe(svg);
		expect(mounted.find('[data-opaque-boundary-svg-title="nested"]')).toBe(svgTitle);
		expect(document.head.querySelector('[data-opaque-boundary-document-title]')).toBe(
			documentTitle,
		);
		expect(svgTitle.textContent).toBe('Updated warning');
		expect(documentTitle?.textContent).toBe('Updated dashboard');

		mounted.unmount();
		expect(document.head.querySelector('[data-opaque-boundary-document-title]')).toBeNull();
	});

	it('keeps an SVG title in a directly returned component root', () => {
		const mounted = mount(DirectReturnedSvgTitle as any, { svgTitle: 'Direct warning' });
		const svg = mounted.find('#direct-svg-title-boundary');
		const title = mounted.find('[data-opaque-boundary-svg-title="direct"]') as SVGTitleElement;

		expect(svg.contains(title)).toBe(true);
		expect(title.namespaceURI).toBe('http://www.w3.org/2000/svg');
		expect(title.textContent).toBe('Direct warning');
		expect(document.head.querySelector('[data-opaque-boundary-svg-title="direct"]')).toBeNull();
		mounted.unmount();
	});

	it('resolves template-form children from the compiled SVG host and evaluates spreads once', () => {
		let spreadReads = 0;
		const titleRef = { current: null as SVGTitleElement | null };
		const props: any = {
			svgTitle: 'Template warning',
			titleKey: undefined,
			titleRef,
			titleClass: 'tooltip-title',
		};
		Object.defineProperty(props, 'titleProps', {
			enumerable: true,
			get() {
				spreadReads++;
				return { key: 'spread-key', 'data-template-svg-title': 'true' };
			},
		});

		const mounted = mount(TemplateSvgTitle as any, props);
		const svg = mounted.find('#template-svg-title-boundary');
		const title = mounted.find('[data-template-svg-title]') as SVGTitleElement;
		expect(spreadReads).toBe(1);
		expect(svg.contains(title)).toBe(true);
		expect(title.namespaceURI).toBe('http://www.w3.org/2000/svg');
		expect(title.getAttribute('class')).toBe('tooltip-title');
		expect(titleRef.current).toBe(title);

		let updateSpreadReads = 0;
		const updateProps: any = { ...props, svgTitle: 'Updated template warning' };
		Object.defineProperty(updateProps, 'titleProps', {
			enumerable: true,
			get() {
				updateSpreadReads++;
				return { key: 'spread-key', 'data-template-svg-title': 'updated' };
			},
		});
		mounted.update(TemplateSvgTitle as any, updateProps);
		expect(updateSpreadReads).toBe(1);
		expect(mounted.find('[data-template-svg-title]')).toBe(title);
		expect(title.getAttribute('data-template-svg-title')).toBe('updated');
		expect(title.textContent).toBe('Updated template warning');

		mounted.unmount();
		expect(titleRef.current).toBeNull();
	});

	it('preserves head hoisting when an opaque component chooses HTML', () => {
		const mounted = mount(TemplateHtmlTitle as any, { documentTitle: 'Opaque HTML title' });
		const section = mounted.find('#template-html-title-boundary');
		const title = document.head.querySelector(
			'[data-opaque-boundary-html-title]',
		) as HTMLTitleElement;

		expect(title.textContent).toBe('Opaque HTML title');
		expect(section.querySelector('[data-opaque-boundary-html-title]')).toBeNull();
		mounted.update(TemplateHtmlTitle as any, { documentTitle: 'Updated opaque HTML title' });
		expect(document.head.querySelector('[data-opaque-boundary-html-title]')).toBe(title);
		expect(title.textContent).toBe('Updated opaque HTML title');
		mounted.unmount();
		expect(document.head.querySelector('[data-opaque-boundary-html-title]')).toBeNull();
	});

	it('keeps directive-forced returned children in the component-selected SVG namespace', () => {
		const mounted = mount(ReturnedDirectiveTitles as any, {
			documentTitle: 'Directive dashboard',
			svgTitle: 'Directive tooltip',
			show: true,
		});
		const documentTitle = document.head.querySelector(
			'[data-directive-document-title]',
		) as HTMLTitleElement;
		const svg = mounted.find('#directive-svg-title-boundary');
		const svgTitle = mounted.find('[data-directive-svg-title]');
		expect(svg.contains(svgTitle)).toBe(true);
		expect(svgTitle.namespaceURI).toBe('http://www.w3.org/2000/svg');
		expect(documentTitle.textContent).toBe('Directive dashboard');

		mounted.update(ReturnedDirectiveTitles as any, {
			documentTitle: 'Directive hidden',
			svgTitle: 'Unused',
			show: false,
		});
		expect(mounted.container.querySelector('#directive-svg-title-boundary')).toBeNull();
		expect(mounted.find('#directive-title-hidden').textContent).toBe('Hidden');
		expect(document.head.querySelector('[data-directive-document-title]')).toBe(documentTitle);
		expect(documentTitle.textContent).toBe('Directive hidden');
		mounted.unmount();
	});

	it('serializes document and SVG titles to their distinct destinations', () => {
		const lexical = ServerRT.renderToString(server.LexicalSvgTitles, {
			documentTitle: 'Server chart',
			svgTitle: 'Server tooltip',
		});
		const lexicalMarkup = document.createElement('template');
		lexicalMarkup.innerHTML = lexical.html;
		const lexicalDocumentTitle = lexicalMarkup.content.querySelector(
			'[data-lexical-document-title]',
		);
		const lexicalPath = lexicalMarkup.content.querySelector('#lexical-svg-title-boundary path');
		const lexicalSvgTitle = lexicalMarkup.content.querySelector('[data-lexical-svg-title]');
		expect(lexicalDocumentTitle?.textContent).toBe('Server chart');
		expect(lexicalPath?.contains(lexicalSvgTitle)).toBe(true);
		expect(lexicalSvgTitle?.namespaceURI).toBe('http://www.w3.org/2000/svg');
		expect(lexicalSvgTitle?.textContent).toBe('Server tooltip');

		const mixed = ServerRT.renderToString(server.ReturnedMixedTitles, {
			documentTitle: 'Server dashboard',
			svgTitle: 'Server warning',
		});
		const mixedMarkup = document.createElement('template');
		mixedMarkup.innerHTML = mixed.html;
		const documentTitle = mixedMarkup.content.querySelector(
			'[data-opaque-boundary-document-title]',
		);
		const svg = mixedMarkup.content.querySelector('#nested-svg-title-boundary');
		const svgTitle = mixedMarkup.content.querySelector('[data-opaque-boundary-svg-title="nested"]');

		expect(documentTitle?.textContent).toBe('Server dashboard');
		expect(svg?.contains(svgTitle)).toBe(true);
		expect(
			mixedMarkup.content.querySelectorAll('[data-opaque-boundary-svg-title="nested"]'),
		).toHaveLength(1);
		expect(svgTitle?.namespaceURI).toBe('http://www.w3.org/2000/svg');
		expect(svgTitle?.textContent).toBe('Server warning');

		const direct = ServerRT.renderToString(server.DirectReturnedSvgTitle, {
			svgTitle: 'Direct server warning',
		});
		const directMarkup = document.createElement('template');
		directMarkup.innerHTML = direct.html;
		const directSvg = directMarkup.content.querySelector('#direct-svg-title-boundary');
		const directTitle = directMarkup.content.querySelector(
			'[data-opaque-boundary-svg-title="direct"]',
		);
		expect(directSvg?.contains(directTitle)).toBe(true);
		expect(directTitle?.namespaceURI).toBe('http://www.w3.org/2000/svg');
		expect(directTitle?.textContent).toBe('Direct server warning');

		let spreadReads = 0;
		const templateProps: any = {
			svgTitle: 'Template server warning',
			titleKey: undefined,
			titleRef: null,
			titleClass: 'server-title',
		};
		Object.defineProperty(templateProps, 'titleProps', {
			enumerable: true,
			get() {
				spreadReads++;
				return { key: 'server-spread-key', 'data-template-svg-title': 'server' };
			},
		});
		const template = ServerRT.renderToString(server.TemplateSvgTitle, templateProps);
		const templateMarkup = document.createElement('template');
		templateMarkup.innerHTML = template.html;
		const templateSvg = templateMarkup.content.querySelector('#template-svg-title-boundary');
		const templateTitle = templateMarkup.content.querySelector('[data-template-svg-title]');
		expect(spreadReads).toBe(1);
		expect(templateSvg?.contains(templateTitle)).toBe(true);
		expect(templateTitle?.namespaceURI).toBe('http://www.w3.org/2000/svg');
		expect(templateTitle?.textContent).toBe('Template server warning');

		const html = ServerRT.renderToString(server.TemplateHtmlTitle, {
			documentTitle: 'Opaque HTML server title',
		});
		const htmlMarkup = document.createElement('template');
		htmlMarkup.innerHTML = html.html;
		expect(htmlMarkup.content.querySelector('[data-opaque-boundary-html-title]')?.textContent).toBe(
			'Opaque HTML server title',
		);
		expect(
			htmlMarkup.content
				.querySelector('#template-html-title-boundary')
				?.querySelector('[data-opaque-boundary-html-title]'),
		).toBeNull();

		const directive = ServerRT.renderToString(server.ReturnedDirectiveTitles, {
			documentTitle: 'Directive server dashboard',
			svgTitle: 'Directive server tooltip',
			show: true,
		});
		const directiveMarkup = document.createElement('template');
		directiveMarkup.innerHTML = directive.html;
		const directiveSvg = directiveMarkup.content.querySelector('#directive-svg-title-boundary');
		const directiveSvgTitle = directiveMarkup.content.querySelector('[data-directive-svg-title]');
		expect(
			directiveMarkup.content.querySelector('[data-directive-document-title]')?.textContent,
		).toBe('Directive server dashboard');
		expect(directiveSvg?.contains(directiveSvgTitle)).toBe(true);
		expect(directiveSvgTitle?.namespaceURI).toBe('http://www.w3.org/2000/svg');
	});

	it('hydrates both title destinations in place', () => {
		const props = { documentTitle: 'Hydrated dashboard', svgTitle: 'Hydrated warning' };
		const { html } = ServerRT.renderToString(server.ReturnedMixedTitles, props);
		const serverMarkup = document.createElement('template');
		serverMarkup.innerHTML = html;
		const documentTitle = serverMarkup.content.querySelector(
			'[data-opaque-boundary-document-title]',
		) as HTMLTitleElement;
		moveServerHeadElement(documentTitle);

		const container = document.createElement('div');
		document.body.appendChild(container);
		container.append(serverMarkup.content);
		const section = container.querySelector('#mixed-title-boundaries');
		const svg = container.querySelector('#nested-svg-title-boundary');
		const svgTitle = container.querySelector('[data-opaque-boundary-svg-title="nested"]');

		const root = hydrateRoot(container, ReturnedMixedTitles, props);
		flushSync(() => {});
		expect(document.head.querySelector('[data-opaque-boundary-document-title]')).toBe(
			documentTitle,
		);
		expect(container.querySelector('#mixed-title-boundaries')).toBe(section);
		expect(container.querySelector('#nested-svg-title-boundary')).toBe(svg);
		expect(container.querySelector('[data-opaque-boundary-svg-title="nested"]')).toBe(svgTitle);

		root.render(ReturnedMixedTitles, {
			documentTitle: 'Updated hydrated dashboard',
			svgTitle: 'Updated hydrated warning',
		});
		flushSync(() => {});
		expect(document.head.querySelector('[data-opaque-boundary-document-title]')).toBe(
			documentTitle,
		);
		expect(container.querySelector('[data-opaque-boundary-svg-title="nested"]')).toBe(svgTitle);
		expect(documentTitle.textContent).toBe('Updated hydrated dashboard');
		expect(svgTitle?.textContent).toBe('Updated hydrated warning');

		root.unmount();
		expect(document.head.querySelector('[data-opaque-boundary-document-title]')).toBeNull();
		container.remove();
	});

	it('hydrates a deferred HTML title into the adopted document head', () => {
		const props = { documentTitle: 'Hydrated opaque HTML title' };
		const { html } = ServerRT.renderToString(server.TemplateHtmlTitle, props);
		const serverMarkup = document.createElement('template');
		serverMarkup.innerHTML = html;
		const documentTitle = serverMarkup.content.querySelector(
			'[data-opaque-boundary-html-title]',
		) as HTMLTitleElement;
		moveServerHeadElement(documentTitle);

		const container = document.createElement('div');
		document.body.appendChild(container);
		container.append(serverMarkup.content);
		const section = container.querySelector('#template-html-title-boundary');
		const root = hydrateRoot(container, TemplateHtmlTitle, props);
		flushSync(() => {});

		expect(container.querySelector('#template-html-title-boundary')).toBe(section);
		expect(document.head.querySelector('[data-opaque-boundary-html-title]')).toBe(documentTitle);
		expect(documentTitle.textContent).toBe('Hydrated opaque HTML title');
		expect(container.querySelector('[data-opaque-boundary-html-title]')).toBeNull();

		root.render(TemplateHtmlTitle, { documentTitle: 'Updated hydrated opaque HTML title' });
		flushSync(() => {});
		expect(container.querySelector('#template-html-title-boundary')).toBe(section);
		expect(document.head.querySelector('[data-opaque-boundary-html-title]')).toBe(documentTitle);
		expect(documentTitle.textContent).toBe('Updated hydrated opaque HTML title');

		root.unmount();
		expect(document.head.querySelector('[data-opaque-boundary-html-title]')).toBeNull();
		container.remove();
	});

	it('hydrates directive-forced title destinations in place', () => {
		const props = {
			documentTitle: 'Hydrated directive dashboard',
			svgTitle: 'Hydrated directive tooltip',
			show: true,
		};
		const { html } = ServerRT.renderToString(server.ReturnedDirectiveTitles, props);
		const serverMarkup = document.createElement('template');
		serverMarkup.innerHTML = html;
		const documentTitle = serverMarkup.content.querySelector(
			'[data-directive-document-title]',
		) as HTMLTitleElement;
		moveServerHeadElement(documentTitle);

		const container = document.createElement('div');
		document.body.appendChild(container);
		container.append(serverMarkup.content);
		const outer = container.querySelector('#directive-title-outer');
		const svg = container.querySelector('#directive-svg-title-boundary');
		const svgTitle = container.querySelector('[data-directive-svg-title]');

		const root = hydrateRoot(container, ReturnedDirectiveTitles, props);
		flushSync(() => {});
		expect(document.head.querySelector('[data-directive-document-title]')).toBe(documentTitle);
		expect(container.querySelector('#directive-title-outer')).toBe(outer);
		expect(container.querySelector('#directive-svg-title-boundary')).toBe(svg);
		expect(container.querySelector('[data-directive-svg-title]')).toBe(svgTitle);

		root.render(ReturnedDirectiveTitles, {
			documentTitle: 'Updated hydrated directive dashboard',
			svgTitle: 'Updated hydrated directive tooltip',
			show: true,
		});
		flushSync(() => {});
		expect(document.head.querySelector('[data-directive-document-title]')).toBe(documentTitle);
		expect(container.querySelector('[data-directive-svg-title]')).toBe(svgTitle);
		expect(documentTitle.textContent).toBe('Updated hydrated directive dashboard');
		expect(svgTitle?.textContent).toBe('Updated hydrated directive tooltip');

		root.unmount();
		expect(document.head.querySelector('[data-directive-document-title]')).toBeNull();
		container.remove();
	});
});

describe.each([
	['tsrx', false],
	['tsrx', true],
	['tsx', false],
	['tsx', true],
] as const)('head elements in an expression (.%s, dev: %s)', (extension, dev) => {
	const component = (head: string, body: string, returned = extension === 'tsx') =>
		returned ? `function ${head} { return ${body}; }` : `function ${head} @{ ${body} }`;

	function load(page: string, returned?: boolean) {
		const source = `import { Activity, Fragment } from 'octane';
${component('Frame({ children })', '<section>{children}</section>')}
${component('Icon({ children })', '<svg>{children}</svg>')}
${component('Slot({ value })', '<section>{value}</section>')}
${component('Html({ children })', '<foreignObject><p>{children}</p></foreignObject>')}
export ${component('App({ title })', page, returned)}`;
		const module = (mode: 'client' | 'server') =>
			loadCompiledFixtureSource(source, {
				id: `head-expression.${extension}`,
				mode,
				compileOptions: { dev },
			})['App'];
		return { client: module('client'), server: module('server') };
	}

	const findHeadElements = () =>
		Array.from(document.querySelectorAll('title, meta[name=d], link[rel=next]'));
	const headElements = () =>
		findHeadElements().map((element) => [
			element.parentNode === document.head,
			element.getAttribute('content') ?? element.getAttribute('href') ?? element.textContent,
		]);

	afterEach(() => {
		for (const element of findHeadElements()) element.remove();
	});

	const title = '<title>{title}</title>';
	it.each([
		['&&', `<Frame>{title && ${title}}<p>x</p></Frame>`],
		['a ternary', `<Frame>{title ? ${title} : <i>none</i>}<p>x</p></Frame>`],
		['.map()', `<Frame>{(title ? [title] : []).map((title) => ${title})}<p>x</p></Frame>`],
		[
			'.map() with a block body',
			`<Frame>{(title ? [title] : []).map((title) => { return ${title}; })}<p>x</p></Frame>`,
		],
		['an array', `<Frame>{title ? [${title}] : null}<p>x</p></Frame>`],
		['a component in a prop', `<Slot value={<Frame>{title && ${title}}<p>x</p></Frame>} />`],
		// A directive or code block can be a value too. Its own children are not.
		['&& and an @if', `<Frame>{title && @if (title) { ${title} }}<p>x</p></Frame>`],
		[
			'an @if in an @for',
			`<Frame>{title && @for (const t of [title]; key t) { @if (t) { ${title} } }}<p>x</p></Frame>`,
		],
		[
			'.map() with a @switch',
			`<Frame>{[title].map((t) => @switch (t) { @case '': { <i /> } @default: { ${title} } })}<p>x</p></Frame>`,
		],
		[
			'a ternary with a @try',
			`<Frame>{title ? @try { ${title} } @catch (e) { <i /> } : <i />}<p>x</p></Frame>`,
		],
		[
			'a function with a code block',
			`<Frame>{() => @{ @if (title) { ${title} } }}<p>x</p></Frame>`,
		],
	])('renders and hydrates a title in %s', (_name, page) => {
		const { client, server } = load(page);
		const mounted = mount(client, { title: 'one' });
		expect(headElements()).toEqual([[true, 'one']]);
		mounted.update(client, { title: '' });
		expect(headElements()).toEqual([]);
		mounted.update(client, { title: 'two' });
		expect(headElements()).toEqual([[true, 'two']]);
		mounted.unmount();
		expect(headElements()).toEqual([]);

		expectHydrates(client, server);
	});

	it.each([
		['a <title>', '<title key={title}>{title}</title>'],
		['a <meta>', '<meta key={title} name="d" content={title} />'],
		['a <link>', '<link key={title} rel="next" href={title} />'],
	])('renders and hydrates %s with a key', (_name, element) => {
		const { client, server } = load(`<main>${element}<p>x</p></main>`);
		const mounted = mount(client, { title: 'one' });
		expect(headElements()).toEqual([[true, 'one']]);
		mounted.update(client, { title: 'two' });
		expect(headElements()).toEqual([[true, 'two']]);
		mounted.unmount();
		expect(headElements()).toEqual([]);

		expectHydrates(client, server);
	});

	it('keeps a conditional title in the SVG that a component renders', () => {
		const { client } = load(`<Icon>{title && ${title}}<g /></Icon>`);
		const mounted = mount(client, { title: 'one' });
		expect(mounted.find('svg > title').textContent).toBe('one');
		expect(mounted.find('svg > title').namespaceURI).toBe('http://www.w3.org/2000/svg');
		mounted.unmount();
	});

	function expectInSvg({ client, server }: ReturnType<typeof load>, count: number) {
		const expected = (value: string) =>
			[value, `${value}!`].slice(0, count).map((text) => [false, text, SVG_NAMESPACE]);
		const actual = () =>
			headElements().map((entry, i) => [...entry, findHeadElements()[i].namespaceURI]);

		const mounted = mount(client, { title: 'one' });
		expect(actual()).toEqual(expected('one'));
		mounted.update(client, { title: 'two' });
		expect(actual()).toEqual(expected('two'));
		mounted.unmount();

		const container = document.createElement('div');
		document.body.appendChild(container);
		container.innerHTML = ServerRT.renderToString(server, { title: 'one' }).html;
		const elements = Array.from(container.querySelectorAll('*'));
		const root = hydrateRoot(container, client, { title: 'one' });
		flushSync(() => {});
		expect(Array.from(container.querySelectorAll('*'))).toEqual(elements);
		expect(actual()).toEqual(expected('one'));
		root.unmount();
		container.remove();
	}

	// An svg keeps its own <title>, <meta> and <link>, whoever builds the row.
	it.each([
		['a <title>', '<title key={t}>{t}</title>'],
		['a <Fragment>', '<Fragment key={t}><title>{t}</title><g /></Fragment>'],
		['an <a>', '<a key={t}><title>{t}</title></a>'],
		['a <link>', '<link key={t} rel="next" href={t} />'],
	])('keeps rows of %s in the SVG of the same component', (_name, row) => {
		const list = `{[title, title + '!'].map((t) => ${row})}`;
		expectInSvg(load(`<main><svg>${list}<g /></svg></main>`), 2);
		expectInSvg(load(`<main><svg><g>${list}</g></svg></main>`), 2);
	});

	// Between tags, a directive is plain text in a `.tsx` file.
	if (extension === 'tsrx') {
		it.each([
			['@for', `@for (const t of [title, title + '!']; key t) { <title>{t}</title> }`, 2],
			['@if', `@if (title) { ${title} }`, 1],
			['@else', `@if (!title) { <g /> } @else { ${title} }`, 1],
			['@switch', `@switch (title) { @case '': { <g /> } @default: { ${title} } }`, 1],
			['@try', `@try { ${title} } @catch (e) { <g /> }`, 1],
			['<Activity>', `<Activity mode="visible">${title}</Activity>`, 1],
		])('keeps the title of a returned %s in the SVG', (_name, directive, count) => {
			expectInSvg(load(`<main><svg>${directive}</svg></main>`, true), count);
		});

		it('leaves the namespace to a component between the SVG and a directive', () => {
			const { client } = load(
				`<svg><Html>@if (title) { <a id="link"><title>{title}</title></a> }</Html></svg>`,
				true,
			);
			const mounted = mount(client, { title: 'one' });
			expect(mounted.find('#link').namespaceURI).toBe('http://www.w3.org/1999/xhtml');
			expect(headElements()).toEqual([[true, 'one']]);
			mounted.unmount();
		});
	}

	it.each([
		['a <foreignObject>', `<foreignObject key={t}><title>{t}</title></foreignObject>`],
		['a <div> in it', `<foreignObject key={t}><div><title>{t}</title></div></foreignObject>`],
	])('hoists the title of a row with %s', (_name, row) => {
		const { client } = load(`<svg>{[title].map((t) => ${row})}</svg>`);
		const mounted = mount(client, { title: 'one' });
		expect(headElements()).toEqual([[true, 'one']]);
		mounted.unmount();
	});

	// The text of a formula holds HTML, so only the runtime knows where a row belongs.
	it.each(['b', 'button'])('renders a row of <%s> in the text of a formula', (tag) => {
		const row = `{[title].map((t) => <${tag} key={t} id="row">{t}</${tag}>)}`;
		const { client } = load(`<math><mtext>${row}</mtext></math>`, true);
		const mounted = mount(client, { title: 'one' });
		expect(mounted.find('mtext > #row').namespaceURI).toBe('http://www.w3.org/1999/xhtml');
		mounted.unmount();
	});

	// The HTML parser ends the svg at these tags, so they can't come from an svg template.
	it.each(['div', 'p', 'meta'])('renders a row in an SVG that starts with <%s>', (tag) => {
		const { client } = load(`<svg>{[title].map((t) => <${tag} key={t} id="row" />)}</svg>`);
		const mounted = mount(client, { title: 'one' });
		expect(mounted.find('svg > #row').localName).toBe(tag);
		mounted.unmount();
	});

	// The same deeper in the row. In these three elements HTML is allowed.
	it.each([
		['div in it', '<a key={t} id="row"><div><title>{t}</title></div></a>', 'div > title'],
		['meta in it', '<a key={t} id="row"><meta name="m" content={t} /></a>', 'meta'],
		['font with a color in it', '<a key={t} id="row"><font color="red">{t}</font></a>', 'font'],
		['div in a fragment in it', '<a key={t} id="row"><g /><><div>{t}</div></></a>', 'g + div'],
		['div in a <desc>', '<g key={t} id="row"><desc><div>{t}</div></desc></g>', 'desc > div'],
		['div in HTML', '<g key={t} id="row"><foreignObject><div>{t}</div></foreignObject></g>', 'div'],
	])('renders a row in an SVG with a %s', (_name, row, inside) => {
		const { client } = load(`<svg>{[title].map((t) => ${row})}</svg>`);
		const mounted = mount(client, { title: 'one' });
		expect(mounted.find(`svg > #row ${inside}`)).not.toBe(null);
		expect(headElements().filter(([hoisted]) => hoisted)).toEqual([]);
		mounted.unmount();
	});

	// These are built on their own, so the template of the row has no HTML in it.
	it.each([
		['a <div> with a key', '<div key="html">{t}</div>'],
		['a <Fragment> with a key', '<Fragment key="html"><div>{t}</div></Fragment>'],
		['a list in a <p>', '<p><ul><li>{t}</li></ul></p>'],
	])('keeps a row in an SVG with %s', (_name, content) => {
		const row = `<a key={t} id="row"><circle r="4" />${content}</a>`;
		const { client } = load(`<svg>{[title].map((t) => ${row})}</svg>`);
		const mounted = mount(client, { title: 'one' });
		expect(mounted.find('svg > #row').namespaceURI).toBe(SVG_NAMESPACE);
		expect(mounted.find('#row > circle').namespaceURI).toBe(SVG_NAMESPACE);
		expect(mounted.find('#row').textContent).toBe('one');
		mounted.unmount();
	});

	// The HTML parser would take these apart, so the compiler builds them one by one.
	describe.each([
		['a list in a <p>', '<p><ul><li>{t}</li></ul></p>', 'p > ul > li'],
		['a <div> in a <p>', '<p><div>{t}</div></p>', 'p > div'],
		['a table without a <tbody>', '<table><tr><td>{t}</td></tr></table>', 'table > tr > td'],
		['a button in a button', '<div><button><button>{t}</button></button></div>', 'button > button'],
		['a <div> in a <Fragment>', '<Fragment><div>{t}</div></Fragment>', 'div'],
	])('a row in an SVG with %s', (_name, content, inside) => {
		const row = `<a key={t} id="row">${content}</a>`;
		const shown = `@if (title) { ${row.replace(' key={t}', '').replace('{t}', '{title}')} }`;
		it.each([
			['a list', `{[title].map((t) => ${row})}`, undefined],
			// Between tags, a directive is plain text in a `.tsx` file.
			...(extension === 'tsrx'
				? ([
						['a returned @for', `@for (const t of [title]; key t) { ${row} }`, true],
						['a returned @if', shown, true],
						['@if', shown, false],
					] as const)
				: []),
		])('renders in %s', (_place, list, returned) => {
			const { client } = load(`<svg>${list}</svg>`, returned);
			const mounted = mount(client, { title: 'one' });
			expect(mounted.find(`svg > #row ${inside}`).textContent).toBe('one');
			mounted.update(client, { title: 'two' });
			expect(mounted.find(`svg > #row ${inside}`).textContent).toBe('two');
			expect(mounted.find('svg').textContent).toBe('two');
			mounted.unmount();
		});
	});

	// The parser keeps a <font> in the svg if it sees no color, face or size.
	it.each([
		['no attribute', '<a key={t} id="row"><font>{t}</font></a>'],
		['another attribute', '<a key={t} id="row"><font class="big">{t}</font></a>'],
		['a color that is set later', '<a key={t} id="row"><font color={t}>{t}</font></a>'],
		[
			'a color after a spread',
			'<a key={t} id="row"><font {...{ id: t }} color="red">{t}</font></a>',
		],
	])('keeps a row in an SVG with a <font> with %s', (_name, row) => {
		const { client } = load(`<svg>{[title].map((t) => ${row})}</svg>`);
		const mounted = mount(client, { title: 'one' });
		expect(mounted.find('svg > #row').namespaceURI).toBe('http://www.w3.org/2000/svg');
		expect(mounted.find('#row > font').namespaceURI).toBe('http://www.w3.org/2000/svg');
		mounted.unmount();
	});

	function expectHydrates(client: any, server: any) {
		const container = document.createElement('div');
		document.body.appendChild(container);
		container.innerHTML = ServerRT.renderToString(server, { title: 'one' }).html;
		const headElement = container.querySelector('title, meta, link')!;
		moveServerHeadElement(headElement);
		const elements = Array.from(container.querySelectorAll('*'));
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		const recoverable: unknown[] = [];
		const root = hydrateRoot(
			container,
			client,
			{ title: 'one' },
			{ onRecoverableError: (error) => recoverable.push(error) },
		);
		flushSync(() => {});
		expect(recoverable).toEqual([]);
		expect(errors.mock.calls).toEqual([]);
		errors.mockRestore();
		expect(Array.from(container.querySelectorAll('*'))).toEqual(elements);
		expect(findHeadElements()).toEqual([headElement]);
		root.render(client, { title: 'two' });
		flushSync(() => {});
		expect(headElements()).toEqual([[true, 'two']]);
		root.unmount();
		expect(headElements()).toEqual([]);
		container.remove();
	}
});
