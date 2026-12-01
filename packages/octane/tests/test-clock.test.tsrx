import { afterEach, describe, expect, it, vi } from 'vitest';
import { useEffect, useState, useTransition } from 'octane';
import { createResource, createScope, query } from 'octane/signals';
import { installTestClock, type TestClock } from 'octane/testing';
import { act, mount, type MountResult } from './_helpers';
import { BasicSuspense } from './_fixtures/suspense.tsrx';

function Counter(props: { log: string[] }) @{
	const [n, setN] = useState(0);
	const [isPending, start] = useTransition();
	useEffect(() => {
		props.log.push(`effect:${n}`);
	}, [n]);
	<div>
		<span id="n">{String(n)}</span>
		<span id="pending">{isPending ? 'pending' : 'idle'}</span>
		<button id="urgent" onClick={() => setN(n + 1)}>
			{'urgent'}
		</button>
		<button id="transition" onClick={() => start(() => setN(n + 10))}>
			{'transition'}
		</button>
	</div>
}

// Starts a timer of the app's own when its effect runs.
function Delayed() @{
	const [ready, setReady] = useState(false);
	useEffect(() => {
		const id = setTimeout(() => setReady(true), 50);
		return () => clearTimeout(id);
	}, []);
	<span id="delayed">{ready ? 'ready' : 'waiting'}</span>
}

// A real host task, which the clock does not own: work the clock holds must
// still be waiting after it runs.
function realHostTask(): Promise<void> {
	return new Promise((resolve) => {
		const channel = new MessageChannel();
		channel.port1.onmessage = () => {
			channel.port1.close();
			resolve();
		};
		channel.port2.postMessage(null);
	});
}

let clock: TestClock | null = null;
let rendered: MountResult | null = null;

afterEach(() => {
	rendered?.unmount();
	rendered = null;
	clock?.uninstall();
	clock = null;
});

function text(selector: string): string | null | undefined {
	return rendered!.container.querySelector(selector)?.textContent;
}

// A plain click: mount().click() wraps it in flushSync, which also drains transitions.
function press(selector: string): void {
	(rendered!.container.querySelector(selector) as HTMLElement).click();
}

describe('installTestClock', () => {
	it('holds a transition until the clock runs its host task', async () => {
		rendered = mount(Counter, { log: [] });
		clock = installTestClock();

		press('#transition');
		// Real host tasks pass; the transition's task is the clock's.
		await realHostTask();
		await realHostTask();
		expect(text('#n')).toBe('0');
		expect(text('#pending')).toBe('pending');

		await clock.advance(0);
		expect(text('#n')).toBe('10');
		expect(text('#pending')).toBe('idle');
	});

	it('runs passive effects at the next frame, not before', async () => {
		const log: string[] = [];
		rendered = mount(Counter, { log });
		await act(() => {});
		log.length = 0;
		clock = installTestClock();

		press('#urgent');
		await clock.advance(0);
		expect(text('#n')).toBe('1');
		// Real frames come and go; the effect waits for the clock's frame.
		await new Promise((resolve) => setTimeout(resolve, 50));
		await clock.advance(0);
		expect(log).toEqual([]);

		await clock.frame();
		expect(log).toEqual(['effect:1']);

		// Delivering the effects canceled their fallback timer, so nothing is left
		// to move time to.
		const afterFrame = clock.now();
		await clock.settle();
		expect(log).toEqual(['effect:1']);
		expect(clock.now()).toBe(afterFrame);
	});

	it('throttles a Suspense reveal by virtual time', async () => {
		let resolve!: (value: string) => void;
		const promise = new Promise<string>((done) => {
			resolve = done;
		});
		clock = installTestClock();
		rendered = mount(BasicSuspense, { promise });
		expect(text('.fallback')).toBe('loading');

		resolve('ready');
		await clock.advance(99);
		expect(text('.fallback')).toBe('loading');

		await clock.advance(1);
		expect(text('.resolved')).toBe('ready');
	});

	it('lets act() run clock work that is due without moving time', async () => {
		rendered = mount(Counter, { log: [] });
		clock = installTestClock();
		const before = clock.now();

		await act(async () => {
			press('#transition');
		});
		expect(text('#n')).toBe('10');
		expect(clock.now()).toBe(before);
	});

	it('returns held work to the host when uninstalled', async () => {
		rendered = mount(Counter, { log: [] });
		clock = installTestClock();

		press('#transition');
		await realHostTask();
		expect(text('#n')).toBe('0');

		clock.uninstall();
		clock = null;
		await vi.waitFor(() => expect(text('#n')).toBe('10'));
	});

	it('keeps dateNow() in whole milliseconds, as Date.now() is', async () => {
		clock = installTestClock();
		const start = clock.dateNow();
		// frame() lands on a 16 ms boundary, a fractional step from the start.
		await clock.frame();
		await clock.advance(0.5);
		expect(Number.isInteger(clock.dateNow())).toBe(true);
		expect(clock.dateNow() - start).toBe(Math.floor(clock.dateNow() - start));
		expect(clock.dateNow()).toBeGreaterThanOrEqual(start);
	});

	it('refuses a second clock', () => {
		clock = installTestClock();
		expect(() => installTestClock()).toThrow(/already installed/);
	});

	it('leaves the app its own timers unless asked', () => {
		const realSetTimeout = globalThis.setTimeout;
		const realNow = Date.now;
		clock = installTestClock();
		expect(globalThis.setTimeout).toBe(realSetTimeout);
		expect(Date.now).toBe(realNow);
	});
});

