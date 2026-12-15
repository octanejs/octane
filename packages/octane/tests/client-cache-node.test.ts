// @vitest-environment node
// Behavioral ports from react/react#38698, ReactServerRendering-test.js:31,43.
import { expect, it, onTestFinished, vi } from 'vitest';
// The Node test environment resolves bare octane imports for SSR.
import { cache, startTransition } from '../src/index.js';
import { cache as serverCache } from 'octane/server';
import {
	cache as nativeCache,
	cacheSignal,
	createObjectContainer,
	createObjectDriver,
	createUniversalRoot,
	defineUniversalComponent,
	startTransition as startNativeTransition,
	universalComponent,
	universalPlan,
	universalValue,
	use,
	useState,
} from 'octane/universal/native';
import { deferred } from './_fixtures/signals-async-controls.js';

it('can call a cached function in Node after loading the client renderer', async () => {
	const read = cache(() => 42);
	expect(read()).toBe(42);
	let value;
	startTransition(() => {
		value = read();
	});
	expect(value).toBe(42);
	await Promise.resolve();
});

it('keeps calls outside a render uncached in Node', () => {
	const client = cache(() => ({}));
	const native = nativeCache(() => ({}));
	const server = serverCache(() => ({}));
	expect(client()).not.toBe(client());
	expect(native()).not.toBe(native());
	expect(server()).not.toBe(server());
	expect(cacheSignal()).toBeNull();
});

const plan = universalPlan('object', { kind: 'host', type: 'value', bindings: [['value', 0]] });

function nativeRoot() {
	const container = createObjectContainer();
	const root = createUniversalRoot(container, createObjectDriver());
	onTestFinished(() => root.unmount());
	return { root, values: () => container.children.map((child) => child.props.value) };
}

it.each([false, true])(
	'shares a result across sibling readers in a windowless client render (preload: %s)',
	(preload) => {
		const { root, values } = nativeRoot();
		let version = 0;
		const read = cache(() => ++version);
		const Reader = defineUniversalComponent('object', () => universalValue(plan, [read()]));
		const Pair = defineUniversalComponent('object', (props: { turn: number }) => [
			universalComponent('object', Reader, props),
			universalComponent('object', Reader, props),
		]);
		if (preload) {
			startNativeTransition(() => {
				expect(read()).toBe(1);
				root.render(Pair, { turn: 1 });
			});
		} else {
			root.render(Pair, { turn: 1 });
		}
		expect(values()).toEqual([1, 1]);
		root.render(Pair, { turn: 2 });
		expect(values()).toEqual([2, 2]);
	},
);

it('shares native transition reads after await and releases them on commit', async () => {
	const { root, values } = nativeRoot();
	let show!: (visible: boolean) => void;
	let version = 0;
	const read = nativeCache(() => ++version);
	const Reader = defineUniversalComponent('object', () => {
		const [visible, setVisible] = useState(false);
		show = setVisible;
		return universalValue(plan, [visible ? read() : 0]);
	});
	root.render(Reader, undefined);
	const preloads: number[] = [];
	startNativeTransition(async () => {
		preloads.push(read());
		await Promise.resolve();
		preloads.push(read());
		show(true);
	});
	await vi.waitFor(() => expect(values()).toEqual([1]));
	expect(preloads).toEqual([1, 1]);
	expect(read()).toBe(2);
});

it('keeps the native transition when the first root suspends before reading', async () => {
	const first = nativeRoot();
	const second = nativeRoot();
	const gate = deferred<void>();
	let version = 0;
	const read = nativeCache(() => ++version);
	const Reader = defineUniversalComponent('object', ({ wait }: { wait: boolean }) => {
		if (wait) use(gate.promise);
		return universalValue(plan, [read()]);
	});
	startNativeTransition(() => {
		first.root.render(Reader, { wait: true });
		second.root.render(Reader, { wait: false });
	});
	expect(first.values()).toEqual([]);
	expect(second.values()).toEqual([1]);
	gate.resolve();
	await vi.waitFor(() => expect(first.values()).toEqual([1]));
	expect(read()).toBe(2);
});

it('reuses the promise on a native retry and starts fresh after commit', async () => {
	const { root, values } = nativeRoot();
	const first = deferred<string>();
	const second = deferred<string>();
	let requests = 0;
	const read = nativeCache(() => (++requests === 1 ? first.promise : second.promise));
	const Reader = defineUniversalComponent('object', () => universalValue(plan, [use(read())]));
	for (const [turn, gate, value] of [
		[1, first, 'A'],
		[2, second, 'B'],
	] as const) {
		expect(root.render(Reader, { turn }).status).toBe('suspended');
		gate.resolve(value);
		await vi.waitFor(() => expect(values()).toEqual([value]));
		expect(requests).toBe(turn);
	}
});

it('explains why a native hook cannot run inside a cached function', () => {
	const { root } = nativeRoot();
	const read = nativeCache(() => useState(1)[0]);
	const Reader = defineUniversalComponent('object', () => universalValue(plan, [read()]));
	expect(() => root.render(Reader, undefined)).toThrow(/Hooks.*cache\(\).*cache hit/i);
});
