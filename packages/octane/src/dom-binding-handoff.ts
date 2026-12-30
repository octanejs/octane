import { formatClientError } from './error-codes.client.generated.js';
import { BINDING_HANDOFF } from './signals/control-handoff.js';
import {
	BINDING_HANDOFF_EVENTS_USED,
	markBindingHandoffEventsUsed,
} from './signals/signal-flags.js';
import { setHostTimeout } from './host-task.js';

export { BINDING_HANDOFF };

/** Current early-owned range, not a license to render a different shape. */
export interface BindingHandoffRange {
	readonly kind: 'if' | 'view' | 'slot' | 'text';
	readonly end: Node;
	readonly arm?: number;
	readonly view?: string;
	readonly slot?: string | undefined;
}

/** A closed caller shape proven for this actual child range, never for its module globally. */
export interface BindingHandoffView {
	readonly id: string;
	readonly closedProps: readonly string[];
}

export interface BindingHandoffRest {
	readonly id: string;
	readonly node: number;
	readonly spread: number;
	readonly keys: readonly string[];
}

export interface BindingHandoff {
	readonly id: string;
	readonly root: Node;
	readonly anchor: Node;
	readonly end?: Node;
	/** A scalar host's declared native channels; descendants belong to other owners. */
	readonly host?: ReadonlySet<string>;
	/** Revisioned presentations return -1 while publication is in progress. */
	revision?(): number;
	ranges?(): ReadonlyMap<Node, BindingHandoffRange>;
	view?(root: Node): BindingHandoffView | undefined;
	rest?(element: Element, site: number): BindingHandoffRest | undefined;
	valid?(): boolean;
	/** A scalar host moved off its server site, which `node` (null: the end) in `parent` now holds. */
	displaced?(parent: Node, node: Node | null): boolean;
	/** One deferred retry; listener storage is allocated only when requested. */
	afterPublication?(callback: () => void): () => void;
	active(): boolean;
	retire(publish?: () => void): void;
	owner?: object | undefined;
}

export interface BindingHandoffCapability {
	[BINDING_HANDOFF](): BindingHandoff;
}

let events: WeakMap<Node, Map<string, number>> | undefined;
let delivered: WeakMap<Event, Map<Node, number>> | undefined;

/** @internal Reuse the adapter's native listener lifetime; no renderer dependency. */
export function registerBindingEvent(node: Node, type: string): () => void {
	const map = (events ??= new WeakMap());
	let counts = map.get(node);
	if (counts === undefined) map.set(node, (counts = new Map()));
	counts.set(type, (counts.get(type) ?? 0) + 1);
	return () => {
		const count = counts!.get(type)! - 1;
		if (count === 0) counts!.delete(type);
		else counts!.set(type, count);
		if (counts!.size === 0) map.delete(node);
	};
}

/** @internal Called only by a host explicitly acquiring bindingLeases. */
export function claimBindingHandoff(lease: BindingHandoff, owner: object): void {
	if (!lease.active() || lease.owner !== undefined) throw new Error(formatClientError(277));
	lease.owner = owner;
}

/** @internal Releasing a pending claim does not dispose the early presentation. */
export function releaseBindingHandoff(lease: BindingHandoff): void {
	lease.owner = undefined;
}

/** @internal Native adapters work before the host imports its renderer. */
export function hasBindingHandoffEvent(event: Event): boolean {
	if (events === undefined) return false;
	for (const node of event.composedPath()) {
		if (events.get(node as Node)?.has(event.type)) return true;
	}
	return false;
}

/** @internal A synchronous takeover must not redeliver the original native command. */
export function markBindingEvent(event: Event, node: Node, capture: boolean): void {
	markBindingHandoffEventsUsed();
	const map = (delivered ??= new WeakMap());
	let nodes = map.get(event);
	if (nodes === undefined) {
		map.set(event, (nodes = new Map()));
		const cleanup = () => {
			if (map.get(event) === nodes) map.delete(event);
		};
		// Trusted native dispatch can checkpoint microtasks between listeners.
		if (event.isTrusted) setHostTimeout(cleanup, 0);
		else queueMicrotask(cleanup);
	}
	nodes.set(node, (nodes.get(node) ?? 0) | (capture ? 2 : 1));
}

/** @internal Consume only this node/phase, preserving unrelated ancestor handlers. */
export function consumeBindingEvent(event: Event, node: Node, capture: boolean): boolean {
	if (!BINDING_HANDOFF_EVENTS_USED || delivered === undefined) return false;
	const nodes = delivered.get(event);
	const flags = nodes?.get(node) ?? 0;
	const bit = capture ? 2 : 1;
	if ((flags & bit) === 0) return false;
	if ((flags & ~bit) === 0) nodes!.delete(node);
	else nodes!.set(node, flags & ~bit);
	return true;
}

/** @internal The renderer's outermost native capture observer starts each dispatch. */
export function beginBindingEvent(event: Event): void {
	if (BINDING_HANDOFF_EVENTS_USED && delivered !== undefined) delivered.delete(event);
}
