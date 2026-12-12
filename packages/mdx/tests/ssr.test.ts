/**
 * SSR — an MDX document compiled with `mode: 'server'` renders through
 * `octane/server`'s renderToString. The server-compiled module is evaluated
 * with the server runtime injected (same eval trick as
 * packages/octane/tests/hydration/hydration.test.ts); its provider import is
 * the REAL `@octanejs/mdx/server` (the server-mode `providerImportSource`
 * default), so provider semantics run the real code path.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as ServerRT from 'octane/server';
// @ts-expect-error The shared fixture loader compiles the provider graph for SSR.
import * as ServerProvider from './_fixtures/provider-server.ts?octane-ssr';
import { compileMdxSync } from '@octanejs/mdx/compile';
import type { MDXComponents } from '@octanejs/mdx';
import { evalModuleCode } from './_helpers';

const FIXTURES = join(process.cwd(), 'packages/mdx/tests/_fixtures');

// Evaluate a server-compiled MDX module. Imports are rewritten to injected
// bindings: `octane/server` → the real server runtime, `@octanejs/mdx/server`
// → the real server provider layer.
function serverModule(name: string): Record<string, any> {
	const file = join(FIXTURES, name);
	const { code } = compileMdxSync(readFileSync(file, 'utf8'), file, { mode: 'server' });
	return evalModuleCode(code, {
		'octane/server': ServerRT,
		'@octanejs/mdx/server': ServerProvider,
	});
}

// Hydration block markers aside, the payload is plain HTML.
function stripMarkers(html: string): string {
	return html.replace(/<!--[^>]*-->/g, '');
}

describe('SSR', () => {
	it.each(['h1', 'Widget', 'wrapper'])('Strong rejects a string override for %s', (name) => {
		const { code } = compileMdxSync('# Heading\n\n<Widget />', '/docs/overrides.mdx', {
			mode: 'server',
			strong: true,
		});
		const Doc = evalModuleCode(code, {
			'octane/server': ServerRT,
			'@octanejs/mdx/server': ServerProvider,
		}).default;
		expect(() =>
			ServerRT.renderToString(Doc, {
				components: { Widget: ServerRT.tag`span`, [name]: 'script' },
			}),
		).toThrow(/string JSX tags/);
	});

	it.each([undefined, ['h1'], []])(
		'preserves server mapping precedence with overridable tags %j',
		(overridableTags) => {
			const { code } = compileMdxSync(
				'# Heading\n\nA *word*.\n\n<h1>Literal</h1>\n\n<Widget>Named</Widget>',
				'/docs/overrides.mdx',
				{ mode: 'server', strong: true, overridableTags },
			);
			const Doc = evalModuleCode(code, {
				'octane/server': ServerRT,
				'@octanejs/mdx/server': ServerProvider,
			}).default;
			const { html } = ServerRT.renderToString(ServerProvider.MDXProvider as any, {
				components: { h1: 'h2', em: 'i', Widget: 'strong', wrapper: 'section' },
				children: ServerRT.createElement(Doc, {
					components: {
						h1: ServerRT.tag`h3`,
						em: ServerRT.tag`b`,
						Widget: ServerRT.tag`small`,
						wrapper: (props: { children?: unknown }) =>
							ServerRT.createElement('main', null, props.children),
					},
				}),
			});
			const flat = stripMarkers(html);
			expect(flat).toContain(
				overridableTags?.length === 0 ? '<h1>Heading</h1>' : '<h3>Heading</h3>',
			);
			expect(flat).toContain(overridableTags === undefined ? '<b>word</b>' : '<em>word</em>');
			expect(flat).toContain('<h1>Literal</h1>');
			expect(flat).toContain('<small>Named</small>');
			expect(flat).toContain('<main>');
			expect(flat).not.toContain('<section>');
		},
	);

	it('renderToString renders a markdown document', () => {
		const mod = serverModule('basic.mdx');
		const { html } = ServerRT.renderToString(mod.default, {});
		const flat = stripMarkers(html);
		expect(flat).toContain('<h1>Hello, MDX</h1>');
		expect(flat).toContain('<em>emphasis</em>');
		expect(flat).toContain('<li>one</li>');
		expect(flat).toContain('<code class="language-js">const x = 1;\n</code>');
	});

	it('the components prop applies on the server', () => {
		const mod = serverModule('basic.mdx');
		const { html } = ServerRT.renderToString(mod.default, {
			components: { h1: 'h2', em: 'i' },
		});
		const flat = stripMarkers(html);
		expect(flat).toContain('<h2>Hello, MDX</h2>');
		expect(flat).not.toContain('<h1>');
		expect(flat).toContain('<i>emphasis</i>');
	});

	// The server provider layer (@octanejs/mdx/server): octane/server context
	// threads the mapping to every document within one renderToString pass.
	it('MDXProvider provides the mapping across a server render pass', () => {
		const mod = serverModule('basic.mdx');
		const { html } = ServerRT.renderToString(ServerProvider.MDXProvider as any, {
			components: { h1: 'h2', em: 'i' },
			children: ServerRT.createElement(mod.default as any, {}),
		});
		const flat = stripMarkers(html);
		expect(flat).toContain('<h2>Hello, MDX</h2>');
		expect(flat).not.toContain('<h1>');
		expect(flat).toContain('<i>emphasis</i>');
	});

	// Per @mdx-js/react semantics (mirrored from the client layer): the
	// components PROP merges OVER the provider context.
	it('the components prop merges over the server provider mapping', () => {
		const mod = serverModule('basic.mdx');
		const { html } = ServerRT.renderToString(ServerProvider.MDXProvider as any, {
			components: { h1: 'h2', em: 'i' },
			children: ServerRT.createElement(mod.default as any, { components: { h1: 'h3' } }),
		});
		const flat = stripMarkers(html);
		expect(flat).toContain('<h3>Hello, MDX</h3>'); // prop wins
		expect(flat).toContain('<i>emphasis</i>'); // context still applies
	});

	it.each([
		{
			name: 'merges an object over the parent',
			components: { h1: 'h3' },
			disableParentContext: false,
			emphasis: 'i',
		},
		{
			name: 'replaces the parent with a function result',
			components: (inherited: MDXComponents) => {
				expect(inherited).toEqual({ h1: 'h2', em: 'i' });
				return { h1: 'h3' };
			},
			disableParentContext: false,
			emphasis: 'em',
		},
		{
			name: 'ignores the parent when disabled',
			components: { h1: 'h3' },
			disableParentContext: true,
			emphasis: 'em',
		},
		{
			name: 'passes an empty mapping to a function when disabled',
			components: (inherited: MDXComponents) => {
				expect(inherited).toEqual({});
				return { h1: 'h3' };
			},
			disableParentContext: true,
			emphasis: 'em',
		},
	])('nested MDXProvider $name', ({ components, disableParentContext, emphasis }) => {
		const mod = serverModule('basic.mdx');
		const { html } = ServerRT.renderToString(ServerProvider.MDXProvider as any, {
			components: { h1: 'h2', em: 'i' },
			children: ServerRT.createElement(ServerProvider.MDXProvider as any, {
				components,
				disableParentContext,
				children: ServerRT.createElement(mod.default as any, {}),
			}),
		});
		const flat = stripMarkers(html);
		expect(flat).toContain('<h3>Hello, MDX</h3>');
		expect(flat).toContain(`<${emphasis}>emphasis</${emphasis}>`);

		// A later render outside a provider must not inherit this render's mapping.
		const withoutProvider = stripMarkers(ServerRT.renderToString(mod.default, {}).html);
		expect(withoutProvider).toContain('<h1>Hello, MDX</h1>');
		expect(withoutProvider).toContain('<em>emphasis</em>');
	});

	// The provider route and the prop route produce the SAME payload — the
	// supported-everywhere fallback (`components` as a prop) is not a downgrade.
	it('provider mapping and prop mapping serialize identical payloads', () => {
		const mod = serverModule('basic.mdx');
		const components = { h1: 'h2', em: 'i' };
		const viaProp = ServerRT.renderToString(mod.default, { components });
		const viaProvider = ServerRT.renderToString(ServerProvider.MDXProvider as any, {
			components,
			children: ServerRT.createElement(mod.default as any, {}),
		});
		expect(stripMarkers(viaProvider.html)).toBe(stripMarkers(viaProp.html));
	});

	it('frontmatter exports and expressions work server-side', () => {
		const mod = serverModule('frontmatter.mdx');
		expect(mod.frontmatter).toEqual({ title: 'Doc Title', tags: ['octane', 'mdx'] });
		const { html } = ServerRT.renderToString(mod.default, {});
		const flat = stripMarkers(html);
		expect(flat).toContain('<h1>Doc Title</h1>');
		expect(flat).toContain('Tagged 2 ways.');
	});
});
