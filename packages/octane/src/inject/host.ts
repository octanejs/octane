/**
 * Starts plug-ins, replaces them while requests run, and gives each request the
 * services it started with.
 *
 * A generation is one immutable set of started plug-ins. A request pins the
 * current generation when it opens, so a replacement never changes what a
 * running request sees. A replaced plug-in stops once every request that could
 * see it is over, or after the drain time.
 */
import type { EachContext, Plugin, Service, ServiceScope } from './index.js';

export interface ServiceHostOptions {
	/**
	 * How long, in milliseconds, a replaced plug-in waits for the requests still
	 * using it before it stops anyway. Defaults to 30 seconds; `Infinity` waits
	 * for the last request.
	 */
	drain?: number;
	/** Receives errors from undo functions that run in the background. Defaults to `console.error`. */
	onError?: (error: unknown) => void;
}

export interface ServiceHost {
	/** Start every plug-in, each after the services it needs. */
	start(): Promise<void>;
	/** Add a plug-in, or swap the one that provides the same service. Requests in flight keep the old one. */
	replace(plugin: Plugin<any>): Promise<void>;
	/** Stop every plug-in, each before the services it needs. */
	stop(): Promise<void>;
	/** The services of one request. Close it when the request's response is complete. */
	open(input: { request: Request }): ServiceScope;
}

type Plugins = Map<string, Plugin<any>>;

/** One started place plug-in. */
interface Live {
	readonly plugin: Plugin<any>;
	readonly value: unknown;
	readonly undos: (() => unknown)[];
}

interface Generation {
	readonly plugins: Plugins;
	readonly lives: Map<string, Live>;
	open: number;
	/** Set when the generation is replaced: the plug-ins no later generation has, dependents first. */
	retired: Live[] | null;
	timer: ReturnType<typeof setTimeout> | null;
	/** True once its retired plug-ins have stopped; late closes are then ignored. */
	done: boolean;
}

const fail = (code: string, message: string) => Object.assign(new Error(message), { code });

/**
 * The plug-ins in an order where each follows what it needs. Refuses a need
 * nothing provides, a circle, and a place plug-in that needs a per-request
 * service, since it would outlive the request.
 */
function ordered(plugins: Plugins): Plugin<any>[] {
	const order: Plugin<any>[] = [];
	const state = new Map<string, 1 | 2>();
	const path: string[] = [];
	const visit = (plugin: Plugin<any>): void => {
		const key = plugin.service.key;
		const seen = state.get(key);
		if (seen === 2) return;
		if (seen === 1) {
			const circle = [...path.slice(path.indexOf(key)), key].join(' → ');
			throw fail('OCTANE_SERVICE_CYCLE', `"${key}" needs itself: ${circle}`);
		}
		state.set(key, 1);
		path.push(key);
		for (const need of plugin.needs) {
			const provider = plugins.get(need.key);
			if (provider === undefined) {
				throw fail(
					'OCTANE_SERVICE_MISSING',
					`"${key}" needs "${need.key}", which nothing provides here`,
				);
			}
			if (plugin.each === null && provider.each !== null) {
				throw fail(
					'OCTANE_SERVICE_LIFETIME',
					`"${key}" outlives a request, so it cannot need "${need.key}", which is made for each one`,
				);
			}
			visit(provider);
		}
		path.pop();
		state.set(key, 2);
		order.push(plugin);
	};
	for (const plugin of plugins.values()) visit(plugin);
	return order;
}

function allowed(plugin: Plugin<any>, service: Service<unknown>): void {
	for (const need of plugin.needs) if (need.key === service.key) return;
	throw fail(
		'OCTANE_SERVICE_UNDECLARED',
		`"${plugin.service.key}" uses "${service.key}" without listing it in needs`,
	);
}

/** Run undo functions last first. Every one runs; the failures are returned. */
async function undo(undos: (() => unknown)[]): Promise<unknown[]> {
	const errors: unknown[] = [];
	for (let index = undos.length - 1; index >= 0; index--) {
		try {
			await undos[index]();
		} catch (error) {
			errors.push(error);
		}
	}
	return errors;
}

