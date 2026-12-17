// Behavioral ports from react/react#38698. Line numbers refer to
// https://github.com/react/react/blob/989807424b23890bcb0e51c1351f5b5f3f15cffa/packages/react-reconciler/src/__tests__/ReactClientCache-test.js
import { expect, it, onTestFinished, vi } from 'vitest';
import {
	cache,
	cacheSignal,
	createContext,
	createRoot,
	flushSync,
	startTransition,
	Suspense,
	use,
	useContext,
	useLayoutEffect,
	useState,
} from 'octane';
import { act, mount } from './_helpers';
import { deferred } from './_fixtures/signals-async-controls.js';

// Leave the initial render to the caller so even the first read can happen in a transition.
function createView() {
	const container = document.createElement('div');
	const root = createRoot(container);
	onTestFinished(() => root.unmount());
	return { render: root.render, text: () => container.textContent };
}

function transition(action: () => void | Promise<void>) {
	return act(() => startTransition(action));
}

function versioned() {
	let version = 0;
	return cache((id: string) => id + ++version);
}

type Read = (id: string) => string;

// Plain hooks keep compiler memoization from masking a missing cache entry on retry.
function useValue(read: Read, id: string, before?: Promise<void>, after?: Promise<void>) {
	if (before) use(before);
	const value = read(id);
	if (after) use(after);
	return value;
}

function Value({
	read,
	id = 'X',
	before,
	after,
}: {
	read: Read;
	id?: string;
	before?: Promise<void> | undefined;
	after?: Promise<void> | undefined;
}) @{
	const value = useValue(read, id, before, after);
	<output>{value as string}</output>
}

function Pair({ read }: { read: Read }) @{
	<>
		<Value read={read} />
		<Value read={read} />
	</>
}

function useText(load: () => Promise<string>) {
	return use(load());
}

function AsyncText({ load }: { load: () => Promise<string> }) @{
	const text = useText(load);
	<output>{text as string}</output>
}

function Inbox({ load }: { load: () => Promise<string> }) @{
	<Suspense fallback={<i>Loading</i>}>
		<AsyncText load={load} />
		<AsyncText load={load} />
	</Suspense>
}

// Per ReactClientCache-test.js:110,286.
it('shares a pending request across siblings and the retry after fallback', async () => {
	const gate = deferred<string>();
	const request = vi.fn(() => gate.promise);
	const load = cache(request);
	const view = createView();
	await transition(() => view.render(Inbox, { load }));
	expect(view.text()).toBe('Loading');
	expect(request).toHaveBeenCalledTimes(1);
	await act(() => gate.resolve('A'));
	expect(view.text()).toBe('AA');
	expect(request).toHaveBeenCalledTimes(1);
});

// Per ReactClientCache-test.js:190.
it('borrows the pending promise from another transition until both roots finish', async () => {
	const a = createView();
	const b = createView();
	const gate = deferred<string>();
	const request = vi.fn(() => gate.promise);
	const load = cache(request);
	await transition(() => a.render(AsyncText, { load }));
	await transition(() => b.render(AsyncText, { load }));
	expect([a.text(), b.text()]).toEqual(['', '']);
	expect(request).toHaveBeenCalledTimes(1);
	await act(() => gate.resolve('A'));
	expect([a.text(), b.text()]).toEqual(['A', 'A']);
	expect(request).toHaveBeenCalledTimes(1);
});

type Show = (id: string) => void;
function Selection({ read, ready }: { read: Read; ready: (show: Show) => void }) @{
	const [id, setId] = useState('');
	useLayoutEffect(() => ready(setId), [ready, setId]);
	@if (id) {
		<Value read={read} id={id} />
	}
}

// Per ReactClientCache-test.js:130,151,1074.
it('shares a transition preload across an unrelated sync commit and isolates urgent preloads', async () => {
	const read = versioned();
	let show!: Show;
	const view = mount(Selection, {
		read,
		ready: (fn: Show) => {
			show = fn;
		},
	});
	onTestFinished(view.unmount);
	const other = createView();
	await transition(() => {
		read('B');
		flushSync(() => other.render('other'));
		show('B');
	});
	expect(view.container.textContent).toBe('B1');
	await act(() => {
		read('C');
		startTransition(() => show('C'));
	});
	expect(view.container.textContent).toBe('C3');
});

