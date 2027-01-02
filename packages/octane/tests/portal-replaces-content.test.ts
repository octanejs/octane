import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, flushSync, hydrateRoot, startTransition } from '../src/index.js';
import { renderToString } from 'octane/server';
import { mount } from './_helpers.js';
import { loadCompiledFixtureSource } from './_server-fixture.js';

interface Props {
	show: 'content' | 'portal' | 'nothing';
	target: Element | null;
	log: (entry: string) => void;
	keep: (node: Element | null) => void;
	until?: Promise<unknown>;
}

const BUILDS = [{ dev: true }, { dev: false }];

/** An element in returned JSX, and what goes around its content. */
const PLACES = {
	'beside an element': '{ return <><section>HOLE</section><u /></>; }',
	'in a list item': '{ return <ul>{[1].map((id) => <li key={id}>HOLE</li>)}</ul>; }',
	"in a template's list item": '@{ <ul>{[1].map((id) => <li key={id}>HOLE</li>)}</ul> }',
	'built by createElement': "{ return <>{createElement('p', null, VALUE)}<u /></>; }",
};

const CONTENTS = {
	'an element': { jsx: "<s ref={props.keep}>{'B'}</s>", html: '<s>B</s>' },
	text: { jsx: "'B'", html: 'B' },
	elements: { jsx: "<><s>{'B'}</s><i>{'C'}</i></>", html: '<s>B</s><i>C</i>' },
	'a list': { jsx: "['B', 'C'].map((name) => <s key={name}>{name}</s>)", html: '<s>B</s><s>C</s>' },
	'a component': { jsx: '<Plain />', html: '<s>B</s>' },
};

function load(
	build: { dev: boolean },
	place: string,
	content: string,
	mode: 'client' | 'server' = 'client',
) {
	const value = `props.show === 'portal' ? createPortal(<Count log={props.log} />, props.target) : props.show === 'content' ? ${content} : null`;
	const source = `import { createElement, createPortal, Suspense, use, useLayoutEffect, useState } from 'octane';
function Count(props) @{
 const [count, setCount] = useState(0);
 useLayoutEffect(() => {
  props.log('connect');
  return () => props.log('cleanup');
 }, []);
 <button onClick={() => setCount(count + 1)}>{\`count \${count}\`}</button>
}
function Plain() @{ <s>{'B'}</s> }
function Wait(props) @{ if (props.until) use(props.until); <span /> }
function Page(props) ${place.replace('HOLE', `{${value}}`).replace('VALUE', value)}
export function App(props) @{
 <main>
  <Page show={props.show} target={props.target} log={props.log} keep={props.keep} />
  <Suspense fallback="waits"><Wait until={props.until} /></Suspense>
 </main>
}`;
	const module = loadCompiledFixtureSource(source, {
		id: 'portal-replaces-content.tsrx',
		mode,
		compileOptions: { hmr: false, ...build },
	});
	return module['App'];
}

