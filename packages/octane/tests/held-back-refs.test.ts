import { afterAll, afterEach, expect, it } from 'vitest';
import { act } from './_helpers';
import { createRoot, flushSync, startTransition } from '../src/index.js';
import { type PageProps, scope, Tab, Waits } from './_fixtures/held-back-refs.tsrx';

let close = () => {};
afterEach(() => close());
afterAll(() => scope.dispose());

const ways = {
	sync: (work: () => void) => flushSync(work),
	transition: (work: () => void) => startTransition(work),
	plain: (work: () => void) => work(),
};
const cases = (['mounts', 'shows again'] as const).flatMap((when) =>
	(['waits', 'is hidden'] as const).flatMap((then) =>
		(Object.keys(ways) as Array<keyof typeof ways>).map((way) => ({ when, then, way })),
	),
);

// The first ref renders the root again, so the second one waits for that render.
it.each(cases)(
	'attaches a ref once if its content $when and a ref before it renders the root, so it $then ($way)',
	async ({ when, then, way }) => {
		const log: string[] = [];
		const Page = then === 'waits' ? Waits : Tab;
		const data = Promise.withResolvers<string>();
		const earlier = Promise.withResolvers<string>();
		const container = document.body.appendChild(document.createElement('div'));
		const root = createRoot(container);
		close = () => {
			root.unmount();
			container.remove();
		};
		let again = false;
		const props: PageProps = {
			first(element) {
				log.push(element ? '+ first' : '- first');
				if (!element || !again) return;
				again = false;
				root.render(Page, { ...props, data: data.promise, hidden: true });
			},
			second: (element) => void log.push(element ? '+ second' : '- second'),
		};
		const hide = then === 'waits' ? { data: earlier.promise } : { hidden: true };
		if (when === 'shows again') {
			await act(() => root.render(Page, props));
			await act(() => root.render(Page, { ...props, ...hide }));
			log.length = 0;
		}
		again = true;
		await act(() => ways[way](() => root.render(Page, props)));
		expect(log).toEqual(['+ first', '- first']);
		log.length = 0;
		await act(() => {
			data.resolve('data');
			ways[way](() => root.render(Page, { ...props, data: data.promise }));
		});
		expect(log).toEqual(['+ first', '+ second']);
	},
);
