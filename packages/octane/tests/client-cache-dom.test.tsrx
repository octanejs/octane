// Behavioral ports from react/react#38698 at 9898074. Line numbers refer to
// ReactDOMClientCache-test.js (DOM) and ReactClientCache-test.js (Activity).
import { expect, it, onTestFinished, vi } from 'vitest';
import {
	act,
	Activity,
	cache,
	createRoot,
	hydrateRoot,
	startTransition,
	Suspense,
	use,
	ViewTransition,
} from 'octane';
import { renderToStaticMarkup, renderToString } from 'octane/server';
import { collectGarbage } from './_helpers';
import { loadServerFixture } from './_server-fixture.js';
import { deferred } from './_server-stream.js';
import { Boundary, Value } from './_fixtures/client-cache-dom.tsrx';
import { installViewTransitionMocks } from './conformance/_helpers/view-transition-mocks';

const server = loadServerFixture<typeof import('./_fixtures/client-cache-dom.tsrx')>(
	'packages/octane/tests/_fixtures/client-cache-dom.tsrx',
);

function testRoot() {
	const container = document.createElement('div');
	document.body.append(container);
	const root = createRoot(container);
	onTestFinished(() => {
		root.unmount();
		container.remove();
	});
	return { root, container };
}

function counter() {
	let calls = 0;
	return cache(() => 'X' + ++calls);
}

type Read = () => string;
type Mode = 'visible' | 'hidden';

it('isolates a nested server render from the active client render', async () => {
	const { root, container } = testRoot();
	const read = counter();
	function pair() {
		const before = read();
		const inner = renderToStaticMarkup(() => read() + read()).html;
		return before + '/' + inner + '/' + read();
	}
	await act(() => root.render(Value, { read: pair }));
	expect(container.textContent).toBe('X1/X2X2/X1');
});

// DOM:100.
it('releases a suspended transition when its last root unmounts', async () => {
	const { root: a } = testRoot();
	const { root: b } = testRoot();
	const compute = vi.fn(() => 'X1');
	const read = cache(compute);
	const gate = deferred<void>().promise;
	await act(() =>
		startTransition(() => {
			a.render(Value, { read, after: gate });
			b.render(Value, { read, after: gate });
		}),
	);
	expect(compute).toHaveBeenCalledTimes(1);
	await act(() => a.unmount());
	read();
	expect(compute).toHaveBeenCalledTimes(1);
	await act(() => b.unmount());
	read();
	expect(compute).toHaveBeenCalledTimes(2);
});

// Keep this reader local. In development HMR holds exported components’
// disposed blocks and their suspended promises until the next hot update.
function PendingPromise({ read }: { read: () => Promise<string> }) @{
	const value = use(read());
	<span>{value as string}</span>
}

// DOM:132.
it('lets a pending cached promise be collected after unmount', async () => {
	let ref!: WeakRef<Promise<string>>;
	const read = cache(() => new Promise<string>(() => {}));
	const { root } = testRoot();
	const load = () => {
		const promise = read();
		expect(read() === promise).toBe(true);
		ref = new WeakRef(promise);
		return promise;
	};
	await act(() => startTransition(() => root.render(PendingPromise, { read: load })));
	expect(ref.deref() !== undefined).toBe(true);
	await act(() => root.unmount());
	await collectGarbage();
	expect(ref.deref()).toBeUndefined();
	expect(typeof read).toBe('function');
});

it('uses an urgent preload for hydration and releases it on commit', () => {
	const container = document.createElement('div');
	container.innerHTML = renderToString(server.Value, { read: () => 'X1' }).html;
	const original = container.querySelector('span');
	const errors: unknown[] = [];
	const read = counter();
	expect(read()).toBe('X1');
	const root = hydrateRoot(
		container,
		Value,
		{ read },
		{ onRecoverableError: (error) => errors.push(error) },
	);
	onTestFinished(() => root.unmount());
	expect(container.textContent).toBe('X1');
	expect(container.querySelector('span')).toBe(original);
	expect(errors).toEqual([]);
	expect(read()).toBe('X2');
});

it('isolates transition hydration from an urgent preload', () => {
	const container = document.createElement('div');
	container.innerHTML = renderToString(server.Value, { read: () => 'X2' }).html;
	const original = container.querySelector('span');
	const read = counter();
	expect(read()).toBe('X1');
	startTransition(() => {
		const root = hydrateRoot(container, Value, { read });
		onTestFinished(() => root.unmount());
	});
	expect(container.textContent).toBe('X2');
	expect(container.querySelector('span')).toBe(original);
});

