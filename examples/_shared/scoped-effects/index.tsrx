// Trial stand-ins for the scoped primitives that would replace general effects
// in Strong mode. They are userland: each one is a compatibility module built on
// the general effect hooks, so the examples can try the API shapes before any
// runtime work. Example source imports these instead of `useEffect`,
// `useLayoutEffect`, `useInsertionEffect` and `useEffectEvent`; only this module
// may use them.
//
// The module is `.tsrx` so every app's build compiles it. A plain `.ts` here sits
// outside each app's root with no manifest that declares Octane, so the plugin
// passes it through unslotted and each primitive's inner hooks share one slot.
//
// Known gaps compared with the runtime version:
// - The compiler would infer the inputs of `useSubscribe` and `useResource`;
//   here callers pass them.
// - Attachments are hooks returning a callback ref, because a plain call in
//   `ref={…}` cannot keep identity without runtime support.
// - `afterCommit` is `useAfterCommit()`, which bumps its own component so the
//   queued callback runs in the commit that carries the caller's updates.
//   `useSubscribe`'s `afterCommit` option uses it too, so each notification
//   re-renders the subscriber; the runtime version would queue on the commit.

import {
	useCallback,
	useEffect,
	useEffectEvent,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from 'octane';

type RefLike<T> = { readonly current: T | null };
type Target<T> = T | RefLike<T> | null | undefined;

function resolve<T>(target: Target<T>): T | null {
	if (target == null) return null;
	if (typeof target === 'object' && 'current' in (target as object)) {
		return (target as RefLike<T>).current;
	}
	return target as T;
}

type EventMapOf<T> = T extends Window
	? WindowEventMap
	: T extends Document
		? DocumentEventMap
		: Record<string, Event>;

/**
 * Listen for `type` on `target` while this call site renders. The handler always
 * sees the latest render. Put the call inside an `@if` arm to listen only while
 * the arm renders. The `'window'` target names the browser window without reading
 * it in render, so the call is safe in a component the server renders.
 */
export function useEventListener<K extends keyof WindowEventMap & string>(
	target: 'window',
	type: K,
	handler: (event: WindowEventMap[K]) => void,
	options?: { capture?: boolean },
): void;
export function useEventListener<T extends EventTarget, K extends keyof EventMapOf<T> & string>(
	target: Target<T>,
	type: K,
	handler: (event: EventMapOf<T>[K]) => void,
	options?: { capture?: boolean },
): void;
export function useEventListener(
	target: Target<EventTarget> | 'window',
	type: string,
	handler: (event: Event) => void,
	options?: { capture?: boolean },
): void {
	const onEvent = useEffectEvent(handler);
	const capture = options?.capture ?? false;
	useLayoutEffect(() => {
		const node = target === 'window' ? window : resolve(target);
		if (!node) return undefined;
		const listener = (event: Event) => onEvent(event);
		node.addEventListener(type, listener, capture);
		return () => node.removeEventListener(type, listener, capture);
	}, [target, type, capture]);
}

export type SubscribeOptions<A extends unknown[]> = {
	/**
	 * Reads the source's current value. The handler receives it when this call
	 * site subscribes, on mount and whenever `inputs` change. For a source whose
	 * listener takes no arguments, `true` calls the handler on subscribe.
	 */
	current?: (() => A) | (A extends [] ? true : never);
	/**
	 * Calls the handler after the commit that applies the updates the
	 * notification scheduled, never inside the source's own notification. Use it
	 * when the handler calls back into the source, such as a router.
	 */
	afterCommit?: boolean;
};

/**
 * Subscribe with a function that takes a listener and returns its disposer, such
 * as `router.subscribe` or `store.subscribe`. It resubscribes when `inputs`
 * change; the runtime version would infer them. Without `afterCommit`, a handler
 * called synchronously by the source returns its value to the source.
 */
export function useSubscribe<A extends unknown[], R>(
	subscribe: (listener: (...args: A) => R) => (() => void) | void,
	handler: (...args: A) => R,
	inputs: readonly unknown[] = [],
	options: SubscribeOptions<A> = {},
): void {
	const onEvent = useEffectEvent(handler);
	const latestSubscribe = useEffectEvent(subscribe);
	const readCurrent = useEffectEvent((): A | undefined => {
		const current = options.current;
		return current === true ? ([] as unknown[] as A) : current?.();
	});
	const after = useAfterCommit();
	const afterCommit = options.afterCommit ?? false;
	useLayoutEffect(() => {
		const stop = latestSubscribe((...args: A) => {
			if (!afterCommit) return onEvent(...args);
			after(() => onEvent(...args));
			return undefined as R;
		});
		// A layout effect already runs after the commit.
		const initial = readCurrent();
		if (initial !== undefined) onEvent(...initial);
		return typeof stop === 'function' ? stop : undefined;
	}, [...inputs, afterCommit]);
}

/**
 * A timer this call site owns, for work an event schedules. `start(fn, ms)` runs
 * `fn` once after `ms`, replacing any run still pending; `cancel()` drops it. A
 * pending run is dropped on unmount, so `fn` never runs after the component is
 * gone. Read `pending` in events, never in render.
 */
export interface Timer {
	start(fn: () => void, ms: number): void;
	cancel(): void;
	readonly pending: boolean;
}

export function useTimer(): Timer {
	const [timer] = useState((): Timer => {
		let id: ReturnType<typeof setTimeout> | undefined;
		const cancel = () => {
			if (id !== undefined) clearTimeout(id);
			id = undefined;
		};
		return {
			start(fn, ms) {
				cancel();
				id = setTimeout(() => {
					id = undefined;
					fn();
				}, ms);
			},
			cancel,
			get pending() {
				return id !== undefined;
			},
		};
	});
	useLayoutEffect(() => timer.cancel, [timer]);
	return timer;
}

/** Calls `handler` once, `ms` milliseconds after this call site mounts or `ms` changes. */
export function useTimeout(handler: () => void, ms: number): void {
	const onTimeout = useEffectEvent(handler);
	useEffect(() => {
		const id = setTimeout(() => onTimeout(), ms);
		return () => clearTimeout(id);
	}, [ms]);
}

/**
 * An AbortSignal that aborts when this call site unmounts. Pass it to work an
 * event starts, such as `fetch`. To clean up other event-started work on
 * unmount, register a stable function from the event with
 * `signal.addEventListener('abort', fn, { once: true })`; the platform registers
 * the same function once however many events add it. It aborts at layout time,
 * before passive cleanups run.
 */
export function useAbortSignal(): AbortSignal {
	const [controller] = useState(() => new AbortController());
	useLayoutEffect(() => () => controller.abort(), [controller]);
	return controller.signal;
}

const noopSubscribe = () => () => {};

/** `false` on the server and during hydration, then `true`. */
export function useHydrated(): boolean {
	return useSyncExternalStore(
		noopSubscribe,
		() => true,
		() => false,
	);
}

function subscribeOnline(notify: () => void) {
	window.addEventListener('online', notify);
	window.addEventListener('offline', notify);
	return () => {
		window.removeEventListener('online', notify);
		window.removeEventListener('offline', notify);
	};
}

/** Whether the browser reports a network connection. */
export function useOnline(serverValue = true): boolean {
	return useSyncExternalStore(
		subscribeOnline,
		() => navigator.onLine,
		() => serverValue,
	);
}

/**
 * Returns `after(fn)`: call it from an event handler, Action, or primitive
 * handler to run `fn` once, at layout time, after the commit that applies the
 * updates scheduled so far. Use it for focus or scroll that follows a change the
 * event made. The runtime version would be a plain `afterCommit(fn)` function.
 */
export function useAfterCommit(): (fn: () => void) => void {
	const queue = useRef<Array<() => void>>([]);
	const [, bump] = useState(0);
	useLayoutEffect(() => {
		if (queue.current.length === 0) return;
		const pending = queue.current;
		queue.current = [];
		for (const fn of pending) fn();
	}, null);
	return useCallback((fn: () => void) => {
		queue.current.push(fn);
		bump((count) => count + 1);
	}, []);
}

/**
 * A callback ref that focuses its element whenever `active` becomes true, and on
 * mount if it is already true. Combine it with other refs: `ref={[input, focus]}`.
 */
export function useFocusWhen(active: boolean): (element: HTMLElement | null) => void {
	const element = useRef<HTMLElement | null>(null);
	useLayoutEffect(() => {
		if (active) element.current?.focus();
	}, [active]);
	return useCallback((node: HTMLElement | null) => {
		element.current = node;
	}, []);
}

/** A callback ref for a `<dialog>` that is shown modally while `open` is true. */
export function useModalWhen(open: boolean): (element: HTMLDialogElement | null) => void {
	const element = useRef<HTMLDialogElement | null>(null);
	useLayoutEffect(() => {
		const dialog = element.current;
		if (!dialog) return undefined;
		if (open && !dialog.open) dialog.showModal();
		if (!open && dialog.open) dialog.close();
		return undefined;
	}, [open]);
	return useCallback((node: HTMLDialogElement | null) => {
		element.current = node;
	}, []);
}

/**
 * A definition: imperative glue for one external system, described once at
 * module scope. It cannot see component state. Function props reach it as
 * stable wrappers that call the latest function and do nothing after `destroy`.
 * Data props are compared shallowly: without `update`, a change destroys and
 * recreates the instance.
 */
export type ResourceDefinition<P extends object, I> = {
	timing?: 'layout' | 'passive';
	create(props: P, context: { signal: AbortSignal }): I;
	update?(instance: I, props: P, previous: P): void;
	destroy?(instance: I): void;
};

export function defineResource<P extends object, I>(
	definition: ResourceDefinition<P, I>,
): ResourceDefinition<P, I> {
	return definition;
}

/**
 * Owns one instance of a definition while this call site renders. The handle can
 * be read in events, never in render.
 */
export function useResource<P extends object, I>(
	definition: ResourceDefinition<P, I>,
	props: P,
): { readonly current: I | undefined } {
	const handle = useRef<I | undefined>(undefined);
	const latest = useRef(props);
	const keys = Object.keys(props).sort();
	const dataKeys = keys.filter((key) => typeof (props as any)[key] !== 'function');
	const functionKeys = keys.filter((key) => typeof (props as any)[key] === 'function');
	const data = dataKeys.map((key) => (props as any)[key]);
	const recreateOn = definition.update ? [] : data;
	const timing = definition.timing ?? 'layout';

	// Every commit publishes the latest props, so function wrappers call the
	// latest handlers even when no data prop changed.
	useLayoutEffect(() => {
		latest.current = props;
	}, null);

	const view = (alive: { current: boolean }): P => {
		const result: any = {};
		for (const key of dataKeys) {
			Object.defineProperty(result, key, {
				enumerable: true,
				get: () => (latest.current as any)[key],
			});
		}
		for (const key of functionKeys) {
			result[key] = (...args: unknown[]) =>
				alive.current ? (latest.current as any)[key](...args) : undefined;
		}
		return result;
	};

	const connect = () => {
		const alive = { current: true };
		const controller = new AbortController();
		const instance = definition.create(view(alive), { signal: controller.signal });
		handle.current = instance;
		return () => {
			alive.current = false;
			controller.abort();
			handle.current = undefined;
			definition.destroy?.(instance);
		};
	};

	useLayoutEffect(() => (timing === 'layout' ? connect() : undefined), [...recreateOn, timing]);
	useEffect(() => (timing === 'passive' ? connect() : undefined), [...recreateOn, timing]);

	const previous = useRef<P | null>(null);
	useLayoutEffect(() => {
		const before = previous.current;
		previous.current = props;
		if (before && definition.update && handle.current !== undefined) {
			definition.update(handle.current, props, before);
		}
	}, data);

	return handle;
}
