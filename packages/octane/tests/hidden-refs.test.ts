import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from './_helpers';
import { createRoot, flushSync, startTransition } from '../src/index.js';
import { type AnyRef, Page, type PageProps, Tab } from './_fixtures/hidden-refs.tsrx';

let close = () => {};
afterEach(() => {
	vi.restoreAllMocks();
	close();
});

/** Logs each ref that gets its element (+) and each one that gives it back (-). */
async function open(
	kind: string,
	{
		Component = Page,
		sorry,
		boxFirst,
	}: { Component?: typeof Page; sorry?: Promise<string>; boxFirst: boolean },
) {
	let log: string[] = [];
	const refs = new Map<string, AnyRef>();
	const create = (name: string): AnyRef => {
		if (kind === 'a cleanup')
			return (element) => {
				log.push(element === null ? `${name} got null` : `+ ${name}`);
				return () => void log.push(`- ${name}`);
			};
		const attach = (element: Element | null) =>
			void log.push(element === null ? `- ${name}` : `+ ${name}`);
		return kind === 'null'
			? attach
			: (Object.defineProperty({}, 'current', { set: attach }) as any);
	};
	const set = {} as PageProps['set'];
	const props: PageProps = {
		set,
		sorry,
		boxFirst,
		refs(name) {
			if (!refs.has(name)) refs.set(name, create(name));
			return refs.get(name)!;
		},
	};
	const container = document.body.appendChild(document.createElement('div'));
	const root = createRoot(container, { onCaughtError() {} });
	const step = async (work: () => void) => {
		log = [];
		await act(work);
		return log.sort();
	};
	/** As `step`, but without act(), which shows each fallback at once. */
	const tasks = async (work: () => void) => {
		log = [];
		work();
		for (let task = 0; task < 20; task++) await new Promise((resolve) => setTimeout(resolve));
		return log.sort();
	};
	close = () => {
		root.unmount();
		container.remove();
	};
	expect(await step(() => root.render(Component, props))).toEqual([
		'+ row 0',
		'+ spread 0',
		'+ version 0',
	]);
	return { set, step, tasks, unmount: () => step(() => root.unmount()) };
}

const all = (sign: string, version: number, ...rows: number[]) =>
	[...rows.map((row) => `row ${row}`), `spread ${version}`, `version ${version}`].map(
		(name) => `${sign} ${name}`,
	);

const kinds = ['a cleanup', 'null', 'an object'];
const cases = kinds.flatMap((kind) => [
	{ kind, place: 'before', boxFirst: true },
	{ kind, place: 'after', boxFirst: false },
]);

