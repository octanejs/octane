import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, createRoot, type Root } from 'octane';
import {
	RouterProvider,
	createMemoryHistory,
	createRouter,
	route,
	type LoaderContext,
	type Router,
} from 'octane/router';
import { installTestClock, type TestClock } from 'octane/testing';
import { deferred, type Deferred } from './_fixtures/signals-async-controls.js';
import { Home, Org, Project, Shell, Task } from './_fixtures/signals-router.tsrx';

/**
 * octane/router's client core (RFC #3001 Phase 1): nested matches each own a
 * loader resource in an explicit scope, every loader starts in the same tick,
 * and a navigation holds the current screen until the next one's data is ready.
 */
type Args = Readonly<Record<string, string>>;

function value(id: string, params: Args): object {
	const { org, project, task } = params;
	if (id === 'org') return { id: org, name: 'Org ' + org };
	if (id === 'project') return { id: project, name: 'Project ' + project };
	return { id: task, title: 'Task ' + task };
}

describe('octane/router client core', () => {
	let container: HTMLElement | undefined;
	let root: Root | undefined;
	let router: Router | undefined;
	let clock: TestClock;

	beforeEach(() => {
		clock = installTestClock({ globals: true });
	});

	afterEach(() => {
		root?.unmount();
		root = undefined;
		router?.dispose();
		router = undefined;
		container?.remove();
		container = undefined;
		clock.uninstall();
	});

	/** Loads that settle only when a test says so, logged in start order. */
	function loads() {
		const log: { key: string; signal: AbortSignal; settled: boolean; at: string; cause: string }[] =
			[];
		const pending = new Map<string, Deferred<object>>();
		const settle = (key: string) => {
			let d = pending.get(key);
			if (!d) pending.set(key, (d = deferred<object>()));
			return d;
		};
		// A route's params include its ancestors'; key each load by its own.
		const keyOf = (id: string, { org, project, task }: Args) =>
			id === 'org' ? `org:${org}` : id === 'project' ? `project:${org}/${project}` : `task:${task}`;
		const loader =
			(id: string) =>
			({ params, signal, location, cause }: LoaderContext) => {
				const key = keyOf(id, params);
				const entry = { key, signal, settled: false, at: location.href, cause };
				log.push(entry);
				return settle(key).promise.then((v) => ((entry.settled = true), v));
			};
		const resolve = (id: string, params: Args) =>
			act(async () => {
				settle(keyOf(id, params)).resolve(value(id, params));
				await clock.advance(0);
			});
		return { log, loader, resolve, keys: () => log.map((l) => l.key) };
	}

	async function mount(initial: string, options: { staleTime?: number; gcTime?: number } = {}) {
		const data = loads();
		const history = createMemoryHistory(initial);
		router = createRouter({
			history,
			scopeKey: 'router-test',
			routes: [
				route('/', {
					component: Shell,
					children: [
						route('/', { component: Home }),
						route('org/$org', {
							component: Org,
							loader: data.loader('org'),
							...options,
							children: [
								route('project/$project', {
									component: Project,
									loader: data.loader('project'),
									...options,
									children: [
										route('task/$task', {
											component: Task,
											loader: data.loader('task'),
											...options,
										}),
									],
								}),
							],
						}),
					],
				}),
			],
		});
		container = document.createElement('div');
		document.body.append(container);
		root = createRoot(container);
		await act(() => root!.render(RouterProvider, { router: router! }));
		return { data, history };
	}

	const $ = (selector: string) => container!.querySelector(selector);
	/** The current screen is still committed and visible: no fallback replaced it. */
	const holds = (title: string) => {
		expect($('.task')?.textContent).toBe(title);
		expect(($('.task')?.closest('.org') as HTMLElement | null)?.style.display ?? '').toBe('');
		expect($('.pending')).toBeNull();
	};
	const click = (id: string) => act(() => ($('#' + id) as HTMLElement).click());

	async function atTask3() {
		const ctx = await mount('/org/1/project/2/task/3');
		await ctx.data.resolve('org', { org: '1' });
		await ctx.data.resolve('project', { org: '1', project: '2' });
		await ctx.data.resolve('task', { task: '3' });
		expect($('.task')?.textContent).toBe('Task 3');
		return ctx;
	}

	it('matches routes and renders the root layout without data', async () => {
		await mount('/');
		expect($('.shell .home')?.textContent).toBe('Home');
		expect(router!.match('/').map((m) => m.id)).toEqual(['__root__', '/']);
		expect(router!.match('/org/1/project/2/task/3').map((m) => m.id)).toEqual([
			'__root__',
			'/org/$org',
			'/org/$org/project/$project',
			'/org/$org/project/$project/task/$task',
		]);
		expect(router!.match('/nope')).toEqual([]);
	});

	it('starts every nested loader before any of them settles', async () => {
		const { data } = await mount('/org/1/project/2/task/3');
		expect(data.keys()).toEqual(['org:1', 'project:1/2', 'task:3']);
		expect(data.log.every((l) => !l.settled)).toBe(true);
		await data.resolve('task', { task: '3' });
		await data.resolve('project', { org: '1', project: '2' });
		expect($('.task')).toBeNull();
		expect($('.pending')?.textContent).toBe('loading');
		await data.resolve('org', { org: '1' });
		expect($('.pending')).toBeNull();
		expect($('.org h1')?.textContent).toBe('Org 1');
		expect($('.project h2')?.textContent).toBe('Project 2');
		expect($('.task')?.getAttribute('data-param')).toBe('3');
	});

	it('loads only the changed leaf and holds the screen until it is ready', async () => {
		const { data } = await atTask3();
		const org = $('.org');
		const project = $('.project');
		await click('l-4');
		expect(data.keys().slice(3)).toEqual(['task:4']);
		holds('Task 3');
		await data.resolve('task', { task: '4' });
		expect($('.task')?.textContent).toBe('Task 4');
		expect($('.org')).toBe(org);
		expect($('.project')).toBe(project);
	});

	it('pushes history and returns to a cached match without loading it again', async () => {
		const { data, history } = await atTask3();
		await click('l-4');
		await data.resolve('task', { task: '4' });
		expect(history.entries).toEqual(['/org/1/project/2/task/3', '/org/1/project/2/task/4']);
		await act(() => history.back());
		expect($('.task')?.textContent).toBe('Task 3');
		// staleTime 0: the revisit commits the cached value and revalidates quietly.
		expect(data.keys().slice(4)).toEqual(['task:3']);
	});

	it('serves a fresh entry within staleTime without revalidating it', async () => {
		const ctx = await mount('/org/1/project/2/task/3', { staleTime: 60_000 });
		await ctx.data.resolve('org', { org: '1' });
		await ctx.data.resolve('project', { org: '1', project: '2' });
		await ctx.data.resolve('task', { task: '3' });
		await click('l-4');
		await ctx.data.resolve('task', { task: '4' });
		await act(() => ctx.history.back());
		expect($('.task')?.textContent).toBe('Task 3');
		expect(ctx.data.keys()).toEqual(['org:1', 'project:1/2', 'task:3', 'task:4']);
	});

	it('aborts a superseded navigation and never shows it', async () => {
		const { data } = await atTask3();
		await click('l-4');
		await click('l-5');
		const four = data.log.find((l) => l.key === 'task:4')!;
		await data.resolve('task', { task: '4' });
		holds('Task 3');
		await data.resolve('task', { task: '5' });
		expect($('.task')?.textContent).toBe('Task 5');
		expect(four.signal.aborted || four.settled).toBe(true);
	});

	it('reloads the layouts for the page after a shallow navigation supersedes a waiting one', async () => {
		const { data } = await atTask3();
		await click('l-4');
		await act(() => router!.navigate('/org/1/project/2/task/3?panel=1', { shallow: true }));
		await data.resolve('task', { task: '4' });
		holds('Task 3');
		void router!.refreshAll();
		await act(() => clock.advance(0));
		const page = '/org/1/project/2/task/3';
		expect(data.log.slice(4).map((l) => [l.key, l.at, l.cause])).toEqual([
			['org:1', page, 'enter'],
			['project:1/2', page, 'enter'],
			['task:3', page, 'enter'],
		]);
	});

	it('starts all of a cold navigation’s loaders in one tick', async () => {
		const { data } = await atTask3();
		await click('l-7');
		expect(data.keys().slice(3)).toEqual(['org:5', 'project:5/6', 'task:7']);
		holds('Task 3');
		await data.resolve('org', { org: '5' });
		await data.resolve('project', { org: '5', project: '6' });
		await data.resolve('task', { task: '7' });
		expect($('.org')?.getAttribute('data-org')).toBe('5');
		expect($('.task')?.textContent).toBe('Task 7');
	});

	it('disposes an unshown entry after gcTime, so a revisit loads again', async () => {
		const ctx = await mount('/org/1/project/2/task/3', { staleTime: 60_000, gcTime: 50 });
		await ctx.data.resolve('org', { org: '1' });
		await ctx.data.resolve('project', { org: '1', project: '2' });
		await ctx.data.resolve('task', { task: '3' });
		await click('l-4');
		await ctx.data.resolve('task', { task: '4' });
		await act(() => clock.advance(80));
		await click('l-3');
		expect(ctx.data.keys().slice(4)).toEqual(['task:3']);
	});

	it('leaves modified clicks to the browser', async () => {
		const { data } = await atTask3();
		const link = $('#l-4') as HTMLAnchorElement;
		expect(link.getAttribute('href')).toBe('/org/1/project/2/task/4');
		let defaultPrevented: boolean | undefined;
		container!.addEventListener('click', (e) => {
			defaultPrevented = e.defaultPrevented;
			e.preventDefault();
		});
		await act(() => link.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true })));
		expect(defaultPrevented).toBe(false);
		expect(data.keys()).toHaveLength(3);
	});
});