// Per ReactClientCache-test.js:218,568,1056.
it('shares preloads across overlapping async actions and the update after await, then releases them', async () => {
	const read = versioned();
	const gate = deferred<void>();
	let show!: Show;
	const view = mount(Selection, {
		read,
		ready: (fn: Show) => {
			show = fn;
		},
	});
	onTestFinished(view.unmount);
	await transition(async () => {
		read('A');
		await gate.promise;
		startTransition(() => show('A'));
	});
	let overlap;
	await transition(async () => {
		overlap = read('A');
	});
	await act(() => gate.resolve());
	expect(overlap).toBe('A1');
	expect(view.container.textContent).toBe('A1');
	const preloads: string[] = [];
	await transition(() => {
		preloads.push(read('A'), read('A'));
	});
	await transition(() => {
		preloads.push(read('A'));
	});
	expect(preloads).toEqual(['A2', 'A2', 'A3']);
});

// Per ReactClientCache-test.js:517,876,1200. Octane's uncached control is a plain function.
it('releases urgent results on each sync commit, even in the same event', () => {
	const view = createView();
	const read = versioned();
	flushSync(() => view.render(Pair, { read }));
	expect(view.text()).toBe('X1X1');
	flushSync(() => view.render(Value, { read }));
	expect(view.text()).toBe('X2');
	let n = 0;
	flushSync(() => view.render(Pair, { read: () => String(++n) }));
	expect(view.text()).toBe('12');
});

it('retires an urgent preload even when the committing root did not read it', () => {
	const read = versioned();
	const first = createView();
	const next = createView();
	flushSync(() => {
		expect(read('X')).toBe('X1');
		first.render('blank');
	});
	flushSync(() => next.render(Value, { read }));
	expect(next.text()).toBe('X2');
});

it.each([false, true])(
	'releases a suspended root’s cache when a replacement fails (transition: %s)',
	async (defer) => {
		const read = versioned();
		const failed = createView();
		const other = createView();
		await act(() => failed.render(Value, { read, after: deferred<void>().promise }));
		const replace = () =>
			failed.render(Value, {
				read: () => {
					throw new Error('broken');
				},
			});
		if (defer) await expect(transition(replace)).rejects.toThrow('broken');
		else expect(() => flushSync(replace)).toThrow('broken');
		flushSync(() => other.render(Value, { read }));
		expect(other.text()).toBe('X2');
	},
);

function MountPair({ run }: { run: () => void }) @{
	useLayoutEffect(run, []);
	<span />
}

it.each([false, true])(
	'shares a fresh read across roots rendered by a layout effect (one mounted: %s)',
	async (mounted) => {
		const read = versioned();
		const a = createView();
		const b = createView();
		if (mounted) await act(() => a.render(Value, { read: () => '-' }));
		const run = () => {
			a.render(Value, { read });
			b.render(Value, { read });
		};
		const owner = createView();
		await act(() => owner.render(MountPair, { run }));
		expect([a.text(), b.text()]).toEqual(['X1', 'X1']);
	},
);

it.each([false, true])(
	'retires a preload after two renders in one transaction (read: %s)',
	async (consume) => {
		const read = versioned();
		const owner = createView();
		const target = createView();
		const run = () => {
			read('X');
			target.render(Value, { read: () => 'first' });
			target.render(Value, { read: consume ? read : () => 'second' });
		};
		await act(() => owner.render(MountPair, { run }));
		expect(target.text()).toBe(consume ? 'X1' : 'second');
		flushSync(() => target.render(Value, { read }));
		expect(target.text()).toBe('X2');
	},
);

it.each([false, true])(
	'shares an urgent preload with outside reads and other roots until commit (read: %s)',
	async (consume) => {
		const read = versioned();
		const owner = createView();
		const first = createView();
		const other = createView();
		const seen: string[] = [];
		const run = () => {
			seen.push(read('X'));
			first.render(Value, { read: consume ? read : () => 'blank' });
			seen.push(read('X'));
			other.render(Value, { read });
		};
		await act(() => owner.render(MountPair, { run }));
		expect(seen).toEqual(['X1', 'X1']);
		expect(other.text()).toBe('X1');
		flushSync(() => other.render(Value, { read }));
		expect(other.text()).toBe('X2');
	},
);

