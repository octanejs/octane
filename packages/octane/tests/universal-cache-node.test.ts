// @vitest-environment node
// Behavioral ports from react/react#38698:
// https://github.com/react/react/blob/e1dc39a000fdca480a56ed38ea9fbb25c1729037/packages/react-reconciler/src/__tests__/ReactClientCache-test.js
import { expect, it, onTestFinished } from 'vitest';
// Vite redirects the bare package to the server entry in Node. Exercise both.
import { cache as sharedCache } from 'octane';
import { createElement as h, renderToStaticMarkup } from 'octane/server';
import { cache as clientCache } from '../src/index.js';
import {
	cache,
	cacheSignal,
	createContext,
	createObjectContainer,
	createObjectDriver,
	createUniversalRoot,
	defineUniversalComponent,
	startTransition,
	universalPlan,
	universalValue,
	use,
	useState,
} from 'octane/universal/native';

const plan = universalPlan('object', { kind: 'host', type: 'row', bindings: [['title', 0]] });
const Value = defineUniversalComponent('object', ({ read }: { read: () => string }) =>
	universalValue(plan, [read() + '/' + read()]),
);

function nativeView() {
	const container = createObjectContainer();
	const root = createUniversalRoot(container, createObjectDriver(), {
		scheduleTask: queueMicrotask,
	});
	onTestFinished(() => root.unmount());
	return {
		render: (read: () => string) => root.render(Value, { read }),
		text: () => container.children[0].props['title'],
	};
}

it.each([
	['shared', sharedCache],
	['client', clientCache],
	['native', cache],
] as const)(
	'deduplicates %s calls inside a render but not outside rendering or after commit',
	(_, wrap) => {
		const view = nativeView();
		let version = 0;
		const read = wrap(() => 'A' + ++version);
		view.render(read);
		expect(view.text()).toBe('A1/A1');
		view.render(read);
		expect(view.text()).toBe('A2/A2');
		expect(read()).toBe('A3');
		expect(read()).toBe('A4');
	},
);

// ReactClientCache-test.js:528,543. The first root can suspend before
// either root has called the cached function.
it.each([true, false])(
	'shares a transition across native roots until commit (preload: %s)',
	async (preload) => {
		const first = nativeView();
		const second = nativeView();
		let version = 0;
		const read = cache(() => 'A' + ++version);
		const gate = Promise.withResolvers<void>();
		startTransition(() => {
			if (preload) read();
			first.render(() => {
				use(gate.promise);
				return read();
			});
			second.render(read);
		});
		expect(second.text()).toBe('A1/A1');
		gate.resolve();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect([first.text(), second.text()]).toEqual(['A1/A1', 'A1/A1']);
		first.render(read);
		expect(first.text()).toBe('A2/A2');
	},
);

it('reuses a pending native result in another transition until the first root finishes', async () => {
	const first = nativeView();
	const second = nativeView();
	const gate = Promise.withResolvers<void>();
	let version = 0;
	const read = cache(() => 'A' + ++version);
	startTransition(() => {
		first.render(() => {
			const title = read();
			use(gate.promise);
			return title;
		});
	});
	expect(version).toBe(1);
	let preload: string | undefined;
	startTransition(() => {
		preload = read();
		second.render(read);
	});
	expect([preload, second.text()]).toEqual(['A1', 'A1/A1']);
	gate.resolve();
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(first.text()).toBe('A1/A1');
	startTransition(() => {
		second.render(read);
	});
	expect(second.text()).toBe('A2/A2');
});

it('isolates server requests nested in a Universal transition', () => {
	let version = 0;
	const read = clientCache(() => ++version);
	const Page = () => h('b', null, read() + '/' + read());
	startTransition(() => {
		expect(read()).toBe(1);
		expect(renderToStaticMarkup(Page).html).toBe('<b>2/2</b>');
		expect(renderToStaticMarkup(Page).html).toBe('<b>3/3</b>');
		expect(read()).toBe(1);
	});
});

it('rejects hooks and use inside a cached function', () => {
	const theme = createContext('dark');
	const state = cache(() => String(useState(0)[0]));
	const context = clientCache(() => use(theme));
	const view = nativeView();
	expect(() => view.render(state)).toThrow(/cache/i);
	expect(() => view.render(context)).toThrow(/cache/i);
});

it('returns no abort signal for a client cache', () => {
	expect(cacheSignal()).toBeNull();
});