// DOM:164,238,297.
for (const boundary of ['Suspense', 'Activity'] as const) {
	for (const mismatch of boundary === 'Activity' ? [false, true] : [false]) {
		it(`shares the mount cache while hydrating ${boundary} (mismatch=${mismatch})`, async () => {
			const container = document.createElement('div');
			const props = { pair: true, boundary };
			container.innerHTML = renderToString(server.Boundary, { ...props, read: () => 'X1' }).html;
			const [outside, inside] = container.querySelectorAll('span');
			const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
			onTestFinished(() => {
				warn.mockRestore();
			});
			if (mismatch) inside!.replaceWith(document.createElement('div'));
			const errors: unknown[] = [];
			const root = hydrateRoot(
				container,
				Boundary,
				{ ...props, read: counter() },
				{
					onRecoverableError: (error) => errors.push(error),
				},
			);
			onTestFinished(() => root.unmount());
			await act(() => {});
			expect(container.textContent).toBe('X1X1');
			if (mismatch) {
				expect(errors.length).toBeGreaterThan(0);
				expect(container.querySelectorAll('span')).toHaveLength(2);
			} else {
				expect(errors).toEqual([]);
				expect(warn).not.toHaveBeenCalled();
				expect(container.querySelectorAll('span')[0]).toBe(outside);
				expect(container.querySelectorAll('span')[1]).toBe(inside);
			}
		});
	}

	// DOM:196,214,274.
	for (const fallback of boundary === 'Suspense' ? [false, true] : [false]) {
		it(`retries ${boundary} hydration with its cached promise (fallback=${fallback})`, async () => {
			const container = document.createElement('div');
			container.innerHTML = renderToString(server.Boundary, {
				boundary,
				read: () => (fallback ? deferred<string>().promise : 'A'),
			}).html;
			const span = container.querySelector('span');
			const result = deferred<string>();
			const fetch = vi.fn(() => result.promise);
			const commit = vi.fn();
			const root = hydrateRoot(container, Boundary, { boundary, read: cache(fetch), commit });
			onTestFinished(() => root.unmount());
			await act(() => {});
			expect(fetch).toHaveBeenCalledTimes(1);
			expect(container.textContent).toBe(fallback ? 'Loading' : 'A');
			expect(commit).not.toHaveBeenCalled();
			await act(() => result.resolve('A'));
			expect(fetch).toHaveBeenCalledTimes(1);
			expect(commit).toHaveBeenCalledWith('A');
			expect(container.textContent).toBe('A');
			if (!fallback) expect(container.querySelector('span')).toBe(span);
		});
	}
}

function Hidden({
	read,
	mode,
	version,
	outside,
}: {
	read: Read;
	mode: Mode;
	version: number;
	outside?: boolean;
}) @{
	<>
		@if (outside) {
			<Value read={read} />
		}
		<Activity mode={mode}>
			<Value key={version} read={read} />
		</Activity>
	</>
}

// Activity:422,446,466. Remount the reader so reveal has to hit the cache.
it('isolates a hidden Activity, reuses its entries on reveal and releases them on commit', async () => {
	const { root, container } = testRoot();
	const read = counter();
	const render = (mode: Mode, version: number, outside = false) =>
		root.render(Hidden, { read, mode, version, outside });
	await act(() => render('hidden', 1));
	expect(container.textContent).toBe('X1');
	await act(() => startTransition(() => render('hidden', 2, true)));
	expect(container.textContent).toBe('X2X1');
	expect(container.querySelectorAll('span')[1]!.style.display).toBe('none');
	await act(() => startTransition(() => render('visible', 3)));
	expect(container.textContent).toBe('X1');
	expect(container.querySelector('span')!.style.display).toBe('');
	await act(() => startTransition(() => render('visible', 4)));
	expect(container.textContent).toBe('X3');
});

function Reveal({ read, gate }: { read: Read; gate?: Promise<void> }) @{
	<Suspense fallback={<i>Loading</i>}>
		<Activity mode={gate ? 'visible' : 'hidden'}>
			<Value read={read} before={gate} key={gate ? 1 : 0} />
		</Activity>
	</Suspense>
}

// Activity:490.
it('retains hidden entries when a reveal suspends before its first read', async () => {
	const { root, container } = testRoot();
	const read = counter();
	const gate = deferred<void>();
	await act(() => root.render(Reveal, { read }));
	expect(container.textContent).toBe('X1');
	await act(() => root.render(Reveal, { read, gate: gate.promise }));
	expect(container.querySelector('i')?.textContent).toBe('Loading');
	await act(() => gate.resolve());
	expect(container.textContent).toBe('X1');
});

function Nested({ read, mode, gate }: { read: Read; mode: Mode; gate: Promise<void> }) @{
	<Activity mode={mode}>
		<Value key={mode} read={read} />
		<Suspense fallback={<i>Loading</i>}>
			<Value read={read} after={gate} />
		</Suspense>
	</Activity>
}

// Activity:667.
it('prefers a suspended boundary’s entry to the enclosing hidden Activity’s entry', async () => {
	const { root, container } = testRoot();
	const read = counter();
	const gate = deferred<void>();
	const render = (mode: Mode) => root.render(Nested, { read, mode, gate: gate.promise });
	await act(() => render('visible'));
	expect(container.textContent).toBe('X1Loading');
	await act(() => render('hidden'));
	expect(container.textContent).toBe('X2Loading');
	await act(() => gate.resolve());
	expect(container.textContent).toBe('X2X1');
});

