/**
 * Services: a function names what it needs, and a plug-in decides what stands
 * behind the name. This module is the contract both sides share. It holds no
 * services itself: `octane/inject/host` starts plug-ins, and the server
 * integration says which request is running.
 */

/** How long one instance of a service lives: as long as its place, or one request. */
export type ServiceLifetime = 'place' | 'request';

/** A service's name and type. It says nothing about where the service comes from. */
export interface Service<T> {
	readonly key: string;
	readonly each: ServiceLifetime;
	/** Type only; never set. */
	readonly _?: T;
}

export interface ServiceOptions {
	/** `'request'` makes one instance per request, for what differs between readers. */
	each?: 'request';
}

/** What a place plug-in's `setup` receives. */
export interface SetupContext<T> {
	/** A service this plug-in listed in `needs`. */
	use<U>(service: Service<U>): U;
	/** Hand over the service. `setup` must call this once before it finishes. */
	provide(service: Service<T>, value: T): void;
	/** Runs when the plug-in stops, last registered first. */
	undo(fn: () => unknown): void;
}

/** What a per-request plug-in's `each` receives. */
export interface EachContext {
	readonly request: Request;
	/** A service this plug-in listed in `needs`, as this request sees it. */
	use<U>(service: Service<U>): U;
	/** Runs when the request is over, last registered first. */
	undo(fn: () => unknown): void;
}

export interface PlaceProvider<T> {
	needs?: readonly Service<any>[];
	setup(context: SetupContext<T>): void | Promise<void>;
}

export interface RequestProvider<T> {
	needs?: readonly Service<any>[];
	/** Synchronous: `take()` returns the service, not a promise for it. */
	each(context: EachContext): T;
}

/** One implementation of one service, as `provides` returns it. */
export interface Plugin<T = unknown> {
	readonly service: Service<T>;
	readonly needs: readonly Service<any>[];
	readonly setup: ((context: SetupContext<T>) => void | Promise<void>) | null;
	readonly each: ((context: EachContext) => T) | null;
}

/** The services one request sees. A host opens it and the request closes it. */
export interface ServiceScope {
	take<T>(service: Service<T>): T;
	close(): void;
}

// Bundlers and dev servers can evaluate this module more than once, so the
// running request is found through a global symbol, and a service is matched by
// its key, never by the identity of the object `service()` returned.
const SCOPE_SOURCE = Symbol.for('octane.inject.scope');
const globals = globalThis as typeof globalThis & {
	[SCOPE_SOURCE]?: () => ServiceScope | undefined;
};

/** Declare a service: a key and a type. */
export function service<T>(key: string, options?: ServiceOptions): Service<T> {
	if (typeof key !== 'string' || key === '') {
		throw new TypeError('service() needs a non-empty key');
	}
	return { key, each: options?.each === 'request' ? 'request' : 'place' };
}

/**
 * Say what stands behind a service. A function makes it once, `setup` makes it
 * once after the services it needs, and `each` makes one per request.
 */
export function provides<T>(
	service: Service<T>,
	provider: (() => T) | PlaceProvider<T> | RequestProvider<T>,
): Plugin<T> {
	const key = service.key;
	let setup: Plugin<T>['setup'] = null;
	let each: Plugin<T>['each'] = null;
	let needs: readonly Service<any>[] = [];
	if (typeof provider === 'function') {
		setup = ({ provide }) => provide(service, provider());
	} else {
		const given = provider as Partial<PlaceProvider<T> & RequestProvider<T>>;
		if ((given.setup === undefined) === (given.each === undefined)) {
			throw new TypeError(`provides("${key}") takes either setup or each`);
		}
		setup = given.setup ?? null;
		each = given.each ?? null;
		needs = given.needs ?? needs;
	}
	if ((each !== null) !== (service.each === 'request')) {
		throw new TypeError(
			each !== null
				? `"${key}" lives as long as its place, so provide it with setup. For one per request, declare it with service("${key}", { each: 'request' }).`
				: `"${key}" is made for each request, so provide it with each.`,
		);
	}
	return { service, needs, setup, each };
}

/**
 * The service the running request sees; fails when nothing provides it. Server
 * only for now: in the browser nothing says which services are running.
 */
export function take<T>(service: Service<T>): T {
	const scope = globals[SCOPE_SOURCE]?.();
	if (scope === undefined) {
		throw new Error(
			`"${service.key}" was asked for where no services are running. On the server, ask inside a request, after the services middleware, and not while a module loads. The browser has no services yet.`,
		);
	}
	return scope.take(service);
}

/** `take` under the name components use: `const words = inject(Words)`. */
export { take as inject };

/** @internal Host integration: how to find the running request's services. */
export function __setServiceScopeSource(source: () => ServiceScope | undefined): void {
	globals[SCOPE_SOURCE] = source;
}
