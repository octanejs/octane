/**
 * `octane/worker`: the one Octane entry a `module worker` block may import.
 *
 * A worker function's arguments and result are copied with structured clone.
 * `transfer(value, buffers)` marks an argument the page passes, or a result the
 * function returns, so that `buffers` move to the other thread instead: the
 * sender's copies are detached once the call is sent. Mark the argument or the
 * result itself, not a value nested inside it.
 */
import { sharedScope } from './worker-protocol.js';

export { transfer } from './worker-protocol.js';

/**
 * Marks a worker function as one any of the page's workers may run, so calls
 * started together run in parallel: `export const resize = pooled((image) => …)`.
 * Each worker has its own copy of the block, so a pooled function must not rely
 * on module state another call left behind. Every other function runs on one
 * worker, where module state exists once per page.
 */
export function pooled<Fn extends (...args: any[]) => any>(fn: Fn): Fn {
	return fn;
}

/**
 * Names the scope the page shares its `module sharedWorker` blocks in, such as
 * the signed-in account. Tabs of one build that set the same key share one
 * worker, and the key is `''` until set. A new key leaves the old worker: the
 * calls still running there reject, and nothing it sends later reaches the
 * page. The page's next call starts or joins the new scope's worker.
 */
export function sharedWorkerScope(key: string): void {
	if (key === sharedScope.key) return;
	sharedScope.key = key;
	sharedScope.changed();
}

/**
 * A worker function's optional final parameter. The page passes
 * `WorkerCallOptions` in its place.
 */
export interface WorkerCallContext {
	/**
	 * Aborted when the page aborts its signal, which rejects the page's call at
	 * once. The worker hears of it only when the call awaits.
	 */
	readonly signal: AbortSignal;
	/**
	 * Whether the page aborted the call, for a loop that never awaits to poll.
	 * In a cross-origin isolated page it reads a flag the page shares with the
	 * call, so it turns true at once. Elsewhere it is `signal.aborted`, which
	 * changes only between awaits.
	 */
	readonly aborted: boolean;
	/**
	 * Reports progress to the page's `onProgress`. The page hears at most one
	 * report every 16 ms, always the latest, and the last report before the
	 * call returns. Without an `onProgress`, a report costs nothing. On the
	 * server it does nothing, since hydration takes the result without calling
	 * the worker.
	 */
	progress(value: number): void;
}

// The global scopes of `module worker` and `module sharedWorker` blocks, after
// TypeScript's webworker lib, declared here because one program cannot load it
// beside the page's DOM lib. Editors type a block's globals with `WorkerGlobal`.

interface WorkerGlobalScopeEventMap {
	error: ErrorEvent;
	languagechange: Event;
	offline: Event;
	online: Event;
	rejectionhandled: PromiseRejectionEvent;
	unhandledrejection: PromiseRejectionEvent;
}

/** The global scope every worker has. */
export interface WorkerGlobalScope extends EventTarget, FontFaceSource, WindowOrWorkerGlobalScope {
	readonly location: WorkerLocation;
	readonly navigator: WorkerNavigator;
	/** The scope, with the globals it shares with the page, such as `Math`. */
	readonly self: this & Omit<typeof globalThis, keyof Window>;
	onerror: ((this: WorkerGlobalScope, ev: ErrorEvent) => any) | null;
	onlanguagechange: ((this: WorkerGlobalScope, ev: Event) => any) | null;
	onoffline: ((this: WorkerGlobalScope, ev: Event) => any) | null;
	ononline: ((this: WorkerGlobalScope, ev: Event) => any) | null;
	onrejectionhandled: ((this: WorkerGlobalScope, ev: PromiseRejectionEvent) => any) | null;
	onunhandledrejection: ((this: WorkerGlobalScope, ev: PromiseRejectionEvent) => any) | null;
	importScripts(...urls: (string | URL)[]): void;
	addEventListener<K extends keyof WorkerGlobalScopeEventMap>(
		type: K,
		listener: (this: WorkerGlobalScope, ev: WorkerGlobalScopeEventMap[K]) => any,
		options?: boolean | AddEventListenerOptions,
	): void;
	addEventListener(
		type: string,
		listener: EventListenerOrEventListenerObject,
		options?: boolean | AddEventListenerOptions,
	): void;
	removeEventListener<K extends keyof WorkerGlobalScopeEventMap>(
		type: K,
		listener: (this: WorkerGlobalScope, ev: WorkerGlobalScopeEventMap[K]) => any,
		options?: boolean | EventListenerOptions,
	): void;
	removeEventListener(
		type: string,
		listener: EventListenerOrEventListenerObject,
		options?: boolean | EventListenerOptions,
	): void;
}