it.each([false, true])(
	'isolates a transition root render from a live urgent preload (mounted: %s)',
	(mounted) => {
		const read = versioned();
		const view = createView();
		if (mounted) flushSync(() => view.render(Value, { read: () => 'ready' }));
		flushSync(() => {
			expect(read('X')).toBe('X1');
			startTransition(() => view.render(Value, { read }));
		});
		expect(view.text()).toBe('X2');
	},
);

it('shares an urgent preload made after scheduling the render in the same event', () => {
	const read = versioned();
	const view = createView();
	flushSync(() => view.render(Value, { read: () => 'ready' }));
	flushSync(() => {
		view.render(Value, { read });
		expect(read('X')).toBe('X1');
	});
	expect(view.text()).toBe('X1');
	flushSync(() => view.render(Value, { read }));
	expect(view.text()).toBe('X2');
});

function RetryOrRead({ read, gate }: { read: Read; gate?: Promise<void> }) @{
	@if (!gate) {
		<Value read={read} />
	} @else {
		<Suspense fallback={<i>Loading</i>}>
			<Value read={read} before={gate} />
		</Suspense>
	}
}

it('reuses a live urgent preload when Suspense retries without a root update', async () => {
	const read = versioned();
	const view = createView();
	const gate = deferred<void>();
	await act(() => view.render(RetryOrRead, { gate: gate.promise, read }));
	expect(view.text()).toBe('Loading');
	await act(async () => {
		gate.resolve();
		expect(read('X')).toBe('X1');
		await Promise.resolve();
	});
	expect(view.text()).toBe('X1');
	expect(read('X')).toBe('X2');
});

it.each(['X', 'Y'])(
	'prefers a queued transition match when retrying X (queued: %s)',
	async (key) => {
		const read = versioned();
		const retry = vi.fn(read);
		const view = createView();
		const gate = deferred<void>();
		await act(() => view.render(RetryOrRead, { gate: gate.promise, read: retry }));
		await act(async () => {
			gate.resolve();
			expect(read('X')).toBe('X1');
			startTransition(() => {
				expect(read(key)).toBe(key + '2');
				view.render(RetryOrRead, { read: () => read(key) });
			});
			await Promise.resolve();
		});
		expect(retry).toHaveReturnedWith(key === 'X' ? 'X2' : 'X1');
		expect(view.text()).toBe(key + '2');
	},
);

it('prefers the suspended reader’s held result to a live urgent preload', async () => {
	const gate = deferred<void>();
	const read = versioned();
	const view = createView();
	await act(() => view.render(Held, { read, gate: gate.promise }));
	expect(view.text()).toBe('Loading');
	await act(async () => {
		gate.resolve();
		expect(read('X')).toBe('X2');
		await Promise.resolve();
	});
	expect(view.text()).toBe('X1');
});

it.each([false, true])(
	'keeps a queued root preload through an earlier Suspense retry (resolve first: %s)',
	async (first) => {
		const compute = vi.fn((id: string) => id + '1');
		const read = cache(compute);
		const view = createView();
		const gate = deferred<void>();
		await act(() => view.render(RetryOrRead, { gate: gate.promise, read }));
		expect(view.text()).toBe('Loading');
		await act(async () => {
			if (first) gate.resolve();
			expect(read('X')).toBe('X1');
			view.render(RetryOrRead, { read });
			if (!first) gate.resolve();
			await Promise.resolve();
		});
		expect(view.text()).toBe('X1');
		expect(compute).toHaveBeenCalledTimes(1);
	},
);

function Cleanup({ onRemove }: { onRemove: () => void }) @{
	useLayoutEffect(() => onRemove, []);
	<span />
}

function Toggle({ show, onRemove }: { show: boolean; onRemove: () => void }) @{
	@if (show) {
		<Cleanup onRemove={onRemove} />
	}
}

it('releases a suspended root’s result when another commit queues its next update', () => {
	const read = versioned();
	const trigger = createView();
	const view = createView();
	const next = versioned();
	const onRemove = () => {
		next('Y');
		view.render(Value, { read: () => read('X') + next('Y') });
	};
	flushSync(() => {
		trigger.render(Toggle, { show: true, onRemove });
		view.render(Value, { read: () => 'ready' });
	});
	flushSync(() => view.render(Value, { read, after: deferred<void>().promise }));
	expect(view.text()).toBe('ready');
	// Removing the first root's child schedules another read before the
	// second root accepts its recovery render. That read belongs to a new commit.
	flushSync(() => {
		trigger.render(Toggle, { show: false, onRemove });
		view.render(Value, { read: () => 'done' });
	});
	// X was committed, while Y belongs to the newly queued update.
	expect(view.text()).toBe('X2Y1');
});

