// Optional interaction-capture and event-replay driver for `<Hydrate>`.
// Kept free of `runtime/*` imports so `octane/hydration`'s `interaction()`
// strategy never pulls the client runtime into non-runtime or SSR bundles.

import {
	HYDRATE_INTERACTION_DRIVER,
	setHydrateInteractionDriver,
	type HydrateInteractionDriver,
} from '../hydrate-capability-drivers.js';
import { HYDRATE_MARKER_SELECTOR, HYDRATE_WHEN_ATTR } from '../hydration-protocol.js';
import { HYDRATE_STREAM_TOKEN_ATTR, isRendererStreamBoundaryTemplate } from '../stream-protocol.js';
import type { HydrateSlot } from '../runtime/types.js';
import {
	HYDRATE_DEFAULT_INTERACTION_EVENTS,
	HYDRATE_INTERACTION_EVENTS_ATTR,
	HYDRATE_LIFECYCLE_INTERACTION_EVENTS,
	isHydrationLifecycleEvent,
} from './interaction-config.js';
import {
	HYDRATE_SUPPORTED_INTERACTION_EVENTS,
	hydrationEventPathWithin,
	initializeHydrationEventCapture,
	markDelegatedDynamicHydrationIntent,
	registerHydrationIntentBoundary,
	shouldPreventHydrationInteractionDefault,
	takeDelegatedDynamicHydrationIntent,
	takePendingHydrationIntents,
	unregisterHydrationIntentBoundary,
	wasEarlyHydrationIntentHandled,
	type HydrationIntentBoundary,
	type HydrationIntentBoundaryStatus,
	type HydrationReplayIntent,
} from './event-capture.js';
import { cloneHydrationReplayEvent } from './replay-event.js';
import type { HydrationStrategy } from './types.js';

function resolveEventPath(root: Element, path: number[]): Element | null {
	const streamToken = root.getAttribute(HYDRATE_STREAM_TOKEN_ATTR);
	let node: Element = root;
	for (let i = 0; i < path.length; i++) {
		let index = path[i];
		let next = node.firstElementChild;
		while (next !== null) {
			if (!isRendererStreamBoundaryTemplate(next, streamToken)) {
				if (index === 0) break;
				index--;
			}
			next = next.nextElementSibling;
		}
		if (next === null) return null;
		node = next;
	}
	return node;
}

function hydrateMarkerInteractionEvents(marker: Element): ReadonlyArray<string> | null {
	const when = marker.getAttribute(HYDRATE_WHEN_ATTR);
	if (when === 'dynamic') return HYDRATE_SUPPORTED_INTERACTION_EVENTS;
	if (when !== 'interaction') return null;
	const custom = marker.getAttribute(HYDRATE_INTERACTION_EVENTS_ATTR);
	return custom === null ? HYDRATE_DEFAULT_INTERACTION_EVENTS : custom.split(/\s+/).filter(Boolean);
}

function hydrateStrategyInteractionEvents(
	strategy: HydrationStrategy,
): ReadonlyArray<string> | null {
	if (strategy._t !== 'interaction') return null;
	const custom = strategy._a?.()?.[HYDRATE_INTERACTION_EVENTS_ATTR];
	return custom === undefined
		? HYDRATE_DEFAULT_INTERACTION_EVENTS
		: custom.split(/\s+/).filter(Boolean);
}

function queueHydrateIntent(
	state: HydrateSlot,
	intent: HydrationReplayIntent,
	resolveStrategy: (state: HydrateSlot) => HydrationStrategy,
	request: (state: HydrateSlot) => void,
): void {
	if (!state.hydrated && resolveStrategy(state)._t === 'never') return;
	if (!intent.earlyBinding) state.replays.push(intent);
	request(state);
}

/**
 * A boundary hydrates in render but replays its captured intent from a passive
 * effect after commit. Until that replay drains, later intent must queue behind
 * it: let through, it would reach the hydrated handlers first.
 */
function hydrateBoundaryReleased(state: HydrateSlot): boolean {
	return state.hydrated && state.replays.length === 0;
}

function handleRegisteredHydrationIntent(
	state: HydrateSlot,
	eventType: string,
	intent: HydrationReplayIntent | undefined,
	resolveStrategy: (state: HydrateSlot) => HydrationStrategy,
	request: (state: HydrateSlot) => void,
): HydrationIntentBoundaryStatus {
	if (hydrateBoundaryReleased(state)) return 'hydrated';
	const strategy = resolveStrategy(state);
	if (strategy._t === 'never' && !state.hydrated) return 'never';
	const status = hydrateStrategyInteractionEvents(strategy)?.includes(eventType)
		? 'handles'
		: 'dormant';
	// Pointer movement and cancellation extend a requested activation; alone,
	// they never wake the boundary.
	if (intent !== undefined && (state.activationRequested || !isHydrationLifecycleEvent(eventType)))
		queueHydrateIntent(state, intent, resolveStrategy, request);
	return status;
}