// Activity:696.
it('seeds a hidden Activity from another root’s pending transition', async () => {
	const { root } = testRoot();
	const other = testRoot();
	const compute = vi.fn(() => 'X1');
	const read = cache(compute);
	const gate = deferred<void>();
	await act(() => startTransition(() => root.render(Value, { read, after: gate.promise })));
	expect(compute).toHaveBeenCalledTimes(1);
	await act(() => other.root.render(Hidden, { read, mode: 'hidden', version: 1 }));
	expect(other.container.textContent).toBe('X1');
	expect(compute).toHaveBeenCalledTimes(1);
	await act(() => gate.resolve());
});

function Prerender({ read, gate }: { read: Read; gate: Promise<void> }) @{
	<Activity mode="hidden">
		<Activity mode="hidden">
			<Value read={read} after={gate} />
		</Activity>
	</Activity>
}

// Activity:724.
it('keeps the cache when nested Activities suspend on the render that hides them', async () => {
	const { root, container } = testRoot();
	const gate = deferred<void>();
	const compute = vi.fn(() => 'X1');
	await act(() => root.render(Prerender, { read: cache(compute), gate: gate.promise }));
	expect(compute).toHaveBeenCalledTimes(1);
	await act(() => gate.resolve());
	expect(container.textContent).toBe('X1');
	expect(compute).toHaveBeenCalledTimes(1);
});

function Siblings({
	read,
	firstRead,
	secondRead,
	first,
	second,
	hidden,
}: {
	read: Read;
	firstRead: Read;
	secondRead: Read;
	first: Promise<void>;
	second: Promise<void>;
	hidden: boolean;
}) @{
	<>
		<Suspense fallback={<i>First</i>}>
			<Value read={firstRead} after={first} />
		</Suspense>
		<Activity mode={hidden ? 'hidden' : 'visible'}>
			@if (hidden) {
				<Value read={read} />
			}
			<Suspense fallback={<i>Second</i>}>
				<Value read={secondRead} after={second} />
			</Suspense>
		</Activity>
	</>
}

// Activity:1097. Both Suspense boundaries start in one commit. A hit in
// the hidden Activity must not leak into their shared cache.
it('does not copy a hit from a hidden Activity to a sibling Suspense boundary', async () => {
	const { root, container } = testRoot();
	const first = deferred<void>();
	const second = deferred<void>();
	const read = counter();
	let enabled = false;
	const firstRead = () => (enabled ? read() : '');
	const secondRead = vi.fn(read);
	const props = { firstRead, read, first: first.promise, second: second.promise };
	await act(() => root.render(Siblings, { ...props, hidden: false, secondRead: () => '' }));
	expect(container.textContent).toBe('FirstSecond');
	await act(() => root.render(Siblings, { ...props, hidden: true, secondRead }));
	expect(container.textContent).toBe('FirstX1Second');
	expect(secondRead).toHaveReturnedWith('X1');
	enabled = true;
	await act(() => first.resolve());
	expect(container.textContent).toBe('X2X1Second');
});

function Animated({
	read,
	gate,
	show,
	layout,
}: {
	read: Read;
	gate?: Promise<void>;
	show: boolean;
	layout: () => void;
}) @{
	@if (show) {
		<ViewTransition>
			<div>
				@if (gate) {
					<Suspense fallback={<i>Loading</i>}>
						<Value read={read} after={gate} />
					</Suspense>
				} @else {
					<Value read={read} commit={layout} />
				}
			</div>
		</ViewTransition>
	}
}

// DOM:387,412.
it.each([false, true])(
	'keeps entries through a deferred ViewTransition commit (suspend=%s)',
	async (suspend) => {
		const mocks = installViewTransitionMocks();
		onTestFinished(mocks.restore);
		const { root, container } = testRoot();
		const gate = deferred<void>();
		const compute = vi.fn(() => 'X1');
		const read = cache(compute);
		const layout = vi.fn(() => {
			read();
		});
		let update: (() => Promise<void>) | undefined;
		Object.assign(document, {
			startViewTransition(input: { update: () => void | Promise<void> }) {
				const done = deferred<void>();
				update = async () => {
					await input.update();
					done.resolve();
				};
				return { ready: done.promise, finished: done.promise, skipTransition() {} };
			},
		});
		const render = (show: boolean) =>
			root.render(Animated, { read, show, layout, gate: suspend ? gate.promise : undefined });
		await act(() => render(false));
		startTransition(() => render(true));
		await vi.waitFor(() => expect(update).toBeDefined());
		expect(compute).toHaveBeenCalledTimes(1);
		expect(layout).not.toHaveBeenCalled();
		await act(update!);
		if (suspend) {
			expect(container.textContent).toBe('Loading');
			update = undefined;
			gate.resolve();
			await vi.waitFor(() => expect(update).toBeDefined());
			await act(update!);
		} else {
			expect(layout).toHaveBeenCalledTimes(1);
		}
		expect(compute).toHaveBeenCalledTimes(1);
		expect(container.textContent).toBe('X1');
	},
);