async function startPlugin(
	plugin: Plugin<any>,
	valueOf: (service: Service<unknown>) => unknown,
): Promise<Live> {
	const key = plugin.service.key;
	const undos: (() => unknown)[] = [];
	let provided = false;
	let value: unknown;
	try {
		await plugin.setup!({
			use(service) {
				allowed(plugin, service);
				return valueOf(service) as never;
			},
			provide(service, given) {
				if (service.key !== key || provided) {
					throw fail(
						'OCTANE_SERVICE_PROVIDE',
						provided ? `"${key}" was provided twice` : `"${key}" cannot provide "${service.key}"`,
					);
				}
				provided = true;
				value = given;
			},
			undo(fn) {
				undos.push(fn);
			},
		});
		if (!provided) {
			throw fail('OCTANE_SERVICE_PROVIDE', `"${key}" finished setup without providing itself`);
		}
	} catch (error) {
		await undo(undos);
		throw error;
	}
	return { plugin, value, undos };
}

class RequestScope implements ServiceScope {
	private made: Map<string, unknown> | null = null;
	private undos: (() => unknown)[] | null = null;
	private closed = false;

	constructor(
		private readonly generation: Generation,
		private readonly request: Request,
		private readonly release: (generation: Generation, undos: (() => unknown)[] | null) => void,
	) {}

	take<T>(service: Service<T>): T {
		const key = service.key;
		const live = this.generation.lives.get(key);
		if (live !== undefined) return live.value as T;
		if (this.made?.has(key)) return this.made.get(key) as T;
		const plugin = this.generation.plugins.get(key);
		if (plugin === undefined) {
			throw fail('OCTANE_SERVICE_MISSING', `Nothing provides "${key}" here`);
		}
		if (this.closed) {
			throw fail(
				'OCTANE_SERVICE_CLOSED',
				`"${key}" was first asked for after its request was over`,
			);
		}
		const context: EachContext = {
			request: this.request,
			use: (need) => {
				allowed(plugin, need);
				return this.take(need);
			},
			undo: (fn) => {
				(this.undos ??= []).push(fn);
			},
		};
		const value = plugin.each!(context);
		if (typeof (value as PromiseLike<unknown> | null)?.then === 'function') {
			throw fail(
				'OCTANE_SERVICE_ASYNC',
				`"${key}" returned a promise from each. Return the service, and wait inside its methods.`,
			);
		}
		(this.made ??= new Map()).set(key, value);
		return value as T;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.release(this.generation, this.undos);
	}
}

