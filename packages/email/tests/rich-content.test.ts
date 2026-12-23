import { describe, expect, it } from 'vitest';
import { Markdown, render } from '../src/index.ts';
import { renderMarkdown } from '../src/markdown.ts';
import {
	CodeBlockEmail,
	InvalidCodeBlockEmail,
	MarkdownEmail,
} from './_fixtures/rich-content.tsrx';

describe('rich email content', () => {
	it('renders styled Markdown through the public API', async () => {
		const html = await render(MarkdownEmail);

		expect(html).toContain('<div data-id="react-email-markdown">');
		expect(html).toContain(
			'<h1 style="font-weight:500;padding-top:20px;font-size:2.5rem">Hello</h1>',
		);
		expect(html).toContain('<p style="color:#123456">This is <strong');
		expect(html).toContain('href="https://octanejs.dev" target="_blank"');
		expect(html).toContain('<ul>');
		expect(html).toContain('<li>First</li>');
	});

	// Per packages/react-email/src/components/markdown/markdown.spec.tsx:190 (resend/react-email#3809)
	it('renders nested lists in the correct format for browsers', async () => {
		const html = await render(Markdown, {
			children: `- parent list item
    - nested list item 1
    - nested list item 2
- another parent item
    1. nested ordered item 1
    2. nested ordered item 2`,
		});

		// OCTANE DIVERGENCE: react-email 6.9.2 wraps the text of a tight parent item in <p>.
		// Octane keeps it bare, as react-email does from 6.11.9.
		expect(html).toContain(
			`<ul>
<li>parent list item<ul>
<li>nested list item 1</li>
<li>nested list item 2</li>
</ul>
</li>
<li>another parent item<ol>
<li>nested ordered item 1</li>
<li>nested ordered item 2</li>
</ol>
</li>
</ul>`,
		);
	});

	const h2 = '<h2 style="font-weight:500;padding-top:20px;font-size:2rem">Heading</h2>';
	const code =
		'<pre style="color:#212529;font-size:87.5%;display:block;background: #f8f8f8;font-family:SFMono-Regular,Menlo,Monaco,Consolas,monospace;padding-top:10px;padding-right:10px;padding-left:10px;padding-bottom:1px;margin-bottom:20px;word-wrap:break-word"><code>code\n</code></pre>';

	// The first four are per packages/react-email/src/components/markdown/markdown.spec.tsx:220-272
	// (resend/react-email#3809).
	it.each([
		[
			'a tight list followed by a heading and paragraph',
			'- Hello\n ## Heading\n body\n',
			`<ul>\n<li>Hello</li>\n</ul>\n${h2}<p> body</p>`,
		],
		[
			'a heading that starts a tight list item',
			'- ## Heading\n body\n',
			`<ul>\n<li>${h2}</li>\n</ul>\n<p> body</p>`,
		],
		[
			'a tight list followed by a code block',
			'- item\n ```\n code\n ```\n',
			`<ul>\n<li>item</li>\n</ul>\n${code}`,
		],
		[
			'a code block nested inside a tight list item',
			'- item\n  ```\n  code\n  ```\n',
			`<ul>\n<li>item${code}\n</li>\n</ul>`,
		],
		[
			'a heading nested inside a tight list item',
			'- item\n  ## Heading\n',
			`<ul>\n<li>item${h2}</li>\n</ul>`,
		],
		[
			'a rule nested inside a tight list item',
			'- item\n  ***\n',
			'<ul>\n<li>item<hr />\n</li>\n</ul>',
		],
		[
			'a table nested inside a tight list item',
			'- item\n  | a |\n  | - |\n  | b |\n',
			'<ul>\n<li>item<table role="presentation">\n<thead>\n<tr>\n<th>a</th>\n</tr>\n</thead>\n<tbody><tr>\n<td>b</td>\n</tr>\n</tbody></table>\n</li>\n</ul>',
		],
		[
			'a blockquote nested inside a tight list item',
			'- item\n  > quote\n',
			'<ul>\n<li>item<blockquote style="background:#f9f9f9;border-left:10px solid #ccc;margin:1.5em 10px;padding:1em 10px">\n<p>quote</p>\n</blockquote>\n</li>\n</ul>',
		],
	])('renders %s', async (_name, source, expected) => {
		expect(await render(Markdown, { children: source })).toContain(expected);
	});

	it('escapes HTML inside markdown code fences and spans', () => {
		const html = renderMarkdown(
			'Use `<script>alert(1)</script>` and:\n\n```js\n<img src=x>\n```\n',
		);
		expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
		expect(html).toContain('&lt;img src=x&gt;');
		expect(html).not.toContain('<script>alert(1)</script>');
		expect(html).not.toContain('<img src=x>');
	});

	it('escapes Markdown link and image attributes', () => {
		const html = renderMarkdown(
			`[Terms](https://example.com/?a=1&copy=2 'Say <hello> & "goodbye"')\n\n![A&B <C> 'D'](https://example.com/image?a=1&copy=2 'Title <x> & "y"')`,
		);

		expect(html).toContain(
			'href="https://example.com/?a=1&amp;copy=2" target="_blank" title="Say &lt;hello&gt; &amp; &quot;goodbye&quot;"',
		);
		expect(html).toContain(
			'src="https://example.com/image?a=1&amp;copy=2" alt="A&amp;B &lt;C&gt; &#39;D&#39;" title="Title &lt;x&gt; &amp; &quot;y&quot;"',
		);
	});

	it('renders syntax-highlighted code with optional line numbers', async () => {
		const html = await render(CodeBlockEmail);

		expect(html).toContain('<pre style="');
		expect(html).toContain('background:#1e1e1e');
		expect(html).toContain('>1</span>');
		expect(html).toContain('>2</span>');
		expect(html).toContain('color:#569cd6');
		expect(html).toContain('const');
		expect(html).toContain('answer');
	});

	it('rejects Prism languages that are not available', async () => {
		await expect(render(InvalidCodeBlockEmail)).rejects.toThrow(
			'CodeBlock: There is no language defined on Prism called not-a-language',
		);
	});
});
