import { act } from 'octane';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount } from '../_helpers';
import {
	makePagedRouter,
	makeRootRouter,
	PreconfiguredRouterProvider,
	RouterProvider,
	waiting,
} from '../_fixtures/root-suspense.tsrx';

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((done, fail) => {
		resolve = done;
		reject = fail;
	});
	return { promise, resolve, reject };
}

afterEach(() => void vi.restoreAllMocks());

// Per react-router's Matches.tsx and Match.tsx: who shows the pending UI of the root route.
describe.each([
	{ mode: 'normal', compiled: false, provider: RouterProvider },
	{ mode: 'compiled', compiled: true, provider: PreconfiguredRouterProvider },
])('a root route that waits ($mode)', ({ compiled, provider }) => {
	it.each([{ shell: true }, { shell: false }])(
		'shows its pending component while its layout waits (shell: $shell)',
		async ({ shell }) => {
			const router = makeRootRouter({ compiled, shell });
			await router.load();
			const view = mount(provider as any, { router });
			const frame = shell ? view.find('.shell') : view.container;
			const header = view.find('header') as HTMLElement;
			const answer = deferred<string>();
			waiting.answer = answer.promise;

			await act(() => view.click('.search'));
			expect(view.find('.pending').parentNode).toBe(frame);
			expect((frame as HTMLElement).style.display).toBe('');
			expect(header.style.display).toBe('none');

			await act(() => answer.resolve('found it'));
			expect(view.findAll('.pending')).toHaveLength(0);
			expect(view.find('header')).toBe(header);
			expect(header.style.display).toBe('');
			expect(view.find('output').textContent).toBe('found it');
			view.unmount();
		},
	);

	it('keeps a page from the server while its layout waits', async () => {
		const router = makeRootRouter({ compiled });
		await router.load();
		// What router-core's hydrate() sets on a page that the server rendered.
		router.ssr = { manifest: undefined };
		const view = mount(provider as any, { router });
		const header = view.find('header') as HTMLElement;
		const answer = deferred<string>();
		waiting.answer = answer.promise;

		await act(() => view.click('.search'));
		expect(view.findAll('.pending')).toHaveLength(0);
		expect(header.style.display).toBe('');
		expect(view.find('output').textContent).toBe('nothing asked');

		await act(() => answer.resolve('found it'));
		expect(view.find('header')).toBe(header);
		expect(view.find('output').textContent).toBe('found it');
		view.unmount();
	});

	it('keeps a page from the server while it loads again', async () => {
		let again = Promise.resolve();
		const router = makeRootRouter({ compiled, loader: () => again });
		await router.load();
		router.ssr = { manifest: undefined };
		const view = mount(provider as any, { router });
		const home = view.find('.home');
		const load = deferred<void>();
		again = load.promise;

		let loaded!: Promise<void>;
		await act(() => void (loaded = router.invalidate({ forcePending: true })));
		expect(router.state.isLoading).toBe(true);
		expect(view.findAll('.pending')).toHaveLength(0);
		expect(view.find('.home')).toBe(home);

		await act(async () => {
			load.resolve();
			await loaded;
		});
		expect(router.state.matches[0].status).toBe('success');
		expect(view.find('.home')).toBe(home);
		view.unmount();
	});

	it('ends the view transition to an address whose layout waits when another one loads', async () => {
		const third = deferred<{ title: string }>();
		const pages = [{ title: 'one' }, { title: 'two', later: new Promise(() => {}) }, third.promise];
		const router = makePagedRouter({
			compiled,
			shell: false,
			work: 'loader',
			load: (page) => pages[page - 1],
		});
		await router.load();
		router.ssr = { manifest: undefined };
		vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
		const view = mount(provider as any, { router });
		const title = view.find('.title');
		const go = (page: number) =>
			act(() => void router.navigate({ to: '/', search: { page } } as any));
		// A browser shows a picture of the old page until the update is done.
		let held = 0;
		(document as any).startViewTransition = (update: () => Promise<void>) => {
			held++;
			return { updateCallbackDone: update().finally(() => void held--) };
		};
		router.options.defaultViewTransition = true;
		try {
			await go(2);
			expect(held).toBe(1);
			expect(title.textContent).toBe('one, 0');

			await go(3);
			expect(router.state.isLoading).toBe(true);
			expect(held).toBe(0);
			expect(title.textContent).toBe('one, 0');

			await act(() => third.resolve({ title: 'three' }));
			expect(router.state.isLoading).toBe(false);
			expect(held).toBe(0);
			expect(view.find('.title')).toBe(title);
			expect(title.textContent).toBe('three, 0');
		} finally {
			delete (document as any).startViewTransition;
			view.unmount();
		}
	});

	// React's router renders a root without a shell before its data or its context is
	// there, and the component then fails on it. Here the page stays and can be used.
	describe.each([{ shell: true }, { shell: false }])(
		'whose component needs what it loads (shell: $shell)',
		({ shell }) => {
			const clicks = shell ? 1 : 2;
			async function open(work: 'loader' | 'beforeLoad' = 'loader') {
				let answer = deferred<{ title: string }>();
				answer.resolve({ title: 'one' });
				const router = makePagedRouter({ compiled, shell, work, load: () => answer.promise });
				await router.load();
				router.ssr = { manifest: undefined };
				vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
				const view = mount(provider as any, { router });
				const title = view.find('.title') as HTMLElement;
				await act(() => view.click('.title'));
				expect(title.textContent).toBe('one, 1');
				return {
					router,
					title,
					view,
					go: (page: number) => router.navigate({ to: '/', search: { page } } as any),
					/** Start `work`, which takes until `settle`, and look at the page meanwhile. */
					async wait(work: () => Promise<void>) {
						answer = deferred();
						let done!: Promise<void>;
						await act(() => void (done = work()));
						expect(router.state.isLoading).toBe(true);
						expect(view.findAll('.pending')).toHaveLength(shell ? 1 : 0);
						if (!shell) await act(() => view.click('.title'));
						expect(view.findAll('.failed')).toHaveLength(0);
						expect(view.find('.title')).toBe(title);
						expect(title.textContent).toBe(`one, ${clicks}`);
						expect(title.style.display).toBe(shell ? 'none' : '');
						return (settle: (current: typeof answer) => void) =>
							act(async () => {
								settle(answer);
								await done;
							});
					},
				};
			}

			it('waits for the data of another address, and goes back at once', async () => {
				const { go, title, view, wait } = await open();
				const end = await wait(() => go(2));
				await end((answer) => answer.resolve({ title: 'two' }));
				expect(view.find('.title')).toBe(title);
				expect(title.textContent).toBe(`two, ${clicks}`);
				expect(title.style.display).toBe('');
				expect(view.findAll('.pending')).toHaveLength(0);

				await act(() => go(1));
				expect(view.find('.title')).toBe(title);
				expect(title.textContent).toBe(`one, ${clicks}`);
				expect(view.findAll('.pending')).toHaveLength(0);
				view.unmount();
			});

			it('shows the error when the data of another address fails', async () => {
				const { go, view, wait } = await open();
				const end = await wait(() => go(2));
				await end((answer) => answer.reject(new Error('no page 2')));
				expect(view.find('.failed').textContent).toBe('no page 2');
				expect(view.findAll('.title, .pending')).toHaveLength(0);
				view.unmount();
			});

			it.each(['loader', 'beforeLoad'] as const)('waits while its %s runs again', async (work) => {
				const { router, title, view, wait } = await open(work);
				const end = await wait(() => router.invalidate({ forcePending: true }));
				await end((answer) => answer.resolve({ title: 'new' }));
				expect(view.find('.title')).toBe(title);
				expect(title.textContent).toBe(`new, ${clicks}`);
				expect(title.style.display).toBe('');
				expect(view.findAll('.pending')).toHaveLength(0);
				view.unmount();
			});
		},
	);
});
