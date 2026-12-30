// @vitest-environment jsdom
import { collectDiagnostics } from 'octane/compiler';
import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'octane/server';
import { mount } from '../../octane/tests/_helpers.js';
import { loadCompiledFixtureSource } from '../../octane/tests/_server-fixture.js';
import { createElement as h } from 'react';
import { renderToStaticMarkup as reactMarkup } from 'react-dom/server';
import { strengthen } from '../dist/strong.js';
import { transformModule } from '../dist/transform.js';

it('preserves children inspected by a local helper before rendering', () => {
	const source = `import { Children as Nodes, isValidElement, type ReactNode } from 'react';
function allBadges(value: ReactNode) {
	const elements = Nodes.toArray(value).filter(isValidElement<{ className?: string }>);
	return elements.length > 0 && elements.every(element => element.props.className === 'badge');
}
const hasBadges = (label: string, children: ReactNode) => label === 'all' && allBadges(children);
function Group({ children }: { children?: ReactNode }) {
	return <section data-matches={String(hasBadges('all', children))}>{children}</section>;
}
export function Example({ kind }: { kind: string }) {
	const badge = <b className="badge">b</b>;
	if (kind === 'prebuilt') return <Group>{badge}</Group>;
	if (kind === 'explicit') return <Group children={<i className="badge" />} />;
	return <Group>{kind === 'none' ? null : <b className="badge">a</b>}{kind === 'mixed' ? <i>b</i> : 'text'}</Group>;
}`;
	const file = 'badges.tsrx';
	const { code } = transformModule(source, 'badges.tsx');
	const server = loadCompiledFixtureSource(code, { id: file, mode: 'server' });
	const client = loadCompiledFixtureSource(code, { id: file, mode: 'client' });
	const view = mount(client.Example, { kind: 'none' });
	try {
		for (const [kind, matches] of [
			['badges', 'true'],
			['mixed', 'false'],
			['none', 'false'],
			['prebuilt', 'true'],
			['explicit', 'true'],
			['badges', 'true'],
		]) {
			view.update(client.Example, { kind });
			expect(view.find('section').getAttribute('data-matches')).toBe(matches);
			expect(renderToStaticMarkup(server.Example, { kind }).html).toContain(
				`data-matches="${matches}"`,
			);
		}
	} finally {
		view.unmount();
	}
	const { code: requested } = transformModule(source, 'badges.tsx', { strong: true });
	const result = strengthen({ collectDiagnostics, from: 'octane/compiler' }, requested, file);
	expect(result.strong).toBe(false);
	expect(result.code).toBe(code);
	expect(result.blockers.map((b) => b.code)).toContain('OCTANE_STRONG_ELEMENT_API');
});

it('marks only callers of the inspected binding and argument', () => {
	const source = `import { Children } from 'react';
function count(label, nodes) { return Children.count(nodes); }
function Untouched({ children }) {
	function count(label, nodes) { return nodes; }
	return <p>{count('', children)}</p>;
}
function Label({ children }) { return <p>{count(children, [])}</p>; }`;
	expect(transformModule(source, 'count.jsx').code).not.toContain('descriptorChildren');
});

it('reports named value exports of marked local declarations', () => {
	const source = `import { Children } from 'react';
export { Badge as Panel };
export { Badge as Other } from './other';
export type { Badge as TypeOnly };
export { type Badge as AlsoTypeOnly };
export function Direct({ children }) { return <i>{Children.count(children)}</i>; }
const Badge = ({ children }) => <b>{Children.count(children)}</b>;`;
	expect(transformModule(source, 'group.tsx').exports.descriptorChildren?.sort()).toEqual([
		'Direct',
		'Panel',
	]);
});

