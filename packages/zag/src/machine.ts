import type {
	ActionsOrFn,
	Bindable,
	BindableContext,
	BindableRefs,
	ChooseFn,
	ComputedFn,
	EffectParams,
	EffectRecord,
	EffectsOrFn,
	GuardFn,
	InputProps,
	Machine,
	MachineSchema,
	Params,
	Service,
} from '@zag-js/core';
import {
	createReplaceTracker,
	createScope,
	findTransition,
	getExitEnterStates,
	hasTag,
	INIT_STATE,
	isWatchEffect,
	MachineStatus,
	matchesState,
	registerMachine,
	resolveStateValue,
	watchEffect,
} from '@zag-js/core';
import { toArray } from '@zag-js/utils/array';
import { noop } from '@zag-js/utils/functions';
import { ensure, isFunction, isString, warn } from '@zag-js/utils/guard';
import { compact, isEqual } from '@zag-js/utils/object';
import { flushSync, useMemo, useRef } from 'octane';

import { useBindable } from './bindable';
import { splitSlot, subSlot } from './internal';
import { useRefs } from './refs';
import { useConst, useStableFn } from './stable';
import { useEffectSync, useTrack } from './track';
import { useSafeLayoutEffect } from './use-layout-effect';

export function useMachine<T extends MachineSchema>(
	machine: Machine<T>,
	userProps?: InputProps<T>,
): Service<T>;
export function useMachine<T extends MachineSchema>(...rawArgs: unknown[]): Service<T> {
	const [args, slot] = splitSlot(rawArgs);
	const [machine, suppliedProps = {}] = args as [Machine<T>, InputProps<T>?];
	const userProps = (suppliedProps ?? {}) as InputProps<T>;

	const scope = useMemo(
		() => {
			const { id, ids, getRootNode } = userProps as any;
			return createScope({ id, ids, getRootNode });
		},
		[userProps],
		subSlot(slot, 'scope'),
	);

	const debug = (...args: any[]) => {
		if (machine.debug) console.log(...args);
	};

	const props: any = machine.props?.({ props: compact(userProps), scope }) ?? userProps;
	const prop = useProp(props, subSlot(slot, 'prop'));

	let bindableIndex = 0;
	let cleanupIndex = 0;
	let bindableRefIndex = 0;
	const bindable = Object.assign(
		<TValue>(params: () => any) =>
			useBindable<TValue>(params, subSlot(slot, `context-bindable:${bindableIndex++}`)),
		{
			cleanup: (fn: VoidFunction) =>
				useBindable.cleanup(fn, subSlot(slot, `context-cleanup:${cleanupIndex++}`)),
			ref: <TValue>(defaultValue: TValue) =>
				useBindable.ref(defaultValue, subSlot(slot, `context-ref:${bindableRefIndex++}`)),
		},
	) as typeof useBindable;

	const context = machine.context?.({
		prop,
		bindable,
		scope,
		flush,
		getContext() {
			return ctx as any;
		},
		getComputed() {
			return computed as any;
		},
		getRefs() {
			return refs as any;
		},
		getEvent() {
			return getEvent();
		},
	});

	const contextRef = useLiveRef<any>(context, subSlot(slot, 'context'));
	const ctx: BindableContext<T> = useConst(
		() => ({
			get(key) {
				return contextRef.current?.[key].ref.current;
			},
			set(key, value) {
				contextRef.current?.[key].set(value);
			},
			initial(key) {
				return contextRef.current?.[key].initial;
			},
			hash(key) {
				const current = contextRef.current?.[key].get();
				return contextRef.current?.[key].hash(current);
			},
		}),
		subSlot(slot, 'context-api'),
	);

	const effects = useRef(new Map<number, EffectRecord>(), subSlot(slot, 'effects'));
	const effectId = useRef(0, subSlot(slot, 'effect-id'));
	const transitionRef = useRef<any>(null, subSlot(slot, 'transition'));
	let notify: VoidFunction = noop;

	const previousEventRef = useRef<any>(null, subSlot(slot, 'previous-event'));
	const eventRef = useRef<any>({ type: '' }, subSlot(slot, 'event'));

	const getEvent = () => ({
		...eventRef.current,
		current() {
			return eventRef.current;
		},
		previous() {
			return previousEventRef.current;
		},
	});

	const getState = () => ({
		...state,
		matches(...values: T['state'][]) {
			return values.some((value) => matchesState(state.ref.current as string, value as string));
		},
		hasTag(tag: T['tag']) {
			return hasTag(machine, state.ref.current, tag);
		},
	});

	const refs: BindableRefs<T> = useRefs(
		machine.refs?.({ prop, context: ctx }) ?? {},
		subSlot(slot, 'refs'),
	);

	const transition = useStableFn<Service<T>['send']>(
		(event) => {
			if (statusRef.current !== MachineStatus.Started) {
				// Held until the first start, e.g. the focus from `autoFocus` during commit.
				pendingEventsRef.current?.push(event);
				return;
			}

			previousEventRef.current = eventRef.current;
			eventRef.current = event;

			const currentState = getCurrentState();
			const { transitions, source } = findTransition(machine, currentState, event.type as string);
			const selectedTransition = choose(transitions);
			if (!selectedTransition) return;

			transitionRef.current = selectedTransition;
			const target = resolveStateValue(machine, selectedTransition.target ?? currentState, source);
			debug(
				'transition',
				event.type,
				selectedTransition.target || currentState,
				`(${selectedTransition.actions})`,
			);

			if (target !== currentState) {
				flushSync(() => state.set(target));
			} else if (selectedTransition.reenter) {
				state.invoke(currentState, currentState);
			} else {
				action(selectedTransition.actions ?? []);
			}
		},
		subSlot(slot, 'transition-fn'),
	);

	const replaceTracker = useConst(createReplaceTracker, subSlot(slot, 'replace-tracker'));

	const send = useStableFn<Service<T>['send']>(
		(event) => {
			const key = event.replaces;
			const token = key ? replaceTracker.claim(key) : undefined;
			queueMicrotask(() => {
				if (key && token && replaceTracker.isReplaced(key, token)) return;
				transition(event);
			});
		},
		subSlot(slot, 'send'),
	);

	const computed: ComputedFn<T> = useStableFn(
		(key) => {
			ensure(machine.computed, () => '[zag-js] No computed object found on machine');
			const fn = machine.computed[key];
			return fn({
				context: ctx as any,
				event: getEvent(),
				prop,
				refs,
				scope,
				computed: computed as any,
			});
		},
		subSlot(slot, 'computed'),
	);

	let trackIndex = 0;
	const track = (deps: any[], trackedEffect: VoidFunction) =>
		useTrack(deps, trackedEffect, subSlot(slot, `track:${trackIndex++}`));

	const getParams = (): Params<T> => ({
		state: getState(),
		context: ctx,
		event: getEvent(),
		prop,
		send,
		action,
		guard,
		track,
		refs,
		computed,
		flush,
		scope,
		choose,
	});

	const action = (keys: ActionsOrFn<T> | undefined) => {
		const strings = isFunction(keys) ? keys(getParams()) : keys;
		if (!strings) return;
		const functions = strings.map((key) => {
			const fn = machine.implementations?.actions?.[key];
			if (!fn) warn(`[zag-js] No implementation found for action "${JSON.stringify(key)}"`);
			return fn;
		});
		for (const fn of functions) fn?.(getParams());
	};

	const guard = (key: T['guard'] | GuardFn<T>) => {
		if (isFunction(key)) return key(getParams());
		const fn = machine.implementations?.guards?.[key];
		if (!fn) warn(`[zag-js] No implementation found for guard "${JSON.stringify(key)}"`);
		return fn?.(getParams());
	};

	const getEffectParams = (): EffectParams<T> => ({ ...getParams(), watchEffect });

	const startEffects = (path: string, keys: EffectsOrFn<T> | undefined) => {
		const strings = isFunction(keys) ? keys(getParams()) : keys;
		if (!strings) return;

		for (const key of strings) {
			const fn = machine.implementations?.effects?.[key];
			if (!fn) {
				warn(`[zag-js] No implementation found for effect "${JSON.stringify(key)}"`);
				continue;
			}

			const result = fn(getEffectParams());

			// One record per invocation, so a re-entered path keeps every setup's own cleanup.
			const id = ++effectId.current;
			const record: EffectRecord = { id, path, cleanup: undefined };

			if (isWatchEffect(result)) {
				record.deps = result.deps;
				record.setup = result.setup;
				const cleanup = result.setup();
				record.cleanup = isFunction(cleanup) ? cleanup : undefined;
				// Snapshot after setup, so a dep that setup itself touches cannot loop.
				record.values = result.deps.map((dependency) => dependency());
			} else if (isFunction(result)) {
				record.cleanup = result;
			}

			effects.current.set(id, record);
		}

		notify();
	};

	const stopEffects = (path: string) => {
		for (const [id, record] of effects.current) {
			if (record.path !== path) continue;
			record.cleanup?.('exit');
			effects.current.delete(id);
		}
		notify();
	};

	const reconcileEffects = () => {
		if (statusRef.current !== MachineStatus.Started) return;

		let stale: EffectRecord[] | undefined;

		for (const record of effects.current.values()) {
			const deps = record.deps;
			if (!deps) continue;
			const next = deps.map((dependency) => dependency());
			if (!next.some((value, index) => !isEqual(record.values![index], value))) continue;
			record.values = next;
			// setup() reads live values, so an already-queued restart covers this change too.
			if (record.pending) continue;
			record.pending = true;
			(stale ??= []).push(record);
		}

		if (!stale) return;

		// Restart off the tracked scope, so setup()'s reads don't subscribe the reconciler.
		queueMicrotask(() => {
			for (const record of stale) {
				record.pending = false;
				if (!effects.current.has(record.id)) continue;
				record.cleanup?.('restart');
				const cleanup = record.setup!();
				record.cleanup = isFunction(cleanup) ? cleanup : undefined;
			}
		});
	};

	const choose: ChooseFn<T> = (transitions) =>
		toArray(transitions).find((transition) => {
			let result = !transition.guard;
			if (isString(transition.guard)) result = !!guard(transition.guard);
			else if (isFunction(transition.guard)) result = transition.guard(getParams());
			return result;
		});

	const state = useBindable(
		() => ({
			defaultValue: resolveStateValue(machine, machine.initialState({ prop })),
			onChange(nextState, previousState) {
				const { exiting, entering } = getExitEnterStates(
					machine,
					previousState,
					nextState,
					transitionRef.current?.reenter,
				);

				exiting.forEach((item) => stopEffects(item.path));
				exiting.forEach((item) => action(item.state?.exit));
				action(transitionRef.current?.actions);

				entering.forEach((item) => startEffects(item.path, item.state?.effects));

				if (previousState === INIT_STATE) {
					action(machine.entry);
					startEffects(INIT_STATE, machine.effects);
				}

				entering.forEach((item) => action(item.state?.entry));
			},
		}),
		subSlot(slot, 'state'),
	);

	const hydratedStateRef = useRef<string | undefined>(undefined, subSlot(slot, 'hydrated-state'));
	const statusRef = useRef(MachineStatus.NotStarted, subSlot(slot, 'status'));
	// `null` once started, so events sent after unmount are dropped.
	const pendingEventsRef = useRef<Parameters<Service<T>['send']>[0][] | null>(
		[],
		subSlot(slot, 'pending-events'),
	);
	const getStatus = useStableFn(() => statusRef.current, subSlot(slot, 'get-status'));

	// The last committed service, and who hears each commit, for the machine registry.
	const serviceRef = useRef<Service<T> | null>(null, subSlot(slot, 'service'));
	const commitListeners = useConst(
		() => new Set<VoidFunction>(),
		subSlot(slot, 'commit-listeners'),
	);
	useSafeLayoutEffect(
		() => {
			serviceRef.current = service;
			commitListeners.forEach((fn) => fn());
		},
		undefined,
		subSlot(slot, 'commit'),
	);

	useSafeLayoutEffect(
		() => {
			let cancelled = false;
			let didStart = false;
			let unregister: VoidFunction | undefined;
			queueMicrotask(() => {
				if (cancelled) return;
				const started = statusRef.current === MachineStatus.Started;
				didStart = true;
				statusRef.current = MachineStatus.Started;
				debug(started ? 'rehydrating...' : 'initializing...');
				const initialState = hydratedStateRef.current ?? state.initial!;
				state.invoke(initialState, started ? state.get() : INIT_STATE);

				const pendingEvents = pendingEventsRef.current;
				pendingEventsRef.current = null;
				pendingEvents?.forEach((event) => transition(event));

				unregister = registerMachine({
					machine,
					getService: () => serviceRef.current!,
					subscribe(fn) {
						commitListeners.add(fn);
						return () => commitListeners.delete(fn);
					},
				});
			});

			const records = effects.current;
			return () => {
				cancelled = true;
				unregister?.();
				const currentState = getCurrentState();
				debug('unmounting...');
				hydratedStateRef.current = currentState;
				statusRef.current = MachineStatus.Stopped;
				records.forEach((record) => record.cleanup?.('exit'));
				effects.current = new Map();
				transitionRef.current = null;

				queueMicrotask(() => {
					if (didStart) action(machine.exit);
					statusRef.current = MachineStatus.Stopped;
				});
			};
		},
		[],
		subSlot(slot, 'lifecycle'),
	);

	const getCurrentState = () =>
		'ref' in state ? state.ref.current : (state as Bindable<string>).get();

	machine.watch?.(getParams());

	notify = useEffectSync(reconcileEffects, subSlot(slot, 'reconcile-effects'));

	const service = {
		state: getState(),
		send,
		context: ctx,
		prop,
		scope,
		refs,
		computed,
		event: getEvent(),
		getStatus,
	} as Service<T>;

	return service;
}

function useLiveRef<T>(value: T, slot: symbol) {
	const ref = useRef(value, slot);
	ref.current = value;
	return ref;
}

function useProp<T>(value: T, slot: symbol) {
	const ref = useLiveRef(value, slot);
	return useStableFn(
		function get<K extends keyof T>(key: K): T[K] {
			return ref.current[key];
		},
		subSlot(slot, 'get'),
	);
}

function flush(fn: VoidFunction) {
	queueMicrotask(() => {
		flushSync(() => fn());
	});
}
