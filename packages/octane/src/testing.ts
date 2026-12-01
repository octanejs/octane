import { HOST_CLOCK, HostClockTimer, setHostClock } from './host-task.js';
import { flushSync } from './runtime.js';

const FRAME_MS = 16;
const CLOCK_STEP_LIMIT = 10_000;
// Captured at load so a test that stubs MessageChannel or fakes timers cannot
// stop the clock's own checkpoints.
const HostMessageChannel = globalThis.MessageChannel;
const hostSetTimeout = globalThis.setTimeout;
const hostSetInterval = globalThis.setInterval;
const hostClearInterval = globalThis.clearInterval;

// Work of one lane runs first in, first out, as a browser runs it: host tasks
// (and zero-delay timers), timers, then frames. Only `shuffle` reorders lanes.
const TASK = 0;
const TIMER = 1;
const FRAME = 2;

class ClockTimer extends HostClockTimer {
	time: number;
	seq: number;
	lane: number;
	/** An interval's period; 0 for a one-shot callback. */
	every = 0;
	constructor(callback: () => void, time: number, seq: number, lane: number) {
		super(callback);
		this.time = time;
		this.seq = seq;
		this.lane = lane;
	}
	// Node code calls these on its timer handles.
	ref(): this {
		return this;
	}
	unref(): this {
		return this;
	}
}

export interface TestClockOptions {
	/**
	 * Also own the app's and its libraries' timers: `setTimeout`,
	 * `setInterval`, `requestAnimationFrame`, their clear functions,
	 * `Date.now()` and `performance.now()`. They run in the clock's one queue,
	 * in time order with Octane's own work. `uninstall()` restores them.
	 */
	globals?: boolean | undefined;
	/**
	 * A seed. Host tasks, timers and frames that fall due at the same time run
	 * in an order drawn from it, rather than always tasks first. Each kind still
	 * runs in the order it was scheduled, as in a browser.
	 */
	shuffle?: number | undefined;
	/**
	 * How many producer units (query pulls, stream deliveries, signal
	 * publications) one host task admits before the rest wait for the next.
	 * No time passes within a task on the clock, so without this the 5 ms
	 * budget is never spent; `1` is the worst case, a yield between every unit.
	 */
	budgetUnits?: number | undefined;
}

/**
 * A clock that owns Octane's timers, animation frames, host tasks, `now()`
 * and the dates its data cache stamps.
 */
export interface TestClock {
	/** The clock's current time in milliseconds. */
	now(): number;
	/** The clock's `Date.now()`: the real date at install, moved as the clock moves. */
	dateNow(): number;
	/**
	 * Move time forward by `ms`, running each timer, frame and host task that
	 * falls due, in time order, with a full microtask checkpoint after each.
	 * An idle callback is a task, due when it is requested.
	 */
	advance(ms: number): Promise<void>;
	/** Advance to the next animation frame and run it and the tasks it posts. */
	frame(): Promise<void>;
	/**
	 * Run everything the clock holds, moving time to each callback in turn,
	 * until nothing is left. Throws if work keeps scheduling more work, as an
	 * interval the clock owns always does.
	 */
	settle(): Promise<void>;
	/** Remove the clock. Work it still holds goes back to the real host timers. */
	uninstall(): void;
}

/**
 * Install a clock that owns the time Octane's runtime waits on: transitions
 * and deferred updates (host tasks), passive effects (frames and post-paint
 * tasks), Suspense reveal throttling, transition fallback timeouts, the
 * shared producer budget, idle and streamed hydration, and `octane/data`
 * freshness and retention. Nothing moves until the test calls `advance`,
 * `frame` or `settle`. `act()` still runs clock work that is already due, but
 * never moves time. The app's own timers stay real unless `globals` is set.
 */
