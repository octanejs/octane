import { describe, expect, it, vi } from 'vitest';
import * as ServerRuntime from 'octane/server';
import { createElement, flushSync, hydrateRoot } from '../src/index.js';
import { loadServerFixture } from './_server-fixture.js';
import { collectPipeableStream } from './_server-stream.js';
import * as client from './_fixtures/style-text.tsrx';

const FIXTURE = 'packages/octane/tests/_fixtures/style-text.tsrx';
const server = loadServerFixture(FIXTURE);
const IMAGE_BREAKOUT = '<img src=x onerror=1>';
const RANGE_AND_NESTING = '.card{&:hover{color:red}}@media (width < 600px){.card{color:blue}}';

function parseFragment(html: string): DocumentFragment {
	const template = document.createElement('template');
	template.innerHTML = html;
	return template.content;
}

function hydrateWithoutWarnings(
	component: any,
	props: any,
	html: string,
	markupSelector: string,
): void {
	const container = document.createElement('div');
	container.innerHTML = html;
	document.body.appendChild(container);
	const serverNode = container.querySelector(markupSelector);
	const warning = vi.spyOn(console, 'error').mockImplementation(() => {});
	const root = hydrateRoot(container, component, props);
	try {
		flushSync(() => {});
		expect(container.querySelector(markupSelector)).toBe(serverNode);
		expect(warning).not.toHaveBeenCalled();
	} finally {
		root.unmount();
		warning.mockRestore();
		container.remove();
	}
}

describe('<style> text', () => {
	it('writes nesting first and keeps a spaced range query readable in server output', async () => {
		for (const component of [server['ServerRenderedStyle'], server['ChildrenPropStyle']]) {
			const props = { source: RANGE_AND_NESTING };
			const buffered = ServerRuntime.renderToString(component, props);
			const markup = ServerRuntime.renderToStaticMarkup(component, props);
			const streamed = await collectPipeableStream(component, props);
			expect(streamed.errors).toEqual([]);
			for (const html of [buffered.html, markup.html, streamed.html]) {
				const fragment = parseFragment(html);
				expect(fragment.querySelectorAll('style')).toHaveLength(1);
				expect(fragment.querySelector('style')?.textContent).toBe(RANGE_AND_NESTING);
			}
		}

		const props = { source: RANGE_AND_NESTING };
		hydrateWithoutWarnings(
			client.ServerRenderedStyle,
			props,
			ServerRuntime.renderToString(server['ServerRenderedStyle'], props).html,
			'style',
		);
	});

	it('keeps a minified range query readable in a scoped sheet', async () => {
		const rendered = ServerRuntime.renderToString(server['ScopedRangeStyle']);
		const staticRendered = ServerRuntime.renderToStaticMarkup(server['ScopedRangeStyle']);
		const streamed = await collectPipeableStream(server['ScopedRangeStyle']);
		expect(streamed.errors).toEqual([]);
		const streamedCss = [...parseFragment(streamed.html).querySelectorAll('style[data-octane]')]
			.map((style) => style.textContent)
			.join('\n');
		for (const css of [rendered.css, staticRendered.css, streamedCss]) {
			expect(css).toMatch(/@media \(400px\s*<\s*width\)/);
			expect(css).not.toContain('400px\\3c width');
		}
	});

	it('keeps escaped selector bytes in a run-time style element', async () => {
		const css = '.\\<md\\:flex{display:flex}';
		const descriptor = () => ServerRuntime.createElement('style', null, css);
		const streamed = await collectPipeableStream(descriptor);
		expect(streamed.errors).toEqual([]);
		const html = ServerRuntime.renderToString(descriptor).html;
		for (const output of [html, streamed.html]) {
			const styles = parseFragment(output).querySelectorAll('style');
			expect(styles).toHaveLength(1);
			expect(styles[0].textContent).toBe(css);
		}
		hydrateWithoutWarnings(() => createElement('style', null, css), undefined, html, 'style');
	});

	it('keeps an already escaped < one CSS escape in compiled style text', () => {
		for (const [source, expected] of [
			['.\\<md\\:flex{display:flex}', '.\\3c md\\:flex{display:flex}'],
			['.a{content:"\\\\<md"}', '.a{content:"\\\\\\3c md"}'],
		]) {
			const { html } = ServerRuntime.renderToString(server['ServerRenderedStyle'], { source });
			expect(parseFragment(html).querySelector('style')?.textContent).toBe(expected);
		}
	});

	it('keeps static nesting readable and writes tag-like static text as a CSS escape', () => {
		const nesting = ServerRuntime.renderToString(server['StaticNestingStyle']).html;
		expect(parseFragment(nesting).querySelector('style')?.textContent).toBe(
			'.card{&:hover{color:red}}',
		);

		const boundary = ServerRuntime.renderToString(server['StaticBoundaryStyle']).html;
		const style = parseFragment(boundary).querySelector('style');
		expect(parseFragment(boundary).querySelector('b')).toBeNull();
		expect(style?.textContent).toBe('.card{content:"\\3c b>&"}');
	});

	it('keeps component style text inside svg as text instead of markup', () => {
		const props = { source: IMAGE_BREAKOUT };
		const { html } = ServerRuntime.renderToString(server['SvgStyleComponent'], props);
		expect(html).toContain('&lt;img src=x onerror=1&gt;');
		const fragment = parseFragment(html);
		expect(fragment.querySelector('img')).toBeNull();
		expect(fragment.querySelector('style')?.textContent).toBe(IMAGE_BREAKOUT);
		hydrateWithoutWarnings(client.SvgStyleComponent, props, html, 'style');
	});

	it('cannot join adjacent pieces into a style end tag in static markup', () => {
		const props = { first: '</s', second: 'ty', third: `le>${IMAGE_BREAKOUT}` };
		const { html } = ServerRuntime.renderToStaticMarkup(server['SplitStyle'], props);
		expect(html).not.toContain('<img');
		const fragment = parseFragment(html);
		expect(fragment.querySelector('img')).toBeNull();
		expect(fragment.querySelector('style')?.textContent).toBe(
			'\\3c /style>\\3c img src=x onerror=1>',
		);
	});

	it('keeps a style component inside noscript inert when scripting is enabled', () => {
		const source = `</noscript>${IMAGE_BREAKOUT}`;
		const { html } = ServerRuntime.renderToStaticMarkup(server['NoscriptStyleComponent'], {
			source,
		});
		expect(html).not.toContain('<img');
		expect(html.match(/<\/noscript/g)).toHaveLength(1);
		expect(parseFragment(html).querySelector('img')).toBeNull();
	});

	it('keeps head assembly outside a style component when the css names the head end tag', () => {
		const source = '</head><script>alert(1)</script>';
		const { html } = ServerRuntime.renderToString(server['HeadStyleComponent'], { source });
		expect(html).not.toContain('<script>alert(1)</script>');
		expect(html).toContain('\\3c /head>\\3c script>');
		const parsed = new DOMParser().parseFromString(html, 'text/html');
		expect(parsed.querySelector('style title')).toBeNull();
		expect(parsed.querySelector('head > title')?.textContent).toBe('kept outside the stylesheet');
	});
});