function installHydrateInteraction(
	state: HydrateSlot,
	strategy: HydrationStrategy,
	request: (state: HydrateSlot) => void,
): () => void {
	const ownEvents =
		hydrateStrategyInteractionEvents(strategy) ??
		// A parent-first replay may carry conservative intent for a dynamic marker
		// whose strategy could not yet be evaluated. Resolved boundaries get none.
		(state.delegatedDynamicIntent ? HYDRATE_SUPPORTED_INTERACTION_EVENTS : []);
	const events = new Set<string>(ownEvents);
	const descendants = state.wrapper.querySelectorAll(HYDRATE_MARKER_SELECTOR);
	for (let i = 0; i < descendants.length; i++) {
		const nestedEvents = hydrateMarkerInteractionEvents(descendants[i]);
		if (nestedEvents !== null) {
			for (let j = 0; j < nestedEvents.length; j++) events.add(nestedEvents[j]);
		}
	}
	// Document capture owns pointer movement and cancellation: they extend only a
	// press it captured, not an activation requested for any other reason.
	for (let i = 0; i < HYDRATE_LIFECYCLE_INTERACTION_EVENTS.length; i++) {
		events.delete(HYDRATE_LIFECYCLE_INTERACTION_EVENTS[i]);
	}
	if (events.size === 0) return () => undefined;

	const onIntent = (event: Event) => {
		if (wasEarlyHydrationIntentHandled(event) || hydrateBoundaryReleased(state)) return;
		// Constructors belong to each window; iframe nodes need realm-neutral checks.
		const rawTarget =
			event.target != null && typeof (event.target as Node).nodeType === 'number'
				? (event.target as Node)
				: null;
		const target =
			rawTarget?.nodeType === 1
				? (rawTarget as Element)
				: rawTarget !== null
					? rawTarget.parentElement
					: null;
		let marker: Element | null = target?.closest(HYDRATE_MARKER_SELECTOR) ?? state.wrapper;
		let matches = ownEvents.includes(event.type);
		const delegatedDynamicMarkers: Element[] = [];
		while (marker !== null && state.wrapper.contains(marker)) {
			if (marker !== state.wrapper) {
				const nestedEvents = hydrateMarkerInteractionEvents(marker);
				if (nestedEvents?.includes(event.type)) {
					matches = true;
					if (marker.getAttribute(HYDRATE_WHEN_ATTR) === 'dynamic') {
						delegatedDynamicMarkers.push(marker);
					}
				}
			}
			if (marker === state.wrapper) break;
			marker = marker.parentElement?.closest(HYDRATE_MARKER_SELECTOR) ?? null;
		}
		if (!matches) return;
		for (let i = 0; i < delegatedDynamicMarkers.length; i++) {
			markDelegatedDynamicHydrationIntent(delegatedDynamicMarkers[i]);
		}
		const path = hydrationEventPathWithin(state.wrapper, event.target);
		if (path === null) return;
		state.replays.push({ event, path });
		if (event.bubbles) {
			if (shouldPreventHydrationInteractionDefault(event)) event.preventDefault();
			event.stopPropagation();
			event.stopImmediatePropagation();
		}
		request(state);
	};
	for (const eventName of events) state.wrapper.addEventListener(eventName, onIntent, true);
	return () => {
		for (const eventName of events) state.wrapper.removeEventListener(eventName, onIntent, true);
	};
}

function replayHydrateIntents(state: HydrateSlot, isDiscarded: (node: Node) => boolean): void {
	const replays = state.replays;
	state.replays = [];
	for (let i = 0; i < replays.length; i++) {
		const replay = replays[i];
		const originalTarget = replay.event.target;
		// Intent captured on server DOM that a fallback discarded is dropped, as
		// React drops the replays of a boundary it renders on the client.
		if (
			originalTarget !== null &&
			typeof (originalTarget as Node).nodeType === 'number' &&
			isDiscarded(originalTarget as Node)
		)
			continue;
		// A streamed reveal can change the number of elements before an unrelated
		// live sibling. Preserve exact intent whenever its original element survived;
		// the filtered logical path remains the fallback for replaced server arms.
		const target =
			originalTarget !== null &&
			typeof (originalTarget as Node).nodeType === 'number' &&
			(originalTarget as Node).nodeType === 1 &&
			state.wrapper.contains(originalTarget as Node)
				? (originalTarget as Element)
				: resolveEventPath(state.wrapper, replay.path);
		if (target !== null) {
			const event = replay.event;
			// `click` is the platform exception among untrusted events: dispatching
			// the clone still runs its native activation behavior, so links navigate
			// and submit controls submit unless a hydrated handler prevents default.
			// Keep dispatchEvent here to preserve native activation and cancellation.
			target.dispatchEvent(cloneHydrationReplayEvent(event, target));
		}
	}
}

const DRIVER: HydrateInteractionDriver = {
	init: initializeHydrationEventCapture,
	takeDelegated: takeDelegatedDynamicHydrationIntent,
	register(wrapper, state, resolveStrategy, request) {
		const boundary: HydrationIntentBoundary = (eventType, intent) =>
			handleRegisteredHydrationIntent(state, eventType, intent, resolveStrategy, request);
		registerHydrationIntentBoundary(wrapper, boundary);
		return boundary;
	},
	unregister: unregisterHydrationIntentBoundary,
	takePending: takePendingHydrationIntents,
	install: installHydrateInteraction,
	replay: replayHydrateIntents,
};

export function enableHydrateInteraction(): void {
	if (HYDRATE_INTERACTION_DRIVER === null) setHydrateInteractionDriver(DRIVER);
}

/**
 * Wrap a public interaction entry behind a pure annotation so any bundle that
 * references it installs the driver at module load — even when the reference
 * sits inside a dormant Hydrate child — while bundles without it drop the
 * entire capture and replay subsystem.
 */
export function withHydrateInteraction<T>(entry: T): T {
	enableHydrateInteraction();
	return entry;
}