interface SharedWorkerGlobalScopeEventMap extends WorkerGlobalScopeEventMap {
	connect: MessageEvent;
}

/** The global scope of a `module sharedWorker` block, which has no `postMessage`. */
export interface SharedWorkerGlobalScope extends WorkerGlobalScope {
	readonly name: string;
	onconnect: ((this: SharedWorkerGlobalScope, ev: MessageEvent) => any) | null;
	close(): void;
	addEventListener<K extends keyof SharedWorkerGlobalScopeEventMap>(
		type: K,
		listener: (this: SharedWorkerGlobalScope, ev: SharedWorkerGlobalScopeEventMap[K]) => any,
		options?: boolean | AddEventListenerOptions,
	): void;
	addEventListener(
		type: string,
		listener: EventListenerOrEventListenerObject,
		options?: boolean | AddEventListenerOptions,
	): void;
	removeEventListener<K extends keyof SharedWorkerGlobalScopeEventMap>(
		type: K,
		listener: (this: SharedWorkerGlobalScope, ev: SharedWorkerGlobalScopeEventMap[K]) => any,
		options?: boolean | EventListenerOptions,
	): void;
	removeEventListener(
		type: string,
		listener: EventListenerOrEventListenerObject,
		options?: boolean | EventListenerOptions,
	): void;
}

interface DedicatedWorkerGlobalScopeEventMap extends WorkerGlobalScopeEventMap {
	message: MessageEvent;
	messageerror: MessageEvent;
}

/** The global scope of a `module worker` block. */
export interface DedicatedWorkerGlobalScope extends WorkerGlobalScope, AnimationFrameProvider {
	readonly name: string;
	onmessage: ((this: DedicatedWorkerGlobalScope, ev: MessageEvent) => any) | null;
	onmessageerror: ((this: DedicatedWorkerGlobalScope, ev: MessageEvent) => any) | null;
	close(): void;
	postMessage(message: any, transfer: Transferable[]): void;
	postMessage(message: any, options?: StructuredSerializeOptions): void;
	addEventListener<K extends keyof DedicatedWorkerGlobalScopeEventMap>(
		type: K,
		listener: (this: DedicatedWorkerGlobalScope, ev: DedicatedWorkerGlobalScopeEventMap[K]) => any,
		options?: boolean | AddEventListenerOptions,
	): void;
	addEventListener(
		type: string,
		listener: EventListenerOrEventListenerObject,
		options?: boolean | AddEventListenerOptions,
	): void;
	removeEventListener<K extends keyof DedicatedWorkerGlobalScopeEventMap>(
		type: K,
		listener: (this: DedicatedWorkerGlobalScope, ev: DedicatedWorkerGlobalScopeEventMap[K]) => any,
		options?: boolean | EventListenerOptions,
	): void;
	removeEventListener(
		type: string,
		listener: EventListenerOrEventListenerObject,
		options?: boolean | EventListenerOptions,
	): void;
}

interface WorkerLocation {
	readonly hash: string;
	readonly host: string;
	readonly hostname: string;
	readonly href: string;
	readonly origin: string;
	readonly pathname: string;
	readonly port: string;
	readonly protocol: string;
	readonly search: string;
	toString(): string;
}

