import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, flushSync, hydrateRoot, startTransition, type Root } from '../../src/index.js';
import { condition, never } from 'octane/hydration';
import { renderToString } from 'octane/server';
import { createScope } from 'octane/signals';
import { loadCompiledFixtureSource } from '../_server-fixture.js';

// Content that waits while it hydrates renders again later, with the same elements
// from the server. Each ref gets its element once, when the content is hydrated.

const views = ['Plain', 'Branch', 'Nested', 'Spread'];
const SOURCE = `
import { Hydrate, Suspense, use } from 'octane';
import 'octane/signals';

function Data(props) @{
	<em>{(props.data ? use(props.data) : 'ready') as string}</em>
}

function Count(props) @{
	const count = props.count$.get();
	<button ref={props.refs('count')}>{count as number}</button>
}

function Plain(props) @{
	<>
		<Count {...props} />
		<button ref={props.refs('button')}>{'text'}</button>
		<Data data={props.data} />
	</>
}

function Branch(props) @{
	<>
		<Count {...props} />
		@if (props.open) {
			<button ref={props.refs('button')}>{'text'}</button>
		}
		<Data data={props.data} />
	</>
}

function Nested(props) @{
	<>
		<Count {...props} />
		<button ref={props.refs('button')}>{'text'}</button>
		<Suspense fallback={<i>{'loading'}</i>}>
			<u ref={props.refs('inner')}>{'text'}</u>
			<Data data={props.data} />
		</Suspense>
		<Data data={props.data} />
	</>
}

function Spread(props) @{
	const rest = { ref: props.refs('button') };
	<>
		<Count {...props} />
		<button {...rest}>{'text'}</button>
		<Data data={props.data} />
	</>
}

${views
	.map(
		(View) => `
export function Hydrated${View}(props) @{
	<main>
		<Hydrate when={props.when} split={false} fallback={<i>{'loading'}</i>}>
			<${View} {...props} />
		</Hydrate>
	</main>
}

export function Waiting${View}(props) @{
	<main>
		<Suspense fallback={<i>{'loading'}</i>}>
			<${View} {...props} />
		</Suspense>
	</main>
}`,
	)
	.join('\n')}
`;

const options = { id: 'hydrated-refs.tsrx' };
const server = loadCompiledFixtureSource<any>(SOURCE, { ...options, mode: 'server' });
const client = loadCompiledFixtureSource<any>(SOURCE, { ...options, mode: 'client' });

let container: HTMLDivElement;
let root: Root | undefined;
beforeEach(() => {
	container = document.body.appendChild(document.createElement('div'));
});
afterEach(() => {
	root?.unmount();
	root = undefined;
	container.remove();
});

const scope = createScope({ scopeKey: 'hydrated-refs' });
const count$ = scope.signal$('count', 1);
afterAll(() => scope.dispose());

const ways = {
	sync: (work: () => void) => flushSync(work),
	transition: (work: () => void) => startTransition(work),
	plain: (work: () => void) => work(),
};
const cases = ['Hydrated', 'Waiting'].flatMap((page) =>
	views.flatMap((view) =>
		[
			'nothing',
			'the same',
			'a pause',
			'a pause with the data',
			'new data',
			'a render by a ref',
		].map((between) => ({ page, view, between })),
	),
);

describe.each(cases)('refs in $page$view with $between', ({ page, view, between }) => {
	it.each(Object.keys(ways) as Array<keyof typeof ways>)('%s', async (way) => {
		const log: string[] = [];
		const wrong: string[] = [];
		const attached = new Map<string, Element>();
		const refs = new Map<string, (element: Element | null) => void>();
		let whenAttached: (() => void) | undefined;
		const ref = (name: string) => (element: Element | null) => {
			log.push(`${element ? '+' : '-'} ${name}`);
			if (attached.has(name) === (element !== null)) wrong.push(log.join(', '));
			if (!element) return void attached.delete(name);
			attached.set(name, element);
			const work = whenAttached;
			whenAttached = undefined;
			work?.();
		};
		const props$ = (data: Promise<string> | null, when = condition(true)) => ({
			when,
			data,
			count$,
			open: true,
			refs(name: string) {
				if (!refs.has(name)) refs.set(name, ref(name));
				return refs.get(name)!;
			},
		});
		container.innerHTML = renderToString(server[page + view], props$(null)).html;
		const first = Promise.withResolvers<string>();
		const second = Promise.withResolvers<string>();
		const render = (next: object) => root!.render(client[page + view], next);
		const update = (next: object) => act(() => ways[way](() => render(next)));
		await act(() => {
			root = hydrateRoot(container, client[page + view], props$(first.promise));
		});
		expect(log).toEqual([]);
		if (between === 'the same') await update(props$(first.promise));
		if (between.startsWith('a pause')) {
			await update(props$(first.promise, never()));
			if (between.endsWith('data')) await act(() => first.resolve('first'));
			await update(props$(second.promise));
		}
		if (between === 'new data') await update(props$(second.promise));
		if (between === 'a render by a ref') whenAttached = () => render(props$(second.promise));
		await act(() => first.resolve('first'));
		await act(() => second.resolve('second'));

		expect(wrong).toEqual([]);
		const shown = [...container.querySelectorAll('button, u')];
		const elements = [...attached.values()];
		expect(shown.filter((element) => !elements.includes(element))).toEqual([]);
		expect(elements).toHaveLength(shown.length);
		expect(shown).toHaveLength(view === 'Nested' ? 3 : 2);
		if (between === 'nothing' || between === 'the same') expect(log).toHaveLength(shown.length);
		root!.unmount();
		root = undefined;
		expect({ wrong, attached: [...attached.keys()] }).toEqual({ wrong: [], attached: [] });
	});
});