describe('installTestClock({ globals: true })', () => {
	it('moves the app timers with the runtime in one advance', async () => {
		clock = installTestClock({ globals: true });
		rendered = mount(Delayed, {});
		await clock.frame();
		expect(text('#delayed')).toBe('waiting');

		await clock.advance(49);
		expect(text('#delayed')).toBe('waiting');
		await clock.advance(1);
		expect(text('#delayed')).toBe('ready');
	});

	it('runs timeouts, intervals and frames in time order on virtual time', async () => {
		clock = installTestClock({ globals: true });
		const start = Date.now();
		const startClock = clock.now();
		const log: string[] = [];
		setTimeout((label: string) => log.push(label), 100, 'timeout');
		const cleared = setTimeout(() => log.push('cleared'), 50);
		clearTimeout(cleared);
		const interval = setInterval(() => log.push(`interval@${clock!.now() - startClock}`), 40);
		requestAnimationFrame(() => log.push('frame'));

		await clock.advance(100);
		expect(log).toEqual(['frame', 'interval@40', 'interval@80', 'timeout']);
		expect(Date.now() - start).toBe(100);
		expect(performance.now()).toBe(clock.now());

		clearInterval(interval);
		await clock.settle();
		expect(log).toHaveLength(4);
	});

	it('restores the host timers when uninstalled and hands back held ones', async () => {
		const realSetTimeout = globalThis.setTimeout;
		const realRaf = globalThis.requestAnimationFrame;
		const realNow = Date.now;
		clock = installTestClock({ globals: true });
		expect(globalThis.setTimeout).not.toBe(realSetTimeout);
		let fired = false;
		setTimeout(() => {
			fired = true;
		}, 5);

		clock.uninstall();
		clock = null;
		expect(globalThis.setTimeout).toBe(realSetTimeout);
		expect(globalThis.requestAnimationFrame).toBe(realRaf);
		expect(Date.now).toBe(realNow);
		await vi.waitFor(() => expect(fired).toBe(true));
	});
	it('hands back an interval with the delay it had left', async () => {
		clock = installTestClock({ globals: true });
		const log: string[] = [];
		const interval = setInterval(() => log.push('interval'), 40);
		await clock.advance(30);

		clock.uninstall();
		clock = null;
		// Due 10 ms after uninstalling, not a full period later.
		await new Promise<void>((resolve) =>
			setTimeout(() => {
				log.push('real');
				resolve();
			}, 25),
		);
		clearInterval(interval);
		expect(log).toEqual(['interval', 'real']);
	});
});

describe('installTestClock({ shuffle })', () => {
	// A timer and a frame that fall due at the same moment, plus a second timer.
	async function order(shuffle?: number): Promise<string> {
		clock = installTestClock({ globals: true, shuffle });
		await clock.frame();
		const log: string[] = [];
		setTimeout(() => log.push('t1'), 16);
		requestAnimationFrame(() => log.push('f'));
		setTimeout(() => log.push('t2'), 16);
		await clock.advance(16);
		clock.uninstall();
		clock = null;
		return log.join(' ');
	}

	it('runs same-time work in schedule order without a seed', async () => {
		expect(await order()).toBe('t1 f t2');
	});

	it('draws same-time order from the seed, keeping each kind in order', async () => {
		const seen = new Set<string>();
		for (let seed = 1; seed <= 32; seed++) {
			const result = await order(seed);
			expect(result.indexOf('t1')).toBeLessThan(result.indexOf('t2'));
			seen.add(result);
		}
		expect([...seen].sort()).toEqual(['f t1 t2', 't1 f t2', 't1 t2 f']);
		// A seed replays its order.
		expect(await order(7)).toBe(await order(7));
	});
});

describe('installTestClock({ budgetUnits })', () => {
	// Pulls a ready stream of ten chunks and counts the pulls microtasks allow.
	async function pullsWithoutTasks(budgetUnits?: number): Promise<number[]> {
		clock = installTestClock({ budgetUnits });
		let pulls = 0;
		const stream = {
			[Symbol.asyncIterator]: () => ({
				next: () => {
					pulls++;
					return Promise.resolve(
						pulls > 10 ? { done: true, value: 0 } : { done: false, value: pulls },
					);
				},
			}),
		};
		const scope = createScope({ scopeKey: `clock-budget-${budgetUnits}` });
		const load = query(`clock-budget-${budgetUnits}`, () => stream as AsyncIterable<number>, {
			kind: 'stream',
		});
		createResource(scope, 'chunks', () => load(undefined));
		const counts: number[] = [];
		for (let round = 0; round < 3; round++) {
			for (let i = 0; i < 100; i++) await Promise.resolve();
			counts.push(pulls);
			await clock.advance(0);
		}
		await clock.settle();
		counts.push(pulls);
		scope.dispose();
		return counts;
	}

	it('never spends the time budget on virtual time without it', async () => {
		expect(await pullsWithoutTasks()).toEqual([11, 11, 11, 11]);
	});

	it('admits that many producer units per host task', async () => {
		const one = await pullsWithoutTasks(1);
		clock!.uninstall();
		const four = await pullsWithoutTasks(4);
		// Microtasks alone pull more with a larger budget, but not the whole stream.
		expect(one[0]).toBeGreaterThan(0);
		expect(one[0]).toBeLessThan(four[0]!);
		expect(four[0]).toBeLessThan(11);
		// The clock's host tasks admit the rest.
		expect(one.slice(1)).toEqual([11, 11, 11]);
		expect(four.slice(1)).toEqual([11, 11, 11]);
	});

	it('rejects a budget that is not a whole number of units', () => {
		expect(() => installTestClock({ budgetUnits: 0.5 })).toThrow(RangeError);
		expect(() => installTestClock({ budgetUnits: -1 })).toThrow(RangeError);
	});
});