export function installTestClock(options: TestClockOptions = {}): TestClock {
	if (HOST_CLOCK) throw new Error('installTestClock: a test clock is already installed.');
	const { globals = false, shuffle, budgetUnits = 0 } = options;
	if (!(Number.isInteger(budgetUnits) && budgetUnits >= 0))
		throw new RangeError(
			`installTestClock: expected budgetUnits to be a whole number, got ${budgetUnits}.`,
		);
	// Start on a whole millisecond, rounded up so time never runs backwards: on a
	// fractional origin, delays added and subtracted again pick up float error.
	let time = Math.ceil(typeof performance === 'object' ? performance.now() : Date.now());
	const installedAt = time;
	const dateAtInstall = Date.now();
	// Whole milliseconds, as `Date.now()` is: callers treat dates as integers.
	const dateNow = () => Math.floor(dateAtInstall + (time - installedAt));
	let seq = 0;
	let queue: ClockTimer[] = [];
	// mulberry32: a small seeded generator, so a failing seed replays exactly.
	let state = shuffle === undefined ? 0 : shuffle | 0;
	const random = (): number => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};

	const nextDue = (until: number): ClockTimer | null => {
		// The first due callback of each lane.
		const heads: Array<ClockTimer | null> = [null, null, null];
		for (const timer of queue) {
			if (timer.callback === null || timer.time > until) continue;
			const head = heads[timer.lane];
			if (
				head == null ||
				timer.time < head.time ||
				(timer.time === head.time && timer.seq < head.seq)
			)
				heads[timer.lane] = timer;
		}
		let next: ClockTimer | null = null;
		let ties: ClockTimer[] = [];
		for (const head of heads) {
			if (head === null) continue;
			if (next === null || head.time < next.time) {
				next = head;
				ties = [head];
			} else if (head.time === next.time) {
				if (head.seq < next.seq) next = head;
				ties.push(head);
			}
		}
		if (shuffle !== undefined && ties.length > 1) next = ties[Math.floor(random() * ties.length)]!;
		return next;
	};
	const run = (timer: ClockTimer): void => {
		queue = queue.filter((entry) => entry !== timer && entry.callback !== null);
		if (timer.time > time) time = timer.time;
		const callback = timer.callback!;
		if (timer.every > 0) {
			timer.time = time + timer.every;
			timer.seq = seq++;
			queue.push(timer);
		} else timer.callback = null;
		callback();
	};
	// A task after the whole promise queue, so every microtask a callback queued
	// runs before the next callback, as it would between two real tasks.
	const checkpoint = (): Promise<void> =>
		new Promise((resolve) => {
			const channel = new HostMessageChannel();
			channel.port1.onmessage = () => {
				channel.port1.close();
				resolve();
			};
			channel.port2.postMessage(null);
		});
	const drain = async (until: number): Promise<void> => {
		await checkpoint();
		for (let steps = 0; ; steps++) {
			const next = nextDue(until);
			if (next === null) return;
			if (steps === CLOCK_STEP_LIMIT)
				throw new Error(
					`TestClock: ${CLOCK_STEP_LIMIT} callbacks ran without the clock settling. ` +
						'Something keeps scheduling more work.',
				);
			run(next);
			await checkpoint();
		}
	};

	const schedule = (callback: () => void, delay: number, frame: boolean): ClockTimer => {
		const due = frame ? (Math.floor(time / FRAME_MS) + 1) * FRAME_MS : time + Math.max(0, delay);
		const timer = new ClockTimer(callback, due, seq++, frame ? FRAME : delay > 0 ? TIMER : TASK);
		queue.push(timer);
		return timer;
	};
	const clock = {
		now: () => time,
		dateNow,
		schedule,
		step(): boolean {
			const next = nextDue(time);
			if (next === null) return false;
			run(next);
			return true;
		},
		budgetUnits,
	};
	setHostClock(clock);

	const restores: Array<() => void> = [];
	if (globals) {
		const patch = (target: object, key: string, value: unknown): void => {
			const own = Object.getOwnPropertyDescriptor(target, key);
			Object.defineProperty(target, key, { value, writable: true, configurable: true });
			restores.push(() => {
				if (own) Object.defineProperty(target, key, own);
				else delete (target as Record<string, unknown>)[key];
			});
		};
		const clear = (original: ((handle: any) => void) | undefined) => (handle: unknown) => {
			if (handle instanceof HostClockTimer) handle.callback = null;
			else original?.(handle);
		};
		patch(
			globalThis,
			'setTimeout',
			(callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
				schedule(() => callback(...args), Number(ms) || 0, false),
		);
		patch(
			globalThis,
			'setInterval',
			(callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
				// An interval never runs back to back within one moment of the clock.
				const every = Math.max(1, Number(ms) || 0);
				const timer = schedule(() => callback(...args), every, false);
				timer.every = every;
				return timer;
			},
		);
		patch(globalThis, 'clearTimeout', clear(globalThis.clearTimeout));
		patch(globalThis, 'clearInterval', clear(globalThis.clearInterval));
		// The clock draws frames on every host, so it offers them on every host.
		patch(globalThis, 'requestAnimationFrame', (callback: (time: number) => void) =>
			schedule(() => callback(time), 0, true),
		);
		patch(
			globalThis,
			'cancelAnimationFrame',
			clear(
				(globalThis as { cancelAnimationFrame?: (handle: unknown) => void }).cancelAnimationFrame,
			),
		);
		patch(Date, 'now', dateNow);
		if (typeof performance === 'object') patch(performance, 'now', () => time);
	}

	const advance = async (ms: number): Promise<void> => {
		if (!(ms >= 0)) throw new RangeError(`TestClock.advance: expected ms >= 0, got ${ms}.`);
		const target = time + ms;
		await drain(target);
		if (target > time) time = target;
	};
	return {
		now: () => time,
		dateNow,
		advance,
		frame: () => advance((Math.floor(time / FRAME_MS) + 1) * FRAME_MS - time),
		settle: () => drain(Infinity),
		uninstall() {
			if (HOST_CLOCK !== clock) return;
			setHostClock(null);
			for (let i = restores.length - 1; i >= 0; i--) restores[i]!();
			// Dropping held work would strand the runtime: post-paint effects,
			// for one, arm only when their queue goes from empty to non-empty.
			for (const timer of queue) {
				if (timer.callback === null) continue;
				// An interval resumes its period after the delay it had left.
				hostSetTimeout(
					() => {
						const callback = timer.callback;
						if (callback === null) return;
						if (timer.every > 0) {
							const id = hostSetInterval(() => {
								if (timer.callback === null) hostClearInterval(id);
								else timer.callback();
							}, timer.every);
						} else timer.callback = null;
						callback();
					},
					Math.max(0, timer.time - time),
				);
			}
			queue = [];
		},
	};
}

/**
 * Clamp jsdom's stored scroll position to the range its layout metrics report.
 * Browsers do this for programmatic scroll assignments, but jsdom can retain an
 * out-of-range value because it does not perform layout. Dispatch the native
 * event so components observe the normalized position through their public
 * scroll boundary.
 */
export function clampJsdomScrollTop(element: Element): void {
	const scrollTop = Number.isFinite(element.scrollTop) ? element.scrollTop : 0;
	const maxScrollTop = Math.max(0, element.scrollHeight - element.clientHeight);
	const clampedScrollTop = Math.min(maxScrollTop, Math.max(0, scrollTop));
	if (clampedScrollTop === element.scrollTop) return;

	flushSync(() => {
		element.scrollTop = clampedScrollTop;
		element.dispatchEvent(new Event('scroll'));
	});
}