describe.each(cases)('a ref $place content that waits ($kind)', ({ kind, boxFirst }) => {
	it.each(['ordinary', 'flushSync'])(
		'gives back the elements of the last page if the update that hides it changes the refs (%s)',
		async (how) => {
			const data = Promise.withResolvers<string>();
			const { set, step, unmount } = await open(kind, { boxFirst });
			const update = () => set.content({ data: data.promise, version: 1, rows: [0, 1] });
			expect(await step(() => (how === 'flushSync' ? flushSync(update) : update()))).toEqual(
				all('-', 0, 0),
			);
			expect(await step(() => data.resolve('data'))).toEqual(all('+', 1, 0, 1));
			expect(await unmount()).toEqual(all('-', 1, 0, 1));
		},
	);

	it.each(['waits', 'fails'])(
		'gets only the last elements if each part has its own state, and one %s',
		async (how) => {
			const data = Promise.withResolvers<string>();
			const { set, step, unmount } = await open(kind, { boxFirst, sorry: data.promise });
			const hidden = await step(() => {
				set.box({ version: 1, rows: [0, 1] });
				set.data(how === 'waits' ? { data: data.promise } : { error: 'broken' });
			});
			expect(hidden).toEqual(all('-', 0, 0));
			expect(await step(() => set.box({ version: 2, rows: [1, 2] }))).toEqual([]);
			expect(await step(() => set.data({}))).toEqual(all('+', 2, 1, 2));
			expect(await unmount()).toEqual(all('-', 2, 1, 2));
		},
	);

	it.each([1, 6])(
		'gives back its element when the `@catch` of a transition shows (the clock moves on by %i ms with each look)',
		async (ms) => {
			const sorry = Promise.withResolvers<string>();
			const { set, step, unmount } = await open(kind, { boxFirst, sorry: sorry.promise });
			let now = performance.now();
			vi.spyOn(performance, 'now').mockImplementation(() => (now += ms));
			const waits = () => {
				set.box({ version: 1, rows: [1] });
				set.data({ error: 'broken' });
			};
			expect(await step(() => startTransition(waits))).toEqual([]);
			expect(await step(() => sorry.resolve('sorry'))).toEqual(['+ sorry', ...all('-', 0, 0)]);
			expect(await unmount()).toEqual(['- sorry']);
		},
	);

	it('gives back the element of a row that the update removes', async () => {
		const data = Promise.withResolvers<string>();
		const { set, step, unmount } = await open(kind, { boxFirst });
		await step(() => set.content({ version: 0, rows: [0, 1] }));
		expect(await step(() => set.content({ data: data.promise, version: 0, rows: [1] }))).toEqual(
			all('-', 0, 0, 1),
		);
		expect(await step(() => data.resolve('data'))).toEqual(all('+', 0, 1));
		expect(await unmount()).toEqual(all('-', 0, 1));
	});

	it('gets only the elements of the content that shows in the end', async () => {
		const data = Promise.withResolvers<string>();
		const { set, step, unmount } = await open(kind, { boxFirst });
		const load = (version: number, rows: number[]) =>
			step(() => set.content({ data: data.promise, version, rows }));
		expect(await load(1, [0, 1])).toEqual(all('-', 0, 0));
		expect(await load(2, [1, 2])).toEqual([]);
		expect(await step(() => set.box({ version: 3, rows: [2, 3] }))).toEqual([]);
		expect(await step(() => data.resolve('data'))).toEqual(all('+', 3, 2, 3));
		expect(await unmount()).toEqual(all('-', 3, 2, 3));
	});

	it('gets nothing more if the hidden content leaves', async () => {
		const data = Promise.withResolvers<string>();
		const { set, step, unmount } = await open(kind, { boxFirst });
		expect(await step(() => set.content({ data: data.promise, version: 1, rows: [0, 1] }))).toEqual(
			all('-', 0, 0),
		);
		expect(await step(() => set.shown(false))).toEqual([]);
		expect(await step(() => data.resolve('data'))).toEqual([]);
		expect(await unmount()).toEqual([]);
	});

	it.each(['ordinary', 'transition'])(
		'gets its element if content works again while its `@catch` waits (%s)',
		async (how) => {
			const sorry = Promise.withResolvers<string>();
			const { set, step, unmount } = await open(kind, { boxFirst, sorry: sorry.promise });
			const update = (next: Parameters<typeof set.content>[0]) =>
				step(() =>
					how === 'transition' ? startTransition(() => set.content(next)) : set.content(next),
				);
			const hidden = await update({ error: 'broken', version: 1, rows: [1, 2] });
			expect(hidden).toEqual(how === 'transition' ? [] : all('-', 0, 0));
			expect(
				(await update({ version: 2, rows: [2, 3] })).filter((call) => call[0] === '+'),
			).toEqual(all('+', 2, 2, 3));
			expect(await unmount()).toEqual(all('-', 2, 2, 3));
		},
	);

	it('gets its element if content works again after the data of a transition failed', async () => {
		const data = Promise.withResolvers<string>();
		const sorry = Promise.withResolvers<string>();
		const { set, step, unmount } = await open(kind, { boxFirst, sorry: sorry.promise });
		await step(() =>
			startTransition(() => set.content({ data: data.promise, version: 1, rows: [1] })),
		);
		await step(() => data.reject(new Error('no data')));
		await step(() => flushSync(() => set.content({ version: 2, rows: [2] })));
		expect(await unmount()).toEqual(all('-', 2, 2));
	});

	it.each([0, 6])(
		'gets nothing if a transition changes it after the data of hidden content failed (the clock moves on by %i ms with each look)',
		async (ms) => {
			const data = Promise.withResolvers<string>();
			const sorry = Promise.withResolvers<string>();
			const { set, step, tasks, unmount } = await open(kind, { boxFirst, sorry: sorry.promise });
			const hidden = { data: data.promise, version: 1, rows: [1] };
			expect(await step(() => set.content(hidden))).toEqual(all('-', 0, 0));
			let now = performance.now();
			vi.spyOn(performance, 'now').mockImplementation(() => (now += ms));
			const change = () => set.box({ version: 2, rows: [2] });
			const calls = [
				await tasks(() => data.reject(new Error('no data'))),
				await tasks(() => startTransition(change)),
				await step(() => sorry.resolve('sorry')),
				await unmount(),
			].flat();
			expect(calls.filter((call) => !call.endsWith('sorry'))).toEqual([]);
		},
	);

	it('gives back its element once if an ordinary update fails after a transition waits', async () => {
		const sorry = Promise.withResolvers<string>();
		const { set, step, unmount } = await open(kind, { boxFirst, sorry: sorry.promise });
		await step(() => startTransition(() => set.content({ error: 'broken', version: 1, rows: [] })));
		const next = { error: 'broken again', version: 2, rows: [1] };
		expect(await step(() => flushSync(() => set.content(next)))).toEqual(all('-', 0, 0));
		expect(await step(() => sorry.resolve('sorry'))).toEqual(['+ sorry']);
		expect(await unmount()).toEqual(['- sorry']);
	});

	it('gives back its element once if a fallback further out hides its `@catch`', async () => {
		const more = Promise.withResolvers<string>();
		const { set, step, unmount } = await open(kind, { boxFirst });
		expect(await step(() => set.content({ error: 'broken', version: 1, rows: [1] }))).toEqual([
			'+ sorry',
			...all('-', 0, 0),
		]);
		expect(await step(() => set.more(more.promise))).toEqual(['- sorry']);
		expect(await step(() => more.resolve('more'))).toEqual(['+ sorry']);
		expect(await unmount()).toEqual(['- sorry']);
	});

	it('gets its element once if the update that shows its tab changes the ref', async () => {
		const { set, step, unmount } = await open(kind, { boxFirst, Component: Tab });
		expect(await step(() => set.content({ version: 1, rows: [1], open: false }))).toEqual(
			all('-', 0, 0),
		);
		expect(await step(() => set.content({ version: 2, rows: [2], open: true }))).toEqual(
			all('+', 2, 2),
		);
		expect(await unmount()).toEqual(all('-', 2, 2));
	});

	it('gives back its element once if its tab is hidden while the content waits', async () => {
		const data = Promise.withResolvers<string>();
		const { set, step, unmount } = await open(kind, { boxFirst, Component: Tab });
		const load = (version: number, open: boolean) =>
			step(() => set.content({ data: data.promise, version, rows: [version], open }));
		expect(await load(1, true)).toEqual(all('-', 0, 0));
		expect(await load(2, false)).toEqual([]);
		expect(await step(() => data.resolve('data'))).toEqual([]);
		expect(await load(3, true)).toEqual(all('+', 3, 3));
		expect(await unmount()).toEqual(all('-', 3, 3));
	});
});