interface WorkerNavigator
	extends
		NavigatorBadge,
		NavigatorConcurrentHardware,
		NavigatorID,
		NavigatorLanguage,
		NavigatorLocks,
		NavigatorOnLine,
		NavigatorStorage {
	readonly mediaCapabilities: MediaCapabilities;
	readonly permissions: Permissions;
	readonly serviceWorker: ServiceWorkerContainer;
}

interface Constructor<T> {
	prototype: T;
	new (): T;
}

// Each block's scope, with its scope interfaces as constructors.
interface WorkerBlockGlobals {
	worker: DedicatedWorkerGlobalScope & {
		WorkerGlobalScope: Constructor<WorkerGlobalScope>;
		DedicatedWorkerGlobalScope: Constructor<DedicatedWorkerGlobalScope>;
	};
	sharedWorker: SharedWorkerGlobalScope & {
		WorkerGlobalScope: Constructor<WorkerGlobalScope>;
		SharedWorkerGlobalScope: Constructor<SharedWorkerGlobalScope>;
	};
}

declare const notAWorkerGlobal: unique symbol;

/** A page global, such as `document`, that a worker block's scope lacks. */
interface NotAWorkerGlobal<Name extends string> {
	readonly [notAWorkerGlobal]: Name;
}

/**
 * Global `Name` in a `module worker` or `module sharedWorker` block: its type
 * in the block's scope, or `NotAWorkerGlobal` for a page global the scope
 * lacks. Editors declare each such global a block reads with it.
 */
export type WorkerGlobal<
	Kind extends keyof WorkerBlockGlobals,
	Name extends string,
> = Name extends keyof WorkerBlockGlobals[Kind]
	? WorkerBlockGlobals[Kind][Name]
	: NotAWorkerGlobal<Name>;

/** What the page passes in place of a worker function's `WorkerCallContext`. */
export interface WorkerCallOptions {
	signal?: AbortSignal;
	onProgress?: (value: number) => void;
}

type CallerArguments<Args extends unknown[]> = Args extends [...infer Input, unknown?]
	? [...Input, options?: WorkerCallOptions]
	: never;

// A function argument stays on the page, and the worker awaits its result, so
// the page's function may answer at once or with a promise.
type PageCallback<T> = T extends (...args: infer Args) => infer Result
	? (...args: Args) => Awaited<Result> | PromiseLike<Awaited<Result>>
	: T;

type PageArguments<Args extends unknown[]> = { [K in keyof Args]: PageCallback<Args[K]> };

type WorkerStream<T, TReturn, TNext> = Required<AsyncIterator<T, TReturn, TNext>> &
	AsyncIterable<T, TReturn, TNext>;

// The values a generator's declared return type produces, or unknown ones
// when it is too wide to say, such as `object`.
type StreamOf<Result> = [Result] extends [AsyncIterator<infer T, infer TReturn, infer TNext>]
	? WorkerStream<T, TReturn, TNext>
	: [Result] extends [Iterator<infer T, infer TReturn, infer TNext>]
		? WorkerStream<T, TReturn, TNext>
		: [Result] extends [AsyncIterable<infer T, infer TReturn, infer TNext>]
			? WorkerStream<T, TReturn, TNext>
			: [Result] extends [Iterable<infer T, infer TReturn, infer TNext>]
				? WorkerStream<T, TReturn, TNext>
				: WorkerStream<unknown, unknown, unknown>;

/**
 * A `module worker` export as the page calls it: always async, and, when
 * `HasContext`, taking `WorkerCallOptions` in place of its final
 * `WorkerCallContext`. When `IsGenerator`, the call returns an async iterator
 * over the values the generator yields instead. Editors pass both flags from
 * the export's declaration. A function argument stays on the page, where the
 * worker calls it back.
 */
export type WorkerFunction<
	Fn extends (...args: any[]) => any,
	HasContext extends boolean = false,
	IsGenerator extends boolean = false,
> = (
	...args: PageArguments<HasContext extends true ? CallerArguments<Parameters<Fn>> : Parameters<Fn>>
) => IsGenerator extends true ? StreamOf<ReturnType<Fn>> : Promise<Awaited<ReturnType<Fn>>>;