it.each(['sync', 'async'])(
	'shares an urgent %s read across roots without a preload',
	async (kind) => {
		const gate = deferred<void>();
		let calls = 0;
		const read = cache((id: string) => {
			const value = id + ++calls;
			return kind === 'sync' ? value : gate.promise.then(() => value);
		});
		function Result() @{
			const result = read('X');
			const value = typeof result === 'string' ? result : use(result);
			<output>{value as string}</output>
		}
		const updates: (() => void)[] = [];
		function Refresh() @{
			const [version, setVersion] = useState(0);
			useLayoutEffect(() => {
				updates.push(() => setVersion((v) => v + 1));
			}, []);
			<>
				<button
					onClick={() => {
						for (const update of updates) update();
					}}
				>
					Refresh
				</button>
				<Suspense fallback={<i>Loading</i>}>
					@if (version) {
						<Result key={version} />
					}
				</Suspense>
			</>
		}
		const views = [mount(Refresh), mount(Refresh)];
		for (const view of views) onTestFinished(view.unmount);
		const click = () => act(() => (views[0]!.find('button') as HTMLButtonElement).click());
		const values = (selector: string) => views.map((view) => view.find(selector).textContent);
		await click();
		if (kind === 'async') {
			expect(values('i')).toEqual(['Loading', 'Loading']);
			expect(calls).toBe(1);
			await act(() => gate.resolve());
		}
		expect(values('output')).toEqual(['X1', 'X1']);
		await click();
		expect(values('output')).toEqual(['X2', 'X2']);
	},
);

// Per ReactClientCache-test.js:528,543.
it.each([false, true])(
	'shares a transition across roots (first suspends before reading: %s)',
	async (suspend) => {
		const read = versioned();
		const gate = deferred<void>();
		const a = createView();
		const b = createView();
		await transition(() => {
			a.render(Value, { read, before: suspend ? gate.promise : undefined });
			b.render(Value, { read });
		});
		expect(a.text()).toBe(suspend ? '' : 'X1');
		expect(b.text()).toBe('X1');
		await act(() => gate.resolve());
		expect(a.text()).toBe('X1');
	},
);

// Per ReactClientCache-test.js:890,913,927.
it('keeps reads for pending urgent roots and a preload when one root is superseded', async () => {
	const read = versioned();
	const a = createView();
	const b = createView();
	const gate = deferred<void>();
	await act(() => a.render(Value, { read, after: gate.promise }));
	flushSync(() => b.render(Value, { read }));
	expect(b.text()).toBe('X1');
	await act(() => b.render(Value, { read, id: 'Y', after: gate.promise }));
	await act(() => gate.resolve());
	expect([a.text(), b.text()]).toEqual(['X1', 'Y2']);
	const pending = createView();
	await act(() => pending.render(Value, { read, before: deferred<void>().promise }));
	await act(() => {
		expect(read('B')).toBe('B3');
		pending.render(Value, { read, id: 'B' });
	});
	expect(pending.text()).toBe('B3');
});

function TwoKeys({ read }: { read: Read }) @{
	<>
		<Value read={read} />
		<Value read={read} id="Y" />
	</>
}

// Per ReactClientCache-test.js:171,248,975,990,1011,1029.
// ReactNoop forces a yield and wraps lane numbers. Exercise the pending work
// and release through public transitions, an urgent commit and a superseding render.
it('preserves pending work across interruption and releases it after the last root commits', async () => {
	const read = versioned();
	const a = createView();
	const b = createView();
	await transition(() => a.render(Value, { read, after: deferred<void>().promise }));
	flushSync(() => b.render('urgent'));
	expect(b.text()).toBe('urgent');
	await transition(() => {
		read('Y');
		b.render(Value, { read });
		a.render(TwoKeys, { read });
	});
	expect([a.text(), b.text()]).toEqual(['X1Y2', 'X1']);
	await transition(() => a.render(Value, { read }));
	expect(a.text()).toBe('X3');
});

type HeldProps = { read: Read; gate: Promise<void> };