it.each([false, true])(
	'gives back the first ref of content that waited before, another ref elsewhere: %s',
	async (elsewhere) => {
		// The refs of the tests above have set up this copy of the runtime.
		vi.resetModules();
		const runtime = await import('../src/index.js');
		const helpers = await import('./_helpers');
		const { Late } = await import('./_fixtures/hidden-refs.tsrx');
		const log: string[] = [];
		const set = {} as PageProps['set'];
		const refs = new Map<string, AnyRef>();
		const props: PageProps = {
			set,
			boxFirst: elsewhere,
			refs(name) {
				if (!refs.has(name))
					refs.set(name, (element) => void log.push(`${element === null ? '-' : '+'} ${name}`));
				return refs.get(name)!;
			},
		};
		const container = document.body.appendChild(document.createElement('div'));
		const root = runtime.createRoot(container);
		close = () => {
			root.unmount();
			container.remove();
		};
		const step = async (work: () => void) => {
			log.length = 0;
			await helpers.act(work);
			return [...log];
		};
		const first = Promise.withResolvers<string>();
		const second = Promise.withResolvers<string>();
		const content = { version: 0, rows: [] };
		await step(() => root.render(Late, props));
		await step(() => set.content({ ...content, data: first.promise }));
		await step(() => first.resolve('first'));
		const open = { ...content, open: true };
		expect(await step(() => set.content({ ...open, data: first.promise }))).toEqual(['+ late']);
		expect(await step(() => set.content({ ...open, data: second.promise }))).toEqual(['- late']);
		expect(container.textContent).toContain('loading');
		expect(await step(() => second.resolve('second'))).toEqual(['+ late']);
	},
);
