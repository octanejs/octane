import { afterEach, describe, expect, it } from 'vitest';
import { startTransition } from '../src/index.js';
import { act, mount } from './_helpers';
import {
	Both,
	Hidden,
	HiddenPageKey,
	MemoOrders,
	Nested,
	Orders,
	OwnKey,
	OwnRequest,
	PageKey,
	type Setters,
} from './_fixtures/stale-request.tsrx';

let page: ReturnType<typeof mount> | undefined;
afterEach(() => {
	page?.unmount();
	page = undefined;
});

/** A page whose data arrives when the test says so. A key in `uncached` loads in each render. */
function open(component: any, body?: any, uncached: string[] = []) {
	const requests = new Map<string, PromiseWithResolvers<string>[]>();
	const load = (key: string) => {
		const made = requests.get(key) ?? [];
		requests.set(key, made);
		if (made.length === 0 || uncached.includes(key)) made.push(Promise.withResolvers<string>());
		return made.at(-1)!.promise;
	};
	const set = {} as Setters;
	const { container } = (page = mount(component, { load, set, body }));
	return {
		set: (name: keyof Setters, value: string) => act(() => set[name](value)),
		/** The first request for each key gets its data. */
		arrive: (...keys: string[]) =>
			act(async () => {
				for (const key of keys) {
					if (!requests.has(key)) load(key);
					const [first] = requests.get(key)!;
					first.resolve('data ' + key);
					await first.promise;
				}
			}),
		/** The same in a click. In an app with transitions the render then waits for a task. */
		arriveInClick: async (key: string) => {
			startTransition(() => {});
			set.clicked = () => requests.get(key)![0].resolve('data ' + key);
			container.querySelector('button')!.click();
			await new Promise((done) => setTimeout(done, 20));
		},
		text: (tag: string) => container.querySelector(tag)?.textContent,
	};
}

describe('a key that changes while a component before its reader waits', () => {
	describe.each([
		['a state inside the @try', OwnKey],
		['a state above the @try', PageKey],
	])('%s', (_, component) => {
		it.each([
			['the old data first', ['a', 'total', 'b']],
			['the old data last', ['total', 'b', 'a']],
			['the old data in between', ['total', 'a', 'b']],
		])('shows the new data, %s', async (_order, order) => {
			const { set, arrive, text } = open(component, Orders);
			await set('key', 'a');
			await set('total', 'total');
			await set('key', 'b');
			for (const key of order) await arrive(key);
			expect(text('i')).toBe('b:data b');
			expect(text('b')).toBe('data total');
			expect(text('p')).toBeUndefined();
		});

		it('shows the new data of a component with two requests', async () => {
			const { set, arrive, text } = open(component, Both);
			await set('key', 'a');
			await set('total', 'total');
			await set('key', 'b');
			await arrive('total', 'a1', 'a2');
			await arrive('b1', 'b2');
			expect(text('i')).toBe('b:data b1+data b2');
		});
	});

	it('shows the new data of the component that has the key', async () => {
		const { set, arrive, text } = open(OwnRequest);
		await set('key', 'a');
		await set('total', 'total');
		await set('key', 'b');
		await arrive('total', 'a');
		await arrive('b');
		expect(text('i')).toBe('b:data b');
	});

	it.each([
		['a state inside it', Hidden],
		['a state above it', HiddenPageKey],
	])('shows the new data when a hidden Activity opens, %s', async (_, component) => {
		const { set, arrive, text } = open(component, MemoOrders);
		await set('key', 'a');
		await set('total', 'total');
		await set('key', 'b');
		await arrive('total', 'a', 'b');
		await set('mode', 'visible');
		expect(text('i')).toBe('b:data b');
		expect(text('b')).toBe('data total');
	});
});

it.each([
	['a state inside the @try', OwnKey],
	['a state above the @try', PageKey],
	['a @try inside another one', Nested],
	['a hidden Activity', Hidden],
])('keeps a request that a later render does not reach, %s', async (_, component) => {
	const { set, arrive, text } = open(component, Orders, ['b']);
	await set('key', 'a');
	await arrive('a');
	await set('key', 'b');
	await set('total', 'total');
	if (component !== Hidden) await set('page', 'again');
	await arrive('total');
	await arrive('b');
	expect(text('i')).toBe('b:data b');
});

it('keeps such a request when the other data arrives in a click', async () => {
	const { set, arrive, arriveInClick, text } = open(OwnKey, Orders, ['b']);
	await set('key', 'a');
	await arrive('a');
	await set('key', 'b');
	await set('total', 'total');
	await arriveInClick('total');
	await arrive('b');
	expect(text('i')).toBe('b:data b');
});