it('marks a component that reads the value of its children', () => {
	// React passes what the caller wrote: a string, or `false` from `show && …`.
	// Octane's render body is always set and is not a string.
	const source = `import type { ReactNode } from 'react';
function Label({ children }: { children?: ReactNode }) {
	return <b>{typeof children === 'string' ? children.toUpperCase() : 'not a string'}</b>;
}
function Box(props: { children?: ReactNode }) {
	return <div>{props.children || <b>Empty</b>}</div>;
}
function Heading({ children: title }: { children?: ReactNode }) {
	return <b>{title || 'Empty'}</b>;
}
export function Example({ title, show }: { title: string; show: boolean }) {
	return (
		<section>
			<Label>{title}</Label>
			{title !== '' && <Label>{title}</Label>}
			<Box>{show === true && <i>on</i>}</Box>
			<Box>{show === true ? <i>on</i> : null}</Box>
			<Heading>{title}</Heading>
		</section>
	);
}`;
	const Label = ({ children }) =>
		h('b', null, typeof children === 'string' ? children.toUpperCase() : 'not a string');
	const Box = ({ children }) => h('div', null, children || h('b', null, 'Empty'));
	const Heading = ({ children: title }) => h('b', null, title || 'Empty');
	const Example = ({ title, show }) =>
		h(
			'section',
			null,
			h(Label, null, title),
			title !== '' && h(Label, null, title),
			h(Box, null, show === true && h('i', null, 'on')),
			h(Box, null, show === true ? h('i', null, 'on') : null),
			h(Heading, null, title),
		);
	const { code } = transformModule(source, 'example.tsx');
	expect(code.match(/descriptorChildren\(/g)).toHaveLength(3);
	const file = 'example.tsrx';
	const server = loadCompiledFixtureSource(code, { id: file, mode: 'server' });
	const client = loadCompiledFixtureSource(code, { id: file, mode: 'client' });
	const strip = (html) => html.replace(/<!--[\s\S]*?-->/g, '');
	const cases = [
		{ title: 'hi', show: true },
		{ title: '', show: false },
		{ title: 'hi', show: false },
	];
	const view = mount(client.Example, cases[0]);
	try {
		for (const props of cases) {
			const react = reactMarkup(h(Example, props));
			expect(strip(renderToStaticMarkup(server.Example, props).html)).toBe(react);
			view.update(client.Example, props);
			expect(strip(view.html())).toBe(react);
		}
	} finally {
		view.unmount();
	}
});

it.each([
	['a middle operand of a fallback chain', 'alt || children || <b />'],
	['a ternary result that is tested', '(alt ? children : null) ?? <b />'],
	['typeof with !==', "typeof children !== 'function' ? children : null"],
	['typeof on the right', "'function' === typeof children ? null : children"],
	['a parenthesized typeof', "(typeof children) === 'function' ? null : children"],
	['a renamed typeof', "typeof kids === 'function' ? null : kids", 'children: kids, alt'],
])('marks a component that reads children as %s', (_label, read, pattern = 'children, alt') => {
	const source = `import type { ReactNode } from 'react';
function Box({ ${pattern} }: { children?: ReactNode; alt?: boolean }) { return <div>{${read}}</div>; }
export function App() { return <Box>x</Box>; }`;
	expect(transformModule(source, 'box.tsx').code).toContain('descriptorChildren(');
});

it('leaves components that only render or pass on their children', () => {
	const source = `import { useMemo, type ReactNode } from 'react';
function Card({ children }: { children?: ReactNode }) { return <div>{children}</div>; }
function Pass({ children }: { children?: ReactNode }) { return <Card>{children}</Card>; }
function Named({ children: body }: { children?: ReactNode }) { return <Card>{body}</Card>; }
function Pick({ children, alt }: { children?: ReactNode; alt: boolean }) {
	const memo = useMemo(() => alt, [children]);
	return <p>{memo ? children : null}{alt && children}</p>;
}
type Tree = { children?: Tree[] };
function size(node: Tree) { return node.children ? node.children.length : 0; }
export function App({ tree }: { tree: Tree }) {
	return <Pick alt><Pass>{String(size(tree))}</Pass><Named>x</Named></Pick>;
}`;
	expect(transformModule(source, 'app.tsx').code).not.toContain('descriptorChildren');
});