export function createServiceHost(
	plugins: readonly Plugin<any>[],
	options: ServiceHostOptions = {},
): ServiceHost {
	const drain = options.drain ?? 30_000;
	const report = options.onError ?? ((error: unknown) => console.error(error));
	const declared: Plugins = new Map();
	for (const plugin of plugins) {
		const key = plugin.service.key;
		if (declared.has(key)) {
			throw fail(
				'OCTANE_SERVICE_DUPLICATE',
				`Two plug-ins provide "${key}". Keep one, or swap it in later with replace().`,
			);
		}
		declared.set(key, plugin);
	}

	let current: Generation | null = null;
	/** Replaced generations that still have plug-ins to stop, oldest first. */
	const draining: Generation[] = [];
	// start, replace and stop run one at a time, in call order.
	let queue: Promise<unknown> = Promise.resolve();
	const serial = <T>(task: () => Promise<T>): Promise<T> => {
		const run = queue.then(task);
		queue = run.catch(() => {});
		return run;
	};

	const stopLives = async (lives: Live[]): Promise<unknown[]> => {
		const errors: unknown[] = [];
		for (const live of lives) errors.push(...(await undo(live.undos)));
		return errors;
	};

	// A plug-in lives through consecutive generations, and a request of any of
	// them may hold it. So a generation's retired plug-ins stop only once it and
	// every older generation have no request left.
	const sweep = (): void => {
		while (draining.length > 0 && draining[0].open === 0) {
			const generation = draining.shift()!;
			generation.done = true;
			if (generation.timer !== null) clearTimeout(generation.timer);
			void stopLives(generation.retired!).then((errors) => errors.forEach(report));
		}
	};

	const release = (generation: Generation, undos: (() => unknown)[] | null): void => {
		if (undos !== null) void undo(undos).then((errors) => errors.forEach(report));
		if (generation.done) return;
		generation.open--;
		if (generation !== current) sweep();
	};

	const retire = (generation: Generation, retired: Live[]): void => {
		generation.retired = retired;
		draining.push(generation);
		if (generation.open > 0 && drain !== Infinity) {
			generation.timer = setTimeout(() => {
				// Older generations were replaced earlier, so their time is up too.
				for (const old of draining) {
					old.open = 0;
					if (old === generation) break;
				}
				sweep();
			}, drain);
			(generation.timer as { unref?: () => void }).unref?.();
		}
		sweep();
	};

	/** Start `starting` in order. On a failure, stop what started and rethrow. */
	const startAll = async (starting: Plugin<any>[], lives: Map<string, Live>): Promise<void> => {
		const started: Live[] = [];
		try {
			for (const plugin of starting) {
				const live = await startPlugin(plugin, (need) => lives.get(need.key)!.value);
				lives.set(plugin.service.key, live);
				started.push(live);
			}
		} catch (error) {
			(await stopLives(started.reverse())).forEach(report);
			throw error;
		}
	};

	return {
		start: () =>
			serial(async () => {
				if (current !== null) return;
				const lives = new Map<string, Live>();
				await startAll(
					ordered(declared).filter((plugin) => plugin.each === null),
					lives,
				);
				current = {
					plugins: declared,
					lives,
					open: 0,
					retired: null,
					timer: null,
					done: false,
				};
			}),

		replace: (plugin) =>
			serial(async () => {
				const before = current;
				if (before === null) {
					throw fail('OCTANE_SERVICE_HOST', 'Start the service host before replacing a plug-in');
				}
				const key = plugin.service.key;
				const next: Plugins = new Map(before.plugins).set(key, plugin);
				// The new plug-in restarts, and so does every place plug-in that
				// reaches it through needs, since each holds what it was given.
				const restart = new Set([key]);
				const order = ordered(next);
				for (const candidate of order) {
					if (candidate.needs.some((need) => restart.has(need.key))) {
						restart.add(candidate.service.key);
					}
				}
				const lives = new Map(before.lives);
				const retired: Live[] = [];
				for (const name of restart) {
					const old = lives.get(name);
					if (old !== undefined) retired.push(old);
					lives.delete(name);
				}
				await startAll(
					order.filter((item) => item.each === null && restart.has(item.service.key)),
					lives,
				);
				current = { plugins: next, lives, open: 0, retired: null, timer: null, done: false };
				// `order` put needs first, so reversed it stops dependents first.
				retire(before, retired.reverse());
			}),

		stop: () =>
			serial(async () => {
				const last = current;
				if (last === null) return;
				current = null;
				const errors: unknown[] = [];
				for (const generation of draining.splice(0)) {
					generation.done = true;
					if (generation.timer !== null) clearTimeout(generation.timer);
					errors.push(...(await stopLives(generation.retired!)));
				}
				last.done = true;
				const order = ordered(last.plugins).reverse();
				const lives = order.flatMap((plugin) => last.lives.get(plugin.service.key) ?? []);
				errors.push(...(await stopLives(lives)));
				if (errors.length > 0) throw new AggregateError(errors, 'Some services failed to stop');
			}),

		open({ request }) {
			if (current === null) {
				throw fail(
					'OCTANE_SERVICE_HOST',
					'Start the service host before a request asks for services',
				);
			}
			current.open++;
			return new RequestScope(current, request, release);
		},
	};
}
