import { describe, expect, it } from 'vitest';
import type { ComponentBody } from '../src/index.js';
import { mount } from './_helpers.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

const BUILDS = [{ dev: true }, { dev: false }];

const FRAMES = {
	'a <div>': '<div>{CHILDREN}</div>',
	'a component': '<Box>{CHILDREN}</Box>',
	'an <ErrorBoundary>': '<ErrorBoundary fallback="failed">{CHILDREN}</ErrorBoundary>',
	'an <Activity>': '<Activity mode="visible">{CHILDREN}</Activity>',
};

function load(build: { dev: boolean }, frame: string, children: string) {
	const source = `import { Activity, ErrorBoundary, useState } from 'octane';
function Count(props) @{
 const [count, setCount] = useState(0);
 <button onClick={() => setCount(count + 1)}>{\`\${props.name} \${count}\`}</button>
}
function Box(props) @{ <section>{props.children}</section> }
function Frame(props) { return ${frame.replace('CHILDREN', children)}; }
function Outer(props) @{
 <Frame on={props.on} other={props.children}>
  <b>one</b>
  @if (props.open) { <Count name="first" /> }
 </Frame>
}
export function App(props) @{
 <main><Outer on={props.on} open={props.open}><Count name="second" /><i>two</i></Outer></main>
}`;
	const module = loadCompiledFixtureSource(source, {
		id: 'children-body-identity.tsrx',
		mode: 'client',
		compileOptions: { hmr: false, ...build },
	});
	return module['App'] as ComponentBody<{ on: boolean; open: boolean }>;
}

const shown = (container: HTMLElement) =>
	[...container.querySelectorAll('b, i, button')].map((node) => node.textContent);

describe.each(BUILDS)('children written by two components, built with %o', (build) => {
	it.each(Object.entries(FRAMES))('change for each other in %s', (_name, frame) => {
		const App = load(build, frame, 'props.on ? props.children : props.other');
		const page = mount(App, { on: true, open: true });
		try {
			expect(shown(page.container)).toEqual(['one', 'first 0']);
			page.click('button');
			expect(shown(page.container)).toEqual(['one', 'first 1']);

			page.update(App, { on: false, open: true });
			expect(shown(page.container)).toEqual(['second 0', 'two']);
			page.click('button');
			expect(shown(page.container)).toEqual(['second 1', 'two']);

			page.update(App, { on: true, open: true });
			expect(shown(page.container)).toEqual(['one', 'first 0']);
			page.update(App, { on: true, open: false });
			expect(shown(page.container)).toEqual(['one']);
		} finally {
			page.unmount();
		}
	});

	it.each(Object.entries(FRAMES))('keep their state in %s that renders again', (_name, frame) => {
		const App = load(build, frame, 'props.children');
		const page = mount(App, { on: true, open: true });
		try {
			page.click('button');
			const button = page.find('button');
			page.update(App, { on: false, open: true });
			expect(shown(page.container)).toEqual(['one', 'first 1']);
			expect(page.find('button')).toBe(button);
		} finally {
			page.unmount();
		}
	});
});
