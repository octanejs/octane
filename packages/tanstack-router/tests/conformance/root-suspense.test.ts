import { act } from 'octane';
import { describe, expect, it } from 'vitest';
import { mount } from '../_helpers';
import {
	makeRootRouter,
	PreconfiguredRouterProvider,
	RouterProvider,
	waiting,
} from '../_fixtures/root-suspense.tsrx';

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => (resolve = done));
	return { promise, resolve };
}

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
		expect(router.state.matches[0].status).toBe('pending');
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
});
