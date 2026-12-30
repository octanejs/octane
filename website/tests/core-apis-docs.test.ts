// Focused contract for the newcomer-oriented Core APIs guide. This file owns
// the route's learning structure, local navigation, and real interactive
// examples so the unusually large page does not need duplicate generic smoke
// coverage. Its timeout absorbs the website job's background build contention
// without serializing that build and this test.
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, waitFor, within } from '@octanejs/testing-library';
import { RouterProvider, createMemoryHistory } from '@octanejs/tanstack-router/compiled';
import { getRouter } from '../src/router.ts';
import { expectRegisteredHeadings } from './support/doc-headings.ts';
import { docs } from '../src/content/docs.ts';

afterEach(cleanup);

async function renderCoreApis() {
	const router = getRouter({
		history: createMemoryHistory({ initialEntries: ['/docs/core-apis'] }),
	});
	await router.load();
	const utils = render(RouterProvider as any, { props: { router } });
	await waitFor(() => {
		if (!utils.container.querySelector('.doc-hero')) {
			throw new Error('Core APIs document not committed');
		}
	});
	return utils;
}

// Mount the real docs route once, then verify its learning structure and every
// embedded demo through that single integration boundary.
describe('Core APIs documentation', () => {
	it('presents a concept-first guide with complete navigation and interactive examples', async () => {
		const { container } = await renderCoreApis();
		const coreDoc = docs.find((doc) => doc.slug === 'core-apis')!;
		const sections = coreDoc.sections ?? [];

		expect(container.querySelectorAll('.prose h1')).toHaveLength(1);
		expect(container.querySelector('.prose h1')?.textContent).toBe('Core APIs');
		expect(container.querySelector('.doc-lede')?.textContent).toContain('starting from zero');
		expect(container.textContent).toContain('No React experience needed');

		const toc = container.querySelector('nav[aria-label="On this page"]')!;
		const tocLinks = Array.from(toc.querySelectorAll<HTMLAnchorElement>('a'));
		expect(tocLinks).toHaveLength(sections.length);
		for (const [index, section] of sections.entries()) {
			expect(tocLinks[index]?.getAttribute('href')).toBe(`#${section.id}`);
			expect(tocLinks[index]?.textContent).toContain(section.title);
			// Each TOC entry anchors a real heading at its declared level (h2 by
			// default, h3 for nested subsections).
			const tag = section.level === 3 ? 'h3' : 'h2';
			expect(container.querySelector(`${tag}#${section.id}`)).toBeTruthy();
		}
		// This guide is excluded from the generic smoke sweep, so it carries the
		// heading→registry direction itself: an `<h2>` no entry names is missing
		// from this table of contents and from what the MCP server serves.
		expectRegisteredHeadings(container, coreDoc);
		expect(container.querySelector('h2#behavior-only-roots')?.textContent).toBe(
			'Behavior-only roots and external ownership',
		);
		expect(toc.querySelector('a[href="#behavior-only-roots"]')?.textContent).toContain(
			'Behavior-only roots and external ownership',
		);
		expect(container.textContent).toContain('same original native');
		expect(container.textContent).toContain('preserveDOM');

		expect(container.querySelectorAll('.topic-grid a')).toHaveLength(7);
		expect(container.querySelectorAll('[data-demo]')).toHaveLength(9);
		for (const id of [
			'state',
			'lists',
			'refs-effects',
			'data',
			'transition',
			'deferred-value',
			'view-transitions',
			'form',
			'portal',
		]) {
			expect(container.querySelector(`[data-demo="${id}"]`)).toBeTruthy();
		}
		for (const id of [
			'use-linked-state',
			'strong-mode',
			'use-lazy-ref',
			'use-sync-external-store',
			'use-layout-snapshot',
			'hydrate-when',
			'hydrate-split',
			'hydrate-prefetch',
			'use-transition',
			'use-deferred-value',
			'view-transitions',
			'create-portal',
			'worker-how-it-works',
			'worker-context-and-streaming',
			'worker-parallel-and-isolation',
			'when-to-use-worker-modules',
		]) {
			expect(container.querySelector(`h3#${id}`)).toBeTruthy();
		}
		expect(container.querySelector('h2#worker-modules')?.textContent).toBe('Worker modules');
		expect(toc.querySelector('a[href="#worker-modules"]')?.textContent).toContain('Worker modules');
		expect(container.querySelectorAll('.doc-callout')).toHaveLength(4);
		expect(container.querySelectorAll('details.deep-dive')).toHaveLength(2);
		expect(container.querySelector('details.challenge')).toBeTruthy();

		const highlightedSource = Array.from(container.querySelectorAll('pre.shiki')).map(
			(block) => block.textContent ?? '',
		);
		for (const marker of ['<<<<<<<', '=======', '>>>>>>>']) {
			expect(highlightedSource.some((source) => source.includes(marker))).toBe(false);
		}
		expect(highlightedSource.some((source) => source.includes('export function Counter()'))).toBe(
			true,
		);
		expect(
			highlightedSource.some((source) => source.includes('<title>{props.title}</title>')),
		).toBe(true);
		expect(highlightedSource.some((source) => source.includes('document.title'))).toBe(false);
		expect(
			highlightedSource.some((source) => source.includes('export function ShortcutSearch()')),
		).toBe(true);
		expect(highlightedSource.some((source) => source.includes('createRoot(container)'))).toBe(true);
		expect(highlightedSource.some((source) => source.includes('renderToString(App'))).toBe(true);
		for (const sourceMarker of [
			'useLinkedState(props.user.id, () => props.user.name)',
			"'use strong';",
			'nextItems.find((item) => item.id === previous?.value?.id)',
			'export function NetworkStatus()',
			'<Hydrate when={visible({ rootMargin:',
			'<Hydrate when={idle()} split={false}>',
			'<Hydrate when={interaction()} prefetch={idle()}>',
			'<Hydrate split={false} when={never()}>',
			"import { attachBehaviorRoot } from 'octane/behavior';",
			'root.registerExternalRange(article,',
			'root.registerBehavior({',
			'const [isPending, startTransition] = useTransition();',
			'const deferredQuery = useDeferredValue(query);',
			'<ViewTransition enter="notice-in" exit="notice-out">',
			'createPortal(',
			'module worker {',
			"import { summarize } from 'worker';",
			'export const resize = pooled(',
		]) {
			expect(highlightedSource.some((source) => source.includes(sourceMarker))).toBe(true);
		}

		const apiRows = Array.from(container.querySelectorAll('.api-index-card li'));
		expect(apiRows.length).toBeGreaterThan(30);
		for (const row of apiRows) {
			expect(row.querySelector(':scope > p')).toBeNull();
			expect(row.querySelector(':scope > code')).toBeTruthy();
			expect(row.querySelector(':scope > span')).toBeTruthy();
		}
		const groupedApiCodeCount = (needle: string) =>
			apiRows.find((row) => row.textContent?.includes(needle))?.querySelectorAll(':scope > code')
				.length;
		expect(groupedApiCodeCount('useContext')).toBe(2);
		expect(groupedApiCodeCount('addTransitionType')).toBe(2);
		expect(groupedApiCodeCount('isChildrenBlock')).toBe(3);
		expect(
			apiRows.some((row) => row.querySelector(':scope > code')?.textContent === 'Hydrate'),
		).toBe(true);
		expect(
			apiRows.some(
				(row) => row.querySelector(':scope > code')?.textContent === 'attachBehaviorRoot',
			),
		).toBe(true);
		for (const api of [
			'useLinkedState',
			'useLazyRef',
			'useLayoutSnapshot',
			'useTrackedLayoutSnapshot',
		]) {
			expect(
				apiRows.some((row) => row.querySelector(':scope > code')?.textContent === api),
				api,
			).toBe(true);
		}
		expect(groupedApiCodeCount('pooled')).toBe(2);
		// The Strong summary and the replacement hooks link to the Strong guide.
		for (const href of [
			'/docs/strong-mode',
			'/docs/strong-mode#recipe-lazy-ref',
			'/docs/strong-mode#recipe-layout-measurement',
		]) {
			expect(container.querySelector(`.prose a[href="${href}"]`), href).toBeTruthy();
		}

		const active = container.querySelector(
			'a.sidebar-link[href="/docs/core-apis"][data-status="active"]',
		);
		expect(active).toBeTruthy();
		expect(active?.getAttribute('aria-current')).toBe('page');
		// Pagination follows the docsMeta order; CLI closes out "Start here".
		expect(container.querySelector('.pagination-link.previous')?.getAttribute('href')).toBe(
			'/docs/cli',
		);
		expect(container.querySelector('.pagination-link.next')?.getAttribute('href')).toBe(
			'/docs/signals',
		);

		{
			const demo = container.querySelector<HTMLElement>('[data-demo="transition"]')!;
			const dashboard = within(demo);
			const overview = dashboard.getByRole('tab', { name: 'Overview' });
			const activity = dashboard.getByRole('tab', { name: 'Activity' });
			const region = demo.querySelector<HTMLElement>('section[aria-busy]')!;

			expect(demo.querySelector('[data-report]')?.getAttribute('data-report')).toBe('overview');
			expect(overview.getAttribute('aria-selected')).toBe('true');
			expect(overview.getAttribute('class')).toContain('demo-tab-selected');
			fireEvent.click(activity);

			await waitFor(() =>
				expect(demo.querySelector('.transition-status')?.textContent).toBe(
					'Loading Activity — Overview stays on screen.',
				),
			);
			expect(region.getAttribute('aria-busy')).toBe('true');
			expect(demo.querySelector('[data-report]')?.getAttribute('data-report')).toBe('overview');
			expect(overview.getAttribute('aria-selected')).toBe('true');
			expect(activity.getAttribute('aria-selected')).toBe('false');
			expect(activity.getAttribute('class')).toContain('demo-tab-pending');
			expect(demo.querySelector('.data-loading')).toBeNull();

			await waitFor(
				() =>
					expect(demo.querySelector('[data-report]')?.getAttribute('data-report')).toBe('activity'),
				{ timeout: 2000 },
			);
			expect(region.getAttribute('aria-busy')).toBe('false');
			expect(activity.getAttribute('aria-selected')).toBe('true');
			expect(activity.getAttribute('class')).toContain('demo-tab-selected');
			expect(demo.querySelector('.transition-status')?.textContent).toBe('Activity is ready.');
		}

		{
			const demo = container.querySelector<HTMLElement>('[data-demo="deferred-value"]')!;
			const input = within(demo).getByRole('searchbox', {
				name: 'Search products',
			}) as HTMLInputElement;

			expect(demo.querySelectorAll('.product-result')).toHaveLength(6);
			fireEvent.input(input, { target: { value: 'camera' } });
			expect(input.value).toBe('camera');

			await waitFor(() => expect(demo.querySelector('.search-updating')).toBeTruthy());
			expect(demo.querySelector('.product-results')?.getAttribute('data-stale')).toBe('true');
			expect(demo.querySelectorAll('.product-result')).toHaveLength(6);

			await waitFor(() => expect(demo.querySelectorAll('.product-result')).toHaveLength(2), {
				timeout: 2000,
			});
			expect(demo.querySelector('.search-summary')?.textContent).toContain('“camera”');
			expect(demo.querySelector('.search-updating')).toBeNull();
			expect(
				Array.from(demo.querySelectorAll('.product-result')).map((item) => item.textContent),
			).toEqual(['Pocket cameraCategory: Photography', 'Camera shoulder bagCategory: Photography']);
		}

		{
			const demo = container.querySelector('[data-demo="state"]')!;
			const count = demo.querySelector('.demo-count')!;
			const buttons = Array.from(demo.querySelectorAll<HTMLButtonElement>('button'));
			const remove = buttons.find((button) => button.textContent?.includes('Remove one'))!;
			const add = buttons.find((button) => button.textContent?.includes('Add one'))!;

			expect(count.textContent).toBe('0');
			expect(remove.disabled).toBe(true);

			fireEvent.click(add);
			await waitFor(() => expect(count.textContent).toBe('1'));
			expect(remove.disabled).toBe(false);

			fireEvent.click(remove);
			await waitFor(() => expect(count.textContent).toBe('0'));
			expect(remove.disabled).toBe(true);
		}

		{
			const demo = container.querySelector<HTMLElement>('[data-demo="lists"]')!;
			const packing = within(demo);
			const status = demo.querySelector('.packing-summary')!;
			const passport = packing.getByRole('checkbox', { name: 'Passport' }) as HTMLInputElement;
			const clear = Array.from(demo.querySelectorAll<HTMLButtonElement>('button')).find((button) =>
				button.textContent?.includes('Clear list'),
			)!;
			const restore = Array.from(demo.querySelectorAll<HTMLButtonElement>('button')).find(
				(button) => button.textContent?.includes('Restore list'),
			)!;

			expect(status.textContent).toContain('1 of 3 packed');
			expect(passport.checked).toBe(false);
			expect(packing.queryByRole('button', { name: /^(Pack|Unpack) / })).toBeNull();

			fireEvent.click(passport);
			await waitFor(() => expect(status.textContent).toContain('2 of 3 packed'));
			expect(passport.checked).toBe(true);

			const notebook = packing.getByRole('checkbox', { name: 'Notebook' }) as HTMLInputElement;
			fireEvent.click(notebook);
			await waitFor(() => expect(status.textContent).toContain('Everything is packed.'));
			expect(notebook.checked).toBe(true);

			fireEvent.click(clear);
			await waitFor(() => expect(status.textContent).toContain('Your list is empty.'));
			expect(demo.querySelector('.packing-empty')?.textContent).toContain('No items yet');
			expect(clear.disabled).toBe(true);

			fireEvent.click(restore);
			await waitFor(() => expect(demo.querySelectorAll('.packing-item')).toHaveLength(3));
			expect(status.textContent).toContain('1 of 3 packed');
			expect(
				(packing.getByRole('checkbox', { name: 'Passport' }) as HTMLInputElement).checked,
			).toBe(false);
			expect((packing.getByRole('checkbox', { name: 'Charger' }) as HTMLInputElement).checked).toBe(
				true,
			);
		}

		{
			const demo = container.querySelector('[data-demo="refs-effects"]')!;
			const search = demo.querySelector<HTMLInputElement>('#core-api-search')!;
			const focusButton = Array.from(demo.querySelectorAll<HTMLButtonElement>('button')).find(
				(button) => button.textContent?.includes('Focus search'),
			)!;

			fireEvent.click(focusButton);
			expect(document.activeElement).toBe(search);
			search.blur();

			fireEvent.keyDown(window, { key: '/' });
			await waitFor(() => expect(document.activeElement).toBe(search));
			expect(demo.querySelector('.shortcut-note')?.textContent).toContain('shortcut focused');

			const formInput = container.querySelector<HTMLInputElement>('#core-api-profile-name')!;
			formInput.focus();
			fireEvent.keyDown(formInput, { key: '/' });
			expect(document.activeElement).toBe(formInput);
		}

		{
			const demo = container.querySelector('[data-demo="data"]')!;
			const stage = demo.querySelector('.data-stage')!;
			const load = Array.from(demo.querySelectorAll<HTMLButtonElement>('button')).find((button) =>
				button.textContent?.includes('Load profile'),
			)!;

			expect(stage.getAttribute('role')).toBe('status');
			expect(stage.getAttribute('aria-atomic')).toBe('true');
			fireEvent.click(load);
			const loading = await waitFor(() => {
				const pending = demo.querySelector('.data-loading');
				expect(pending).toBeTruthy();
				return pending!;
			});
			expect(loading.hasAttribute('role')).toBe(false);
			await waitFor(
				() => expect(demo.querySelector('.profile-card')?.textContent).toContain('Ada Lovelace'),
				{ timeout: 2000 },
			);
			const profile = demo.querySelector('.profile-card')!;
			expect(profile.tagName).toBe('ARTICLE');
			expect(profile.hasAttribute('role')).toBe(false);
		}

		{
			const demo = container.querySelector('[data-demo="form"]')!;
			const form = demo.querySelector('form')!;
			const input = demo.querySelector<HTMLInputElement>('input[name="name"]')!;
			const submit = demo.querySelector<HTMLButtonElement>('button[type="submit"]')!;
			const result = demo.querySelector('.form-result')!;

			expect(input.value).toBe('Ada Lovelace');
			expect(result.textContent).toContain('Save the name above');
			fireEvent.input(input, { target: { value: '' } });
			fireEvent.submit(form);
			await waitFor(() => expect(result.textContent).toContain('Enter a name'));

			fireEvent.input(input, { target: { value: 'Grace Hopper' } });
			fireEvent.submit(form);
			await waitFor(() => expect(submit.textContent).toContain('Saving'));
			expect(submit.disabled).toBe(true);
			await waitFor(() => expect(result.textContent).toContain('Saved Grace Hopper.'));
			expect(submit.disabled).toBe(false);
		}

		{
			const demo = container.querySelector<HTMLElement>('[data-demo="view-transitions"]')!;
			const cardToggle = demo.querySelector<HTMLButtonElement>('#vt-toggle-card')!;
			const heroToggle = demo.querySelector<HTMLButtonElement>('#vt-toggle-hero')!;
			const details = within(demo).getByRole('tab', { name: 'Details' });

			expect(cardToggle.textContent).toContain('Remove card');
			fireEvent.click(cardToggle);
			await waitFor(() => expect(cardToggle.textContent).toContain('Add card'));

			fireEvent.click(heroToggle);
			await waitFor(() => expect(demo.querySelector('.vtdemo-hero-big')).toBeTruthy());

			fireEvent.click(details);
			await waitFor(() => expect(demo.querySelector('.vtdemo-panel')?.textContent).toBe('Details'));

			const emittedStyles = Array.from(document.querySelectorAll('style'))
				.map((style) => style.textContent ?? '')
				.join('\n');
			expect(emittedStyles).toContain('::view-transition-old(.vt-pop-out)');
			expect(emittedStyles).toContain('::view-transition-new(.vt-slide-fwd)');
		}

		{
			const demo = container.querySelector<HTMLElement>('[data-demo="portal"]')!;
			const logicalParent = demo.querySelector<HTMLElement>('.portal-demo-parent')!;
			const target = demo.querySelector<HTMLElement>('.portal-demo-layer')!;
			const result = demo.querySelector('.portal-demo-result')!;

			fireEvent.click(within(demo).getByRole('button', { name: 'Show saved toast' }));
			await waitFor(() => expect(target.querySelector('.portal-demo-toast')).toBeTruthy());

			const dismiss = within(target).getByRole('button', { name: 'Dismiss' });
			expect(target.contains(dismiss)).toBe(true);
			expect(logicalParent.contains(dismiss)).toBe(false);
			fireEvent.click(dismiss);

			await waitFor(() => expect(target.querySelector('.portal-demo-toast')).toBeNull());
			expect(result.textContent).toContain('logical parent: 1');
		}

		{
			const mobileToggle = container.querySelector<HTMLButtonElement>('.sidebar-mobile-toggle')!;
			const sidebar = container.querySelector<HTMLElement>('#docs-sidebar-nav')!;
			const nextGuide = sidebar.querySelector<HTMLAnchorElement>('a[href="/docs/tsrx-vs-tsx"]')!;

			expect(container.querySelectorAll('.sidebar-mobile-toggle')).toHaveLength(1);
			expect(mobileToggle.textContent).toContain('Documentation');
			fireEvent.click(mobileToggle);
			expect(mobileToggle.getAttribute('aria-expanded')).toBe('true');
			fireEvent.click(nextGuide);

			await waitFor(() => {
				if (container.querySelector('.prose h1')?.textContent !== 'TSRX vs TSX/JSX') {
					throw new Error('next guide not committed');
				}
			});
			expect(mobileToggle.getAttribute('aria-expanded')).toBe('false');
		}
	}, 60_000);
});