describe.each(BUILDS)('a portal that takes the place of other content, built with %o', (build) => {
	let target: HTMLElement;
	let other: HTMLElement;
	let log: string[];
	let props: Props;

	beforeEach(() => {
		[target, other] = [document.createElement('div'), document.createElement('div')];
		document.body.append(target, other);
		log = [];
		props = {
			show: 'content',
			target,
			log: (entry) => log.push(entry),
			keep: (node) => void log.push(node ? 'ref' : 'ref off'),
		};
	});
	afterEach(() => {
		target.remove();
		other.remove();
	});

	const inner = (root: Element) =>
		root.querySelector('section, li, p')!.innerHTML.replace(/<!--.*?-->/g, '');
	const press = () => flushSync(() => target.querySelector('button')!.click());

	describe.each(Object.entries(PLACES))('%s', (_place, place) => {
		it.each(Object.entries(CONTENTS))('removes %s and brings it back', (name, { jsx, html }) => {
			const App = load(build, place, jsx);
			const page = mount(App, props);
			try {
				expect(inner(page.container)).toBe(html);
				page.update(App, { ...props, show: 'portal' });
				expect([inner(page.container), target.textContent]).toEqual(['', 'count 0']);
				expect(log).toEqual(name === 'an element' ? ['ref', 'ref off', 'connect'] : ['connect']);
				press();

				page.update(App, { ...props, show: 'portal' });
				expect([inner(page.container), target.textContent]).toEqual(['', 'count 1']);
				page.update(App, { ...props, show: 'portal', target: other });
				expect([inner(page.container), target.textContent, other.textContent]).toEqual([
					'',
					'',
					'count 0',
				]);

				page.update(App, props);
				expect([inner(page.container), other.textContent]).toEqual([html, '']);
				page.update(App, { ...props, show: 'nothing' });
				expect(inner(page.container)).toBe('');
				page.update(App, { ...props, show: 'portal' });
				expect([inner(page.container), target.textContent]).toEqual(['', 'count 0']);
			} finally {
				page.unmount();
			}
			expect([target.childNodes.length, other.childNodes.length]).toEqual([0, 0]);
		});

		it('keeps the content while a transition waits', async () => {
			const App = load(build, place, CONTENTS['an element'].jsx);
			const page = mount(App, props);
			let open!: () => void;
			const until = new Promise<void>((resolve) => (open = resolve));
			try {
				const shown = page.container.querySelector('s');
				await act(async () =>
					startTransition(() => page.root.render(App, { ...props, show: 'portal', until })),
				);
				expect(page.container.querySelector('s')).toBe(shown);
				expect([inner(page.container), target.textContent, log]).toEqual(['<s>B</s>', '', ['ref']]);

				await act(async () => open());
				expect([inner(page.container), target.textContent]).toEqual(['', 'count 0']);
				expect(log).toEqual(['ref', 'ref off', 'connect']);
			} finally {
				page.unmount();
			}
		});

		it.each(Object.entries(CONTENTS))('removes %s from the server', async (_name, content) => {
			const container = document.createElement('div');
			const { jsx, html } = content;
			container.innerHTML = renderToString(load(build, place, jsx, 'server'), {
				...props,
				target: null,
			}).html;
			const App = load(build, place, jsx);
			let root!: ReturnType<typeof hydrateRoot>;
			await act(async () => {
				root = hydrateRoot(container, App, props);
			});
			try {
				expect(inner(container)).toBe(html);
				flushSync(() => root.render(App, { ...props, show: 'portal' }));
				expect([inner(container), target.textContent]).toEqual(['', 'count 0']);
			} finally {
				root.unmount();
			}
		});
	});

	it('leaves what another portal put into the element', () => {
		const App = load(build, PLACES['beside an element'], CONTENTS['an element'].jsx);
		const guest = loadCompiledFixtureSource(
			`import { createPortal } from 'octane';
export function Guest(props) @{ <div>{createPortal(<b>{'guest'}</b>, props.target)}</div> }`,
			{ id: 'guest.tsrx', mode: 'client', compileOptions: { hmr: false, ...build } },
		)['Guest'];
		const page = mount(App, props);
		const second = mount(guest, { target: page.container.querySelector('section') });
		try {
			expect(inner(page.container)).toBe('<s>B</s><b>guest</b>');
			page.update(App, { ...props, show: 'portal' });
			expect([inner(page.container), target.textContent]).toEqual(['<b>guest</b>', 'count 0']);
		} finally {
			second.unmount();
			page.unmount();
		}
	});
});

/** Content that waits for data, in the place of two elements with a ref. */
const WAITING = {
	'a portal': `createPortal(<Wait until={props.request('new')} />, props.target)`,
	'a component': `<Wait until={props.request('new')} />`,
};

describe.each(BUILDS)(
	'refs of content that makes room for other content, built with %o',
	(build) => {
		afterEach(() => vi.restoreAllMocks());

		it.each(Object.entries(WAITING))(
			'are taken away once when %s waits after an interrupted transition',
			async (_name, waiting) => {
				const source = `import { createPortal, Suspense, use, useState } from 'octane';
function Wait(props) @{ <i>{use(props.until)}</i> }
function Page({ show, ...props }) {
 return <ul>{[1].map((id) => <li key={id}>
  <section>{show === 'old'
   ? [<b key="1" ref={props.first}>{'1'}</b>, <b key="2" ref={props.second}>{'2'}</b>]
   : show === 'slow' ? <p><Wait until={props.request('slow')} /></p> : ${waiting}}</section>
  <u />
 </li>)}</ul>;
}
export function App(props) @{
 const [show, setShow] = useState('old');
 props.give(setShow);
 <main><Suspense fallback="waits"><Page {...props} show={show} /></Suspense></main>
}`;
				const App = loadCompiledFixtureSource(source, {
					id: 'refs-of-old-content.tsrx',
					mode: 'client',
					compileOptions: { hmr: false, ...build },
				})['App'];
				const target = document.createElement('div');
				const log: string[] = [];
				const ref = (name: string) => (node: Element | null) =>
					void log.push(node ? name : `${name} off`);
				// The first render that waits for one starts it.
				const requests: Record<string, Promise<string>> = {};
				const open: ((text: string) => void)[] = [];
				const request = (name: string) =>
					(requests[name] ??= new Promise((resolve) => open.push(resolve)));
				let show!: (content: string) => void;
				const give = (setShow: typeof show) => (show = setShow);
				const page = mount(App, { first: ref('1'), second: ref('2'), target, request, give });
				try {
					expect(log.splice(0)).toEqual(['1', '2']);
					await act(async () => {
						// Each look at the clock uses up the time of a step.
						let now = 0;
						vi.spyOn(performance, 'now').mockImplementation(() => (now += 10));
						startTransition(() => show('slow'));
						await new Promise((resolve) => setTimeout(resolve, 0));
						flushSync(() => show('new'));
					});
					expect(page.container.textContent).toContain('waits');
					expect(log).toEqual(['1 off', '2 off']);

					await act(async () => open.forEach((resolve) => resolve('ready')));
					expect(page.container.textContent + target.textContent!).toBe('ready');
					expect(page.container.querySelectorAll('b')).toHaveLength(0);
					expect(log).toEqual(['1 off', '2 off']);
				} finally {
					page.unmount();
				}
			},
		);
	},
);