function Boundaries({
	read,
	gate,
	second,
	before,
}: HeldProps & { second: boolean; before: boolean }) @{
	<>
		@if (second) {
			<Suspense fallback={<i>2</i>}>
				<Value read={read} before={before ? gate : undefined} after={before ? undefined : gate} />
			</Suspense>
		}
		<Suspense fallback={<i>1</i>}>
			<Value read={read} before={before ? gate : undefined} after={before ? undefined : gate} />
		</Suspense>
	</>
}

// Per ReactClientCache-test.js:304,596.
it.each([true, false])(
	'retries siblings with the cache from their own commit (together: %s)',
	async (together) => {
		const gate = deferred<void>();
		const props = { read: versioned(), gate: gate.promise, before: together };
		const view = mount(Boundaries, { ...props, second: together });
		onTestFinished(view.unmount);
		if (!together) {
			expect(view.container.textContent).toBe('1');
			view.update(Boundaries, { ...props, second: true });
		}
		expect(view.container.textContent).toBe('21');
		await act(() => gate.resolve());
		expect(view.container.textContent).toBe(together ? 'X1X1' : 'X2X1');
	},
);

function Held({
	read,
	gate,
	label = '',
	outside,
	version,
}: HeldProps & { label?: string; outside?: Read; version?: number }) @{
	<>
		{label as string}
		@if (outside) {
			<Value read={outside} />
		}
		<Suspense fallback={<i>Loading</i>}>
			<Value key={version} read={read} after={gate} />
			@if (outside) {
				<span>inside</span>
			}
		</Suspense>
	</>
}

it.each([false, true])(
	'keeps a retry’s old result private during an urgent update (retry first: %s)',
	async (first) => {
		const gate = deferred<void>();
		const read = versioned();
		const a = createView();
		const b = createView();
		const retry = (version: number) => a.render(Held, { read, gate: gate.promise, version });
		await act(() => {
			retry(1);
			b.render(Value, { read: () => '-' });
		});
		expect([a.text(), b.text()]).toEqual(['Loading', '-']);
		await act(() => {
			if (first) retry(2);
			b.render(Value, { read });
			if (!first) retry(2);
		});
		expect([a.text(), b.text()]).toEqual(['Loading', 'X2']);
		await act(() => gate.resolve());
		expect([a.text(), b.text()]).toEqual(['X1', 'X2']);
	},
);

// Per ReactClientCache-test.js:332,364,634.
it('retains a fallback’s results across updates, isolates other roots and releases on reveal', async () => {
	const gate = deferred<void>();
	const props = { read: versioned(), gate: gate.promise, version: 1 };
	const view = mount(Held, { ...props, label: 'a' });
	onTestFinished(view.unmount);
	expect(view.container.textContent).toBe('aLoading');
	view.update(Held, { ...props, label: 'b' });
	view.update(Held, { ...props, label: 'c' });
	expect(view.container.textContent).toBe('cLoading');
	const other = createView();
	flushSync(() => other.render(Value, { read: props.read }));
	expect(other.text()).toBe('X2');
	await act(() => gate.resolve());
	expect(view.container.textContent).toBe('cX1');
	await transition(() => view.root.render(Held, { ...props, version: 2 }));
	expect(view.container.textContent).toBe('X3');
});

// Per ReactClientCache-test.js:389.
it('renders a fresh outside value but retries the suspended reader with its original result', async () => {
	const gate = deferred<void>();
	const props = { read: versioned(), gate: gate.promise };
	const view = mount(Held, props);
	onTestFinished(view.unmount);
	expect(view.container.textContent).toBe('Loading');
	const inside = vi.fn(props.read);
	await transition(() => view.root.render(Held, { ...props, read: inside, outside: props.read }));
	expect(view.container.textContent).toBe('X2Loading');
	expect(inside).toHaveReturnedWith('X2');
	await act(() => gate.resolve());
	expect(view.container.textContent).toBe('X2X1inside');
});

// Per ReactClientCache-test.js:745,766.
it('rejects hooks and use(context) inside a cached function', () => {
	const theme = createContext('light');
	const message = /cannot be called inside a function wrapped by `cache\(\)`/;
	function useCount() {
		return String(useState(0)[0]);
	}
	const withState = cache(() => String(useState(0)[0]));
	const withCustomHook = cache(() => useCount());
	const withUse = cache(() => use(theme));
	const withContext = cache(() => useContext(theme));
	expect(() => mount(Value, { read: withState })).toThrow(message);
	expect(() => mount(Value, { read: withCustomHook })).toThrow(message);
	expect(() => mount(Value, { read: withUse })).toThrow(message);
	expect(() => mount(Value, { read: withContext })).toThrow(message);
});

