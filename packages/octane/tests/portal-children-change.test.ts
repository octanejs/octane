import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, flushSync, hydrateRoot, startTransition } from '../src/index.js';
import { renderToString } from 'octane/server';
import { mount } from './_helpers.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

interface Props {
	on: boolean;
	open: boolean;
	target: Element | null;
	log: (entry: string) => void;
	until?: Promise<unknown>;
}

const BUILDS = [{ dev: true }, { dev: false }];

const PORTALS = {
	'in a template': '@{ <div>{createPortal(CHILDREN, props.target)}</div> }',
	'kept in a constant': `@{
 const body = CHILDREN;
 <div><i>before</i>{createPortal(body, props.target)}<i>after</i></div>
}`,
	'in returned JSX': '{ return <div>{createPortal(CHILDREN, props.target)}</div>; }',
	'returned itself': '{ return createPortal(CHILDREN, props.target); }',
	'in a condition': '@{ <div>{props.target ? createPortal(CHILDREN, props.target) : null}</div> }',
};

const SWAP = 'props.on ? props.children : props.other';

function load(
	build: { dev: boolean },
	portal: string,
	children: string,
	mode: 'client' | 'server' = 'client',
) {
	const source = `import { createPortal, Suspense, use, useLayoutEffect, useState } from 'octane';
function Count(props) @{
 const [count, setCount] = useState(0);
 useLayoutEffect(() => {
  props.log('connect ' + props.name);
  return () => props.log('cleanup ' + props.name);
 }, []);
 <button onClick={() => setCount(count + 1)}>{\`\${props.name} \${count}\`}</button>
}
function Wait(props) @{ if (props.until) use(props.until); <span /> }
function Dialog(props) ${portal.replace('CHILDREN', children)}
function Outer(props) @{
 <Dialog on={props.on} target={props.target} other={props.children}>
  <b>one</b>
  @if (props.open) { <Count name="first" log={props.log} /> }
 </Dialog>
}
export function App(props) @{
 <main>
  <Outer on={props.on} open={props.open} target={props.target} log={props.log}>
   <Count name="second" log={props.log} />
   <b>two</b>
  </Outer>
  <Suspense fallback="waits"><Wait until={props.until} /></Suspense>
 </main>
}`;
	const module = loadCompiledFixtureSource(source, {
		id: 'portal-children-change.tsrx',
		mode,
		compileOptions: { hmr: false, ...build },
	});
	return module['App'];
}

const shown = (target: Element) =>
	[...target.querySelectorAll('b, button')].map((node) => node.textContent);

const press = (target: Element) => flushSync(() => target.querySelector('button')!.click());

describe.each(BUILDS)('children that change in a portal, built with %o', (build) => {
	let target: HTMLElement;
	let other: HTMLElement;
	let log: string[];
	let props: Props;

	beforeEach(() => {
		[target, other] = [document.createElement('div'), document.createElement('div')];
		document.body.append(target, other);
		log = [];
		props = { on: true, open: true, target, log: (entry) => log.push(entry) };
	});
	afterEach(() => {
		target.remove();
		other.remove();
	});

	describe.each(Object.entries(PORTALS))('%s', (_name, portal) => {
		it('shows the children of the other component', () => {
			const App = load(build, portal, SWAP);
			const page = mount(App, props);
			try {
				press(target);
				expect(shown(target)).toEqual(['one', 'first 1']);
				log.length = 0;

				page.update(App, { ...props, on: false });
				expect(shown(target)).toEqual(['second 0', 'two']);
				expect(log).toEqual(['cleanup first', 'connect second']);
				press(target);
				expect(shown(target)).toEqual(['second 1', 'two']);

				page.update(App, props);
				expect(shown(target)).toEqual(['one', 'first 0']);
				page.update(App, { ...props, open: false });
				expect(shown(target)).toEqual(['one']);
			} finally {
				page.unmount();
			}
			expect(target.childNodes).toHaveLength(0);
			expect(log.slice(-2)).toEqual(['connect first', 'cleanup first']);
		});

		it('shows them in another target', () => {
			const App = load(build, portal, SWAP);
			const page = mount(App, props);
			try {
				page.update(App, { ...props, on: false, target: other });
				expect([shown(target), shown(other)]).toEqual([[], ['second 0', 'two']]);
				press(other);
				page.update(App, { ...props, target: other });
				expect([shown(target), shown(other)]).toEqual([[], ['one', 'first 0']]);
			} finally {
				page.unmount();
			}
		});

		it('keeps the state of the same children', () => {
			const App = load(build, portal, 'props.children');
			const page = mount(App, props);
			try {
				press(target);
				const button = target.querySelector('button');
				log.length = 0;
				page.update(App, { ...props, on: false });
				expect(shown(target)).toEqual(['one', 'first 1']);
				expect(target.querySelector('button')).toBe(button);
				expect(log).toEqual([]);
			} finally {
				page.unmount();
			}
		});

		it('keeps the first ones working while a transition waits', async () => {
			const App = load(build, portal, SWAP);
			const page = mount(App, props);
			let open!: () => void;
			const until = new Promise<void>((resolve) => (open = resolve));
			try {
				log.length = 0;
				await act(async () =>
					startTransition(() => page.root.render(App, { ...props, on: false, until })),
				);
				press(target);
				expect(shown(target)).toEqual(['one', 'first 1']);
				expect(log).toEqual([]);

				await act(async () => open());
				expect(shown(target)).toEqual(['second 0', 'two']);
				expect(log).toEqual(['cleanup first', 'connect second']);
			} finally {
				page.unmount();
			}
		});

		it('shows them on a page from the server', async () => {
			const container = document.createElement('div');
			container.innerHTML = renderToString(load(build, portal, SWAP, 'server'), {
				...props,
				target: null,
			}).html;
			const App = load(build, portal, SWAP);
			let root!: ReturnType<typeof hydrateRoot>;
			await act(async () => {
				root = hydrateRoot(container, App, props);
			});
			try {
				expect(shown(target)).toEqual(['one', 'first 0']);
				flushSync(() => root.render(App, { ...props, on: false }));
				expect(shown(target)).toEqual(['second 0', 'two']);
			} finally {
				root.unmount();
			}
		});
	});
});
