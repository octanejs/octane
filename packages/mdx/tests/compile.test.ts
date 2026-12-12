/**
 * Pipeline-shape tests for `@octanejs/mdx/compile` — the source-to-source
 * contract: @mdx-js/mdx (jsx: true) → recmaOctaneAdapter → octane/compiler.
 */
import { describe, it, expect } from 'vitest';
import * as Octane from 'octane';
import * as Provider from '@octanejs/mdx';
import { render, cleanup } from '@octanejs/testing-library';
import { compileMdx, compileMdxSync, defaultRemarkPlugins } from '@octanejs/mdx/compile';
import { evalModuleCode } from './_helpers';

type TreeNode = Record<string, unknown>;

function walkTree(tree: unknown, callback: (node: TreeNode) => void): void {
	const seen = new WeakSet<object>();
	function visit(value: unknown): void {
		if (value === null || typeof value !== 'object' || seen.has(value)) return;
		seen.add(value);
		const node = value as TreeNode;
		callback(node);
		for (const [key, child] of Object.entries(node)) {
			if (key === 'position' || key === 'loc' || key === 'range') continue;
			if (Array.isArray(child)) child.forEach(visit);
			else visit(child);
		}
	}
	visit(tree);
}

function stripTreeSourceLocations() {
	return (tree: unknown) =>
		walkTree(tree, (node) => {
			delete node.position;
			delete node.loc;
			delete node.start;
			delete node.end;
			delete node.range;
		});
}

function copyLaterOnChangeOntoFirstInput(copy: 'shallow' | 'shared') {
	return (tree: unknown) => {
		const inputs: TreeNode[] = [];
		walkTree(tree, (node) => {
			if (
				node.type === 'JSXOpeningElement' &&
				(node.name as { type?: string; name?: string } | undefined)?.type === 'JSXIdentifier' &&
				(node.name as { name?: string }).name === 'input' &&
				Array.isArray(node.attributes)
			) {
				inputs.push(node);
			}
		});
		const sourceAttribute = (inputs[1]?.attributes as unknown[] | undefined)?.find(
			(attribute) => (attribute as { name?: { name?: string } }).name?.name === 'onChange',
		) as TreeNode | undefined;
		if (sourceAttribute && Array.isArray(inputs[0]?.attributes)) {
			inputs[0].attributes.push(copy === 'shallow' ? { ...sourceAttribute } : sourceAttribute);
		}
	};
}

function renameFieldToInput() {
	return (tree: unknown) =>
		walkTree(tree, (node) => {
			if (
				node.type === 'JSXOpeningElement' &&
				(node.name as { type?: string; name?: string } | undefined)?.type === 'JSXIdentifier' &&
				(node.name as { name?: string }).name === 'Field'
			) {
				(node.name as { name: string }).name = 'input';
			}
		});
}

function registerLateFieldRename(this: { use(plugin: typeof renameFieldToInput): void }) {
	this.use(renameFieldToInput);
}

function removeOnInputFromInput() {
	return (tree: unknown) =>
		walkTree(tree, (node) => {
			if (
				node.type === 'JSXOpeningElement' &&
				(node.name as { name?: string } | undefined)?.name === 'input' &&
				Array.isArray(node.attributes)
			) {
				node.attributes = node.attributes.filter(
					(attribute) => (attribute as { name?: { name?: string } }).name?.name !== 'onInput',
				);
			}
		});
}

function moveInputFromSvgToDiv() {
	return (tree: unknown) => {
		let svg: TreeNode | undefined;
		let div: TreeNode | undefined;
		walkTree(tree, (node) => {
			if (node.type !== 'JSXElement') return;
			const name = (node.openingElement as { name?: { name?: string } } | undefined)?.name?.name;
			if (name === 'svg') svg = node;
			if (name === 'div') div = node;
		});
		if (!Array.isArray(svg?.children) || !Array.isArray(div?.children)) return;
		const inputIndex = svg.children.findIndex(
			(child) =>
				(child as { openingElement?: { name?: { name?: string } } }).openingElement?.name?.name ===
				'input',
		);
		if (inputIndex === -1) return;
		const [input] = svg.children.splice(inputIndex, 1);
		div.children.push(input);
	};
}