function WithHook({ read }: { read: Read }) @{
	const value = read('A');
	const [suffix, setSuffix] = useState('?');
	<button onClick={() => setSuffix('.')}>{(value + suffix) as string}</button>
}

// Per ReactClientCache-test.js:784,1176.
it('restores hooks after a cached call and returns null from cacheSignal in every client scope', () => {
	const signals: unknown[] = [cacheSignal()];
	const compute = cache((id: string) => {
		signals.push(cacheSignal());
		return id + '!';
	});
	const read = (id: string) => {
		signals.push(cacheSignal());
		return compute(id);
	};
	const view = mount(WithHook, { read });
	onTestFinished(view.unmount);
	startTransition(() => {
		signals.push(cacheSignal());
	});
	expect(signals).toEqual([null, null, null, null]);
	expect(view.container.textContent).toBe('A!?');
	view.click('button');
	expect(view.container.textContent).toBe('A!.');
});

function caught(read: () => unknown) {
	try {
		read();
	} catch (error) {
		return error;
	}
	throw new Error('Expected the read to throw');
}

// Per ReactClientCache-test.js:797.
it('caches a thrown promise until it settles, then retries the read', async () => {
	const gate = deferred<void>();
	let ready = false;
	const request = vi.fn(() => {
		if (!ready) throw gate.promise;
		return 'done';
	});
	const load = cache(request);
	const read = () => {
		if (!ready) expect(caught(load)).toBe(gate.promise);
		return load();
	};
	const view = createView();
	await transition(() => view.render(Value, { read }));
	expect(view.text()).toBe('');
	expect(request).toHaveBeenCalledTimes(1);
	ready = true;
	await act(() => gate.resolve());
	expect(view.text()).toBe('done');
	expect(request).toHaveBeenCalledTimes(2);
});

// Per ReactClientCache-test.js:844.
it('expires a thrown callable thenable on rejection but keeps a returned one', () => {
	let reject!: (reason: Error) => void;
	function thenable() {}
	thenable.then = (_resolve: () => void, onReject: typeof reject) => {
		reject = onReject;
	};
	let calls = 0;
	const read = cache((shouldThrow: boolean) => {
		calls++;
		if (shouldThrow && calls === 1) throw thenable;
		return thenable;
	});
	expect(caught(() => read(true))).toBe(thenable);
	expect(caught(() => read(true))).toBe(thenable);
	expect(read(false)).toBe(thenable);
	expect(calls).toBe(2);
	reject(new Error('Failed'));
	expect(read(false)).toBe(thenable);
	expect(calls).toBe(2);
	expect(read(true)).toBe(thenable);
	expect(calls).toBe(3);
});

// Per ReactClientCache-test.js:1143.
it('shares the same thrown error for each key across sibling readers', async () => {
	const fail = cache((id: string) => {
		throw new Error(id);
	});
	const errors: unknown[] = [];
	const read = (id: string) => {
		errors.push(caught(() => fail(id)));
		return id;
	};
	const view = createView();
	await transition(() => view.render(Pair, { read }));
	expect(errors[0]).toBeInstanceOf(Error);
	expect(errors[1]).toBe(errors[0]);
	await transition(() => view.render(TwoKeys, { read }));
	expect(errors).toHaveLength(4);
	expect(errors[2]).not.toBe(errors[0]);
	expect(errors[3]).not.toBe(errors[2]);
});

it('distinguishes argument length, primitive values and object identity, including cached undefined', () => {
	let n = 0;
	const compute = (..._args: unknown[]) => ++n;
	const read = cache(compute);
	const key = {};
	expect(read()).toBe(1);
	expect(read(undefined)).toBe(2);
	expect(read(null)).toBe(3);
	expect(read(key, 1)).toBe(4);
	expect(read(key, '1')).toBe(5);
	expect(read({}, 1)).toBe(6);
	expect(cache(compute)(key, 1)).toBe(4);
	expect(read()).toBe(1);
	const empty = vi.fn(() => undefined);
	const load = cache(empty);
	expect(load()).toBeUndefined();
	expect(load()).toBeUndefined();
	expect(empty).toHaveBeenCalledTimes(1);
});