describe('compileMdxSync', () => {
	it.each([false, true, 'h1', [null], ['Heading']])(
		'rejects an invalid generated host list %j',
		(overridableTags) => {
			expect(() =>
				compileMdxSync('# Heading', '/docs/options.mdx', {
					// @ts-expect-error Exercise untyped JavaScript callers of the compiler.
					overridableTags,
				}),
			).toThrow('overridableTags must be an array of host tag names.');
		},
	);

	it.each([undefined, ['custom-note'], []])(
		'supports generated custom hosts with overridable tags %j',
		(overridableTags) => {
			const { code } = compileMdxSync('Note', '/docs/custom.mdx', {
				strong: true,
				overridableTags,
				rehypePlugins: [
					() => (tree: unknown) =>
						walkTree(tree, (node) => {
							if (node.type === 'element' && node.tagName === 'p') node.tagName = 'custom-note';
						}),
				],
			});
			const Doc = evalModuleCode(code, { octane: Octane, '@octanejs/mdx': Provider }).default;
			try {
				const { container } = render(Doc, {
					props: { components: { 'custom-note': Octane.tag`aside` } },
				});
				expect(
					container.querySelector(overridableTags?.length === 0 ? 'custom-note' : 'aside')
						?.textContent,
				).toBe('Note');
			} finally {
				cleanup();
			}
		},
	);

	it('emits a compiled octane CLIENT module (no JSX, no MDX runtime)', () => {
		const { code } = compileMdxSync('# hi\n\nsome *text*\n', '/docs/doc.mdx');
		expect(code).toContain("from 'octane/internal/client'");
		expect(code).not.toContain('@mdx-js');
		// The JSX was fully lowered by octane's compiler.
		expect(code).not.toMatch(/<_components/);
		expect(code).toContain('export default');
	});

	it('renders the MDX body with and without a layout', () => {
		const { code } = compileMdxSync('# hi\n', '/docs/doc.mdx');
		const mod = evalModuleCode(code, { octane: Octane, '@octanejs/mdx': Provider });
		function Layout(props: { children?: Octane.OctaneNode }) {
			return Octane.createElement('main', null, props.children);
		}
		for (const wrapped of [false, true]) {
			try {
				const { container } = render(mod.default, {
					props: { components: wrapped ? { wrapper: Layout } : {} },
				});
				const heading = container.querySelector('h1');
				expect(heading?.textContent).toBe('hi');
				expect(container.querySelector('main') !== null).toBe(wrapped);
				expect(heading?.parentElement).toBe(wrapped ? container.querySelector('main') : container);
			} finally {
				cleanup();
			}
		}
	});

	it('adds document-level profiling only to client output', () => {
		const { code } = compileMdxSync('# hi\n', '/docs/doc.mdx', {
			hmr: true,
			profile: true,
		});
		const hmrWrapper = code.lastIndexOf('MDXContent =');
		const documentIdentity = code.lastIndexOf('/docs/doc.mdx#MDXContent@1:0');

		expect(hmrWrapper).toBeGreaterThan(-1);
		expect(documentIdentity).toBeGreaterThan(hmrWrapper);
		expect(code).toContain("from 'octane/profiling'");

		const server = compileMdxSync('# hi\n', '/docs/doc.mdx', {
			mode: 'server',
			profile: true,
		});
		expect(server.code).not.toContain('octane/profiling');
		expect(server.code).not.toContain('/docs/doc.mdx#MDXContent@1:0');
	});

	it('keeps explicit profile:false output and maps byte-identical', () => {
		const normal = compileMdxSync('# hi\n', '/docs/doc.mdx');
		const explicitOff = compileMdxSync('# hi\n', '/docs/doc.mdx', { profile: false });
		expect(explicitOff).toEqual(normal);
	});

	it('emits SERVER codegen with mode: server', () => {
		const { code } = compileMdxSync('# hi\n', '/docs/doc.mdx', { mode: 'server' });
		expect(code).toContain("from 'octane/internal/server'");
	});

	it('wires providerImportSource to @octanejs/mdx by default; null disables it', () => {
		const { code } = compileMdxSync('# hi\n', '/docs/doc.mdx');
		expect(code).toContain('@octanejs/mdx');
		const { code: bare } = compileMdxSync('# hi\n', '/docs/doc.mdx', {
			providerImportSource: null,
		});
		expect(bare).not.toContain('@octanejs/mdx');
	});

	it('applies Strong diagnostics at the authored location when enabled', () => {
		const source =
			'import {createElement} from "octane";\n\nexport const element = createElement("span");\n\n# Title';
		expect(compileMdxSync(source, '/docs/strong.mdx').diagnostics).toEqual([]);
		let diagnostic: any;
		try {
			compileMdxSync(source, '/docs/strong.mdx', { strong: true });
		} catch (error) {
			diagnostic = error;
		}
		expect(diagnostic).toMatchObject({
			code: 'OCTANE_STRONG_ELEMENT_API',
			filename: '/docs/strong.mdx',
			loc: { line: 1, column: 8 },
			pos: source.indexOf('createElement'),
		});
	});

	it.each(['', 'export const title = "Empty";'])(
		'renders an empty document containing %j',
		(source) => {
			const { code } = compileMdxSync(source, '/docs/empty.mdx', {
				strong: true,
				overridableTags: [],
			});
			const mod = evalModuleCode(code, { octane: Octane, '@octanejs/mdx': Provider });
			try {
				const { container } = render(mod.default);
				expect(container.textContent).toBe('');
				if (source) expect(mod.title).toBe('Empty');
			} finally {
				cleanup();
			}
		},
	);

	it('detects plain-markdown format from the .md extension', () => {
		// `{x}` / `<Foo/>` are literal text in md format — as source they would be
		// an expression + a JSX tag and compile very differently (or throw for the
		// undefined `x`).
		const { code } = compileMdxSync('*hi* `{x}` and text {x}\n', '/docs/doc.md');
		expect(code).toContain('{x}');
	});

	it('exposes the default remark plugin set for extension', () => {
		expect(defaultRemarkPlugins).toHaveLength(3);
	});

	it.each([undefined, []])(
		'returns native-event warnings at the authored MDX JSX range with overridable tags %j',
		(overridableTags) => {
			const source = '# Form\n\n<input onChangeCapture={() => {}} />\n';
			const result = compileMdxSync(source, '/docs/form.mdx', { overridableTags });
			expect(result.diagnostics).toHaveLength(1);
			expect(result.diagnostics[0]).toMatchObject({
				code: 'OCTANE_NATIVE_TEXT_ONCHANGE',
				severity: 'warning',
				filename: '/docs/form.mdx',
				start: {
					offset: source.indexOf('onChangeCapture'),
					line: 3,
					column: 7,
				},
				suggestions: [
					{
						attribute: 'onInputCapture',
						start: { offset: source.indexOf('onChangeCapture'), line: 3, column: 7 },
					},
				],
			});
			expect(result.diagnostics[0].end.offset).toBe(
				source.indexOf('onChangeCapture') + 'onChangeCapture'.length,
			);
		},
	);

	it('maps after namespaced attributes and bigint expressions', () => {
		const source = [
			'<svg xml:lang="en" />',
			'<input data-value={1n} onChange={() => {}} />',
			'',
		].join('\n');
		const result = compileMdxSync(source, '/docs/form.mdx');
		const onChange = source.indexOf('onChange');

		expect(result.diagnostics).toHaveLength(1);
		expect(result.diagnostics[0]).toMatchObject({
			start: { offset: onChange, line: 2, column: 23 },
			suggestions: [{ start: { offset: onChange }, attribute: 'onInput' }],
		});
	});

	it('maps every native-event fix to its independently authored attribute', () => {
		const source = '<input onChange={() => {}} onChangeCapture={() => {}} />\n';
		const result = compileMdxSync(source, '/docs/form.mdx', {
			recmaPlugins: [stripTreeSourceLocations],
		});
		const onChange = source.indexOf('onChange');
		const onChangeCapture = source.indexOf('onChangeCapture');

		expect(result.diagnostics).toHaveLength(1);
		expect(result.diagnostics[0].suggestions).toMatchObject([
			{
				attribute: 'onInput',
				start: { offset: onChange, line: 1, column: onChange },
				end: { offset: onChange + 'onChange'.length },
			},
			{
				attribute: 'onInputCapture',
				start: { offset: onChangeCapture, line: 1, column: onChangeCapture },
				end: { offset: onChangeCapture + 'onChangeCapture'.length },
			},
		]);
	});

	it('restores exact JSX ranges after recma plugins remove locations', () => {
		const source = [
			'Mention onChange and onChangeCapture in prose first.',
			'',
			'<input onChange={() => {}} onInput={() => {}} />',
			'<textarea onChangeCapture={() => {}} onInputCapture={() => {}} />',
			'<input title="onChange" data-order={left < right} onChange={() => {}} />',
			'<input onChange={() => {}} />',
			'<textarea onChangeCapture={() => {}} />',
			'',
		].join('\n');
		const result = compileMdxSync(source, '/docs/form.mdx', {
			recmaPlugins: [stripTreeSourceLocations],
		});
		const safeInput = source.indexOf('<input');
		const firstInput = source.indexOf('<input', safeInput + 1);
		const secondInput = source.indexOf('<input', firstInput + 1);
		const firstHost = source.indexOf('onChange={()', firstInput);
		const secondHost = source.indexOf('onChange', secondInput);
		const safeCapture = source.indexOf('onChangeCapture', source.indexOf('<textarea'));
		const captureHost = source.indexOf('onChangeCapture', safeCapture + 1);

		expect(result.diagnostics.map((diagnostic) => diagnostic.start.offset)).toEqual([
			firstHost,
			secondHost,
			captureHost,
		]);
		expect(result.diagnostics.map((diagnostic) => diagnostic.suggestions[0].start.offset)).toEqual([
			firstHost,
			secondHost,
			captureHost,
		]);
		expect(result.diagnostics.map((diagnostic) => diagnostic.suggestions[0].attribute)).toEqual([
			'onInput',
			'onInput',
			'onInputCapture',
		]);
	});

	it('uses a safe file-level warning when remark plugins remove authored locations', () => {
		const source = 'Mention onChange first.\n\n<input onChange={() => {}} />\n';
		const result = compileMdxSync(source, '/docs/form.mdx', {
			remarkPlugins: [stripTreeSourceLocations],
			recmaPlugins: [stripTreeSourceLocations],
		});

		expect(result.diagnostics).toHaveLength(1);
		expect(result.diagnostics[0]).toMatchObject({
			start: { offset: 0, line: 1, column: 0 },
			end: { offset: 0, line: 1, column: 0 },
			suggestions: [],
		});
	});

	it('does not attach shallow-cloned JSX attributes to authored source', () => {
		const source = [
			'Mention onChange first.',
			'',
			'<input />',
			'<input onChange={() => {}} onInput={() => {}} />',
			'',
		].join('\n');
		const result = compileMdxSync(source, '/docs/form.mdx', {
			recmaPlugins: [() => copyLaterOnChangeOntoFirstInput('shallow')],
		});

		expect(result.diagnostics).toHaveLength(1);
		expect(result.diagnostics[0]).toMatchObject({
			start: { offset: 0, line: 1, column: 0 },
			end: { offset: 0, line: 1, column: 0 },
			suggestions: [],
		});
	});

	it('does not attach multiply-owned JSX attributes to authored source', () => {
		const source = [
			'Mention onChange first.',
			'',
			'<input />',
			'<input onChange={() => {}} onInput={() => {}} />',
			'',
		].join('\n');
		const result = compileMdxSync(source, '/docs/form.mdx', {
			recmaPlugins: [() => copyLaterOnChangeOntoFirstInput('shared')],
		});

		expect(result.diagnostics).toHaveLength(1);
		expect(result.diagnostics[0]).toMatchObject({
			start: { offset: 0, line: 1, column: 0 },
			end: { offset: 0, line: 1, column: 0 },
			suggestions: [],
		});
	});

	it('does not attach transformed host diagnostics to component callbacks', () => {
		const source = 'Mention onChange first.\n\n<Field onChange={() => {}} />\n';
		const result = compileMdxSync(source, '/docs/form.mdx', {
			recmaPlugins: [renameFieldToInput],
		});

		expect(result.diagnostics).toHaveLength(1);
		expect(result.diagnostics[0]).toMatchObject({
			start: { offset: 0, line: 1, column: 0 },
			end: { offset: 0, line: 1, column: 0 },
			suggestions: [],
		});
	});

	it('does not attach diagnostics from dynamically registered recma transforms', () => {
		const source = 'Mention onChange first.\n\n<Field onChange={() => {}} />\n';
		const result = compileMdxSync(source, '/docs/form.mdx', {
			recmaPlugins: [registerLateFieldRename],
		});

		expect(result.diagnostics).toHaveLength(1);
		expect(result.diagnostics[0]).toMatchObject({
			start: { offset: 0, line: 1, column: 0 },
			end: { offset: 0, line: 1, column: 0 },
			suggestions: [],
		});
	});

	it('does not attach diagnostics created by changing an authored host shape', () => {
		const source = '<input onChange={() => {}} onInput={() => {}} />\n';
		const result = compileMdxSync(source, '/docs/form.mdx', {
			recmaPlugins: [removeOnInputFromInput],
		});

		expect(result.diagnostics).toHaveLength(1);
		expect(result.diagnostics[0]).toMatchObject({
			start: { offset: 0, line: 1, column: 0 },
			end: { offset: 0, line: 1, column: 0 },
			suggestions: [],
		});
	});

	it('does not attach diagnostics created by moving a host across namespaces', () => {
		const source = ['<svg><input onChange={() => {}} /></svg>', '<div></div>', ''].join('\n');
		const result = compileMdxSync(source, '/docs/form.mdx', {
			recmaPlugins: [moveInputFromSvgToDiv],
		});

		expect(result.diagnostics).toHaveLength(1);
		expect(result.diagnostics[0]).toMatchObject({
			start: { offset: 0, line: 1, column: 0 },
			end: { offset: 0, line: 1, column: 0 },
			suggestions: [],
		});
	});
});

describe('compileMdx (async)', () => {
	it('matches the sync output', async () => {
		const source = '# hi\n\n- a\n- b\n';
		const sync = compileMdxSync(source, '/docs/doc.mdx');
		const async_ = await compileMdx(source, '/docs/doc.mdx');
		expect(async_.code).toBe(sync.code);
	});
});
