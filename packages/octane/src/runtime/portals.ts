// Portals
//
// createPortal, portal slots and targets, and portal event ranges.

import { CURSOR } from './hydration.js';
import { hydrating } from '../hydration-flag.js';
import { __profileTrackComponent } from '../profiling.js';
import { ELEMENT_TAG, PORTAL_TAG } from '../runtime-tags.js';
import { profilePortalComponent } from './profile-probes.js';
import type {
	ComponentBody,
	Scope,
	ChildSlot,
	Block,
	ElementDescriptor,
	OutputHandler,
} from './types.js';
import {
	noop,
	activityPortalCreated,
	MEMO_BAIL,
	ROOT_RENDER_ROLLBACK,
	installKeyedReconciler,
} from './drivers.js';
import { enablePortalEvents, KEYED_LISTS_USED, FRAGMENT_REFS } from '../capability-flags.js';
import { focusEntry } from '../focus-flag.js';
import { renderBlock } from './signal-owners.js';
import { type FragmentInstance, fragmentDirectNodes } from './refs.js';
import {
	journalUndo,
	journalRootProperty,
	activeFragments,
	registerPortalEventRange,
	unregisterPortalEventRange,
} from './engine.js';
import { blockIsAncestorOf } from './effects.js';
import { createBlock, renderReturnedValue, unmountBlock, registerSlot } from './block.js';
import { CURRENT_BLOCK, ROOT_RENDER_TRANSACTION } from './render.js';
import { renderPortalChild } from './signal-bindings.js';
import { childSlot } from './child-slots.js';
import { CHILDREN_BODY } from './component-slots.js';
import { nodeAfterPortalRange } from './deopt.js';
import { moveBlockBefore } from './lists.js';
import {
	queueFrontier,
	noteFrontierMember,
	atCommit,
	queueRootDeletion,
	defersRootUnmount,
} from './commit.js';
import { getNextSibling } from './templates.js';
import {
	retireHostRange,
	registerDelegationTarget,
	unregisterDelegationTarget,
	prepareRegisteredPortalEventOwners,
} from './events.js';
import { type ControlledState, restoreControlledElement } from './forms.js';

declare const __OCTANE_PROFILE_ENABLED__: boolean;

// A PortalSlot installs its consumers before deferred range publication. Keep
// them installed after the last removal: an event can still be between capture
// and bubble with a route through the former portal.
export let preparePortalEventOwners: typeof prepareRegisteredPortalEventOwners = noop;
export let teardownPortalState: typeof teardownRegisteredPortalState = noop;
export let releasePortalTarget: typeof releaseRegisteredPortalTarget = noop;
// childSlot's optional value regimes. A portal, signal handle or Context
// reaches a renderable hole only from its creator: createPortal installs the
// portal regime, signal bindings the handle subscription, and context creation
// the Context read, so bundles without them keep only these truthiness tests.
export let PORTAL_CHILD: typeof renderPortalChild | null = null;

/**
 * Reassert every armed control in `form` — called right after an
 * octane-driven `form.reset()` (requestFormReset / a successful
 * `<form action={fn}>`): the native reset restored DEFAULTS; controlled
 * fields snap back to their rendered values (React parity). User-initiated
 * reset BUTTONS are untouched (React doesn't restore there either; controlled
 * values return at the next commit).
 */
export function reassertControlledIn(form: HTMLFormElement): void {
	const els = form.elements;
	for (let i = 0; i < els.length; i++) {
		if (((els[i] as any).$$ctrl as ControlledState | undefined) !== undefined) {
			restoreControlledElement(els[i] as Element);
		}
	}
}

// ---------------------------------------------------------------------------
// Portals — createPortal renders into a foreign DOM target while staying
// part of the React-tree for context / unmount / event delegation.
// ---------------------------------------------------------------------------

export interface PortalSlot {
	__kind: 'portalSlotSlot';
	block: Block | null;
	target: Element | DocumentFragment | null;
	key: string | null;
	// The element type the body block was built for (see portalChildType).
	childType: unknown;
	host: Node;
	start: Comment | null;
	end: Comment | null;
	/** Its target delegates its events: from creation, or from the commit that inserts it. */
	registered: boolean;
	fragmentOwners?: FragmentInstance | readonly FragmentInstance[] | undefined;
	fragmentAnchor?: Node | undefined;
	sourceAnchor?: Node;
	interleavedFragment?: FragmentInstance;
	/**
	 * The first mount's render threw (it suspended). Its markers sit where that
	 * attempt put them, so the commit that completes it moves them to the end of the
	 * target: a late commit lands after what the target already holds.
	 */
	unplaced?: boolean;
}

function movePortalToEnd(state: PortalSlot): void {
	// Cleared here, at the commit, so a discarded retry keeps the portal unplaced
	// and a render queued twice moves it once.
	if (state.unplaced !== true) return;
	state.unplaced = false;
	const start = state.start;
	const end = state.end;
	const parent = start === null ? null : start.parentNode;
	if (parent === null || end === null || end.parentNode !== parent) return;
	if (
		state.block === null ||
		state.interleavedFragment !== undefined ||
		getNextSibling(end) === null
	)
		return;
	moveBlockBefore(state.block, null);
}

export function installPortalEvents(): void {
	if (preparePortalEventOwners === noop) {
		enablePortalEvents();
		preparePortalEventOwners = prepareRegisteredPortalEventOwners;
		teardownPortalState = teardownRegisteredPortalState;
		releasePortalTarget = releaseRegisteredPortalTarget;
	}
}

/**
 * Give a portal its share of its target's event delegation. Portal target
 * hosts handlers stamped via the same `el.$oclick = …` mechanism as the main
 * tree, so it needs the delegated listeners too. Refcounted: a target hosting
 * two portals attaches once, detaches when the last portal unmounts.
 */
function registerPortalTarget(portal: PortalSlot): void {
	const target = portal.target;
	// Torn down before the commit that would have inserted it.
	if (target === null) return;
	registerPortalEventRange(target, portal);
	registerDelegationTarget(target);
	portal.registered = true;
}

function portalImpl(
	parentScope: Scope,
	slotKey: number,
	target: Element | DocumentFragment | 'body',
	body: ComponentBody,
	props: any,
	host: Node | undefined,
	env: any[] | undefined,
	fragmentOwners: FragmentInstance | readonly FragmentInstance[] | undefined,
	fragmentAnchor: Node | undefined,
	renderState: (
		prev: PortalSlot | null,
		parentBlock: Block,
		target: Element | DocumentFragment,
		rawBody: ComponentBody | unknown,
		rawProps: any,
		host: Node,
		env: any[] | undefined,
		key: string | null,
		adoptOwner?: Scope | ChildSlot,
		adoptKey?: number,
	) => PortalSlot,
): void {
	if (CURRENT_BLOCK?.pending && !CURRENT_BLOCK.crossRenderUpdate) return;
	if (target === 'body') target = document.body;
	const prev = parentScope.slots[slotKey] as PortalSlot | undefined;
	const key = portalKey(props);
	if (
		FRAGMENT_REFS &&
		fragmentAnchor !== undefined &&
		fragmentOwners === undefined &&
		prev !== undefined &&
		prev.unplaced !== true &&
		prev.target === target
	) {
		// It moves committed nodes of the target, so it lands at commit, before
		// what this render's commit then inserts there.
		atCommit(prepareFragmentPortalInterleaving, prev);
	}
	const state = renderState(
		prev ?? null,
		parentScope.block,
		target,
		body,
		key === null ? props : undefined,
		// `host` (passed by the compiler) is the JSX element that contains the
		// createPortal call — the natural "logical parent" for event bubbling. When
		// the portal is at top level the compiler passes the block's parentNode.
		host || parentScope.block.parentNode,
		env,
		key,
		parentScope,
		slotKey,
	);
	// A new or rebuilt slot is already registered: it takes its place before its
	// body first renders, so a suspended body keeps its hook state for the retry.
	if (FRAGMENT_REFS && fragmentOwners !== undefined && fragmentAnchor !== undefined) {
		registerFragmentPortalOwners(state, fragmentOwners, fragmentAnchor);
	} else if (fragmentAnchor !== undefined) {
		// A Fragment ref rendered inside this portal belongs to its source-tree
		// position, not the foreign target's physical position. Only the rare
		// compiler-normalized root portal passes this ownerless source anchor.
		state.sourceAnchor = fragmentAnchor;
		let child: ChildNode | null = getNextSibling(state.start!);
		while (child !== null && child !== state.end) {
			if (child.nodeType === 8) {
				const foreignEnd = (child as any).$$portalEnd as Node | undefined;
				if (foreignEnd !== undefined) {
					child = nodeAfterPortalRange(child, foreignEnd) as ChildNode | null;
					continue;
				}
				(child as any).$$portalSourceAnchor = fragmentAnchor;
			}
			child = getNextSibling(child);
		}
	}
}

/**
 * Mount `body` into `target` (a foreign DOM element), as a child of the
 * current Block in the Block tree. Re-rendering the enclosing Block re-runs
 * the portal body in place. Unmounting the enclosing Block tears the portal
 * down and removes its DOM from `target`.
 */
export function portal(
	parentScope: Scope,
	slotKey: number,
	target: Element | DocumentFragment | 'body',
	body: ComponentBody,
	props: any,
	host?: Node,
	// Hoisted-helper env tuple (compiled-output Phase 2): the `__portal$N`
	// body's captured parent locals — stamped as block.extra below.
	env?: any[],
	// Present only when this portal is a direct logical child of Fragment refs.
	fragmentOwners?: FragmentInstance | readonly FragmentInstance[],
	fragmentAnchor?: Node,
): void {
	portalImpl(
		parentScope,
		slotKey,
		target,
		body,
		props,
		host,
		env,
		fragmentOwners,
		fragmentAnchor,
		renderPortalState,
	);
}

/**
 * Compiler-proven void `@{}` portal call site: the body is already a compiled
 * ComponentBody with no value return, so it needs neither `normalizePortalBody`,
 * `childSlot`, nor `renderReturnedValue`.
 */
export function portalVoid(
	parentScope: Scope,
	slotKey: number,
	target: Element | DocumentFragment | 'body',
	body: ComponentBody,
	props: any,
	host?: Node,
	env?: any[],
	fragmentOwners?: FragmentInstance | readonly FragmentInstance[],
	fragmentAnchor?: Node,
): void {
	portalImpl(
		parentScope,
		slotKey,
		target,
		body,
		props,
		host,
		env,
		fragmentOwners,
		fragmentAnchor,
		renderVoidPortalState,
	);
}

/**
 * A rebuilt portal's previous slot is already torn down, or deferred to this
 * root's commit, so keeping its registry entry would retain it and its markers
 * until the owner unmounts. The new slot takes the same entry. On rollback the
 * journal restores `prev` there, and the new slot is released by its own
 * creation undo and JOURNAL_CREATED rather than by registerSlot's unmount.
 */
function replacePortalSlot(scope: Scope, prev: PortalSlot, state: PortalSlot): void {
	const slots = scope._slots;
	const index = slots === null ? -1 : slots.indexOf(prev);
	if (index === -1) {
		registerSlot(scope, state);
		return;
	}
	journalRootProperty(slots!, index, prev);
	slots![index] = state;
}

/**
 * Hand a new portal slot to its owner before the body's first render: a Scope
 * (the compiler's `portal()` helper, keyed by `slotKey`) or a `childSlot` state
 * (the value path).
 */
function adoptPortalState(
	owner: Scope | ChildSlot,
	slotKey: number | undefined,
	prev: PortalSlot | null,
	state: PortalSlot,
): void {
	if (slotKey !== undefined) adoptPortalSlot(owner as Scope, slotKey, prev, state);
	else {
		journalRootProperty(owner, 'portal', (owner as ChildSlot).portal);
		(owner as ChildSlot).portal = state;
	}
}

/**
 * Register a portal's new slot in its parent scope. A rebuild returns a fresh
 * slot, which takes over the replaced one's entry. This runs before the body's
 * first render, so a body that suspends or throws leaves the slot behind, as a
 * component slot does, and its retry resumes the same block and hook state.
 */
function adoptPortalSlot(
	parentScope: Scope,
	slotKey: number,
	prev: PortalSlot | null,
	state: PortalSlot,
): void {
	journalRootProperty(parentScope.slots, slotKey, parentScope.slots[slotKey]);
	parentScope.slots[slotKey] = state;
	if (prev === null) registerSlot(parentScope, state);
	else replacePortalSlot(parentScope, prev, state);
}

/**
 * Match React's append-to-container semantics for the narrow case where a
 * portal-root Fragment gains a trailing child after another portal mounted in
 * the same target. Keep foreign ranges inside the owner's markers temporarily;
 * a cold cleanup evacuates them before its ordinary contiguous-range teardown.
 */
function prepareFragmentPortalInterleaving(portal: PortalSlot): void {
	const start = portal.start;
	const end = portal.end;
	const target = portal.target;
	const block = portal.block;
	if (start === null || end === null || target === null || block === null) return;
	const firstForeign = getNextSibling(end);
	if (firstForeign === null || (firstForeign as any).$$portalEnd === undefined) return;

	let fragment = portal.interleavedFragment;
	if (fragment === undefined) {
		for (const candidate of activeFragments) {
			if (
				candidate._ownerBlock === block &&
				candidate._startMarker.previousSibling === start &&
				getNextSibling(candidate._endMarker) === end
			) {
				fragment = candidate;
				break;
			}
		}
		if (fragment === undefined) return;
	}

	let lastChild: Element | Text | null = null;
	for (const child of fragmentDirectNodes(fragment)) lastChild = child;
	const tail =
		lastChild === null ? getNextSibling(fragment._startMarker) : getNextSibling(lastChild);
	if (tail === null || tail === end) return;
	for (let node: ChildNode | null = tail; node !== end; node = getNextSibling(node)) {
		if (node === null || node.nodeType !== 8) return;
	}

	const foreignStarts: Node[] = [];
	let after: ChildNode | null = firstForeign;
	while (after !== null) {
		const foreignEnd = (after as any).$$portalEnd as Node | undefined;
		if (foreignEnd === undefined || foreignEnd.parentNode !== target) break;
		foreignStarts.push(after);
		after = getNextSibling(foreignEnd);
	}
	if (foreignStarts.length === 0) return;

	let cursor: ChildNode | null = tail;
	while (cursor !== null) {
		const next: ChildNode | null = getNextSibling(cursor);
		target.insertBefore(cursor, after);
		if (cursor === end) break;
		cursor = next;
	}

	const anchors = (fragment._portalAnchors ??= new Map());
	for (const foreignStart of foreignStarts) anchors.set(foreignStart, new Set());
	if (portal.interleavedFragment === undefined) {
		portal.interleavedFragment = fragment;
		(block.cleanups ??= []).push(() => evacuateInterleavedPortalRanges(portal));
	}
}

/** Move independent nested portal ranges outside their temporary owner. */
function evacuateInterleavedPortalRanges(portal: PortalSlot): void {
	const start = portal.start;
	const end = portal.end;
	const target = portal.target;
	if (start === null || end === null || target === null || end.parentNode !== target) return;
	const destination = getNextSibling(end);
	let node: ChildNode | null = getNextSibling(start);
	while (node !== null && node !== end) {
		const foreignEnd = (node as any).$$portalEnd as Node | undefined;
		if (foreignEnd === undefined || foreignEnd.parentNode !== target) {
			node = getNextSibling(node);
			continue;
		}
		const following = getNextSibling(foreignEnd);
		let cursor: Node | null = node;
		while (cursor !== null) {
			const next: Node | null = getNextSibling(cursor);
			target.insertBefore(cursor, destination);
			if (cursor === foreignEnd) break;
			cursor = next;
		}
		node = following;
	}
}

function registerFragmentPortalOwners(
	portal: PortalSlot,
	owners: FragmentInstance | readonly FragmentInstance[],
	anchor: Node,
): void {
	const previous = portal.fragmentOwners;
	if (previous !== undefined) {
		if (portal.fragmentAnchor === anchor) {
			if (!Array.isArray(previous) && !Array.isArray(owners) && previous === owners) return;
			if (Array.isArray(previous) && Array.isArray(owners) && previous.length === owners.length) {
				let sameOwners = true;
				for (let index = 0; index < previous.length; index++) {
					if (previous[index] !== owners[index]) {
						sameOwners = false;
						break;
					}
				}
				if (sameOwners) return;
			}
		}
		unregisterFragmentPortalOwners(portal);
	}
	portal.fragmentOwners = owners;
	portal.fragmentAnchor = anchor;
	if (Array.isArray(owners)) {
		for (const owner of owners) owner._registerPortal(portal, anchor);
	} else {
		(owners as FragmentInstance)._registerPortal(portal, anchor);
	}
	if (previous === undefined) {
		(portal.block!.cleanups ??= []).push(() => unregisterFragmentPortalOwners(portal));
	}
}

function unregisterFragmentPortalOwners(portal: PortalSlot): void {
	const owners = portal.fragmentOwners;
	const anchor = portal.fragmentAnchor;
	if (owners === undefined || anchor === undefined) return;
	portal.fragmentOwners = undefined;
	portal.fragmentAnchor = undefined;
	if (Array.isArray(owners)) {
		for (const owner of owners) owner._unregisterPortal(portal, anchor);
	} else {
		(owners as FragmentInstance)._unregisterPortal(portal, anchor);
	}
}

/** Infer owner refs for a value-position portal from its stable source anchor. */
export function registerValuePortalFragmentOwners(
	portal: PortalSlot,
	parentBlock: Block,
	anchor: Node,
): void {
	let firstOwner: FragmentInstance | null = null;
	let nestedOwners: FragmentInstance[] | null = null;
	for (const fragment of activeFragments) {
		const owner = fragment._ownerBlock;
		if (owner !== parentBlock && !blockIsAncestorOf(owner, parentBlock)) continue;
		if (fragment._startMarker.parentNode !== anchor.parentNode) continue;
		if (
			(fragment._startMarker.compareDocumentPosition(anchor) & Node.DOCUMENT_POSITION_FOLLOWING) ===
			0
		) {
			continue;
		}
		if (
			(fragment._endMarker.compareDocumentPosition(anchor) & Node.DOCUMENT_POSITION_PRECEDING) ===
			0
		) {
			continue;
		}
		if (firstOwner === null) {
			firstOwner = fragment;
		} else {
			(nestedOwners ??= [firstOwner]).push(fragment);
		}
	}
	if (firstOwner !== null) {
		registerFragmentPortalOwners(portal, nestedOwners ?? firstOwner, anchor);
	}
}

/**
 * Mount-or-update a portal's content into `target` (a foreign element), tracked by
 * a `PortalSlot`. Shared by `portal()` (the compiler fast path for
 * `<el>{createPortal(...)}</el>`) and `childSlot` (the VALUE path — a
 * `createPortal(...)` returned from a component, sitting in a ternary, a fragment
 * root, a render function, etc.). `host` is the logical parent used for event
 * bubbling out of the portal.
 */
export function renderPortalState(
	prev: PortalSlot | null,
	parentBlock: Block,
	target: Element | DocumentFragment,
	rawBody: ComponentBody | unknown,
	rawProps: any,
	host: Node,
	env?: any[],
	key: string | null = null,
	adoptOwner?: Scope | ChildSlot,
	adoptKey?: number,
): PortalSlot {
	const hydration = hydrating ? CURSOR : null;
	if (hydration !== null) {
		return hydration.suspend(() =>
			renderPortalState(
				prev,
				parentBlock,
				target,
				rawBody,
				rawProps,
				host,
				env,
				key,
				adoptOwner,
				adoptKey,
			),
		);
	}
	let body: ComponentBody;
	let props: any;
	let childType: unknown;
	if (typeof rawBody === 'function') {
		body = rawBody as ComponentBody;
		props = rawProps;
		// Children from another template lay their slots out in another way, so they
		// start afresh. Other functions keep the slots of the one they replace.
		childType = (rawBody as any)[CHILDREN_BODY] ?? null;
	} else {
		// An unkeyed component element renders as the portal Block itself. A keyed
		// one takes the generic path below, whose childSlot remounts it when its key
		// changes, exactly as for a keyed host element.
		// Each field read of a scoped JSX value resolves its record again.
		const type =
			rawBody != null && (rawBody as any).$$kind === ELEMENT_TAG
				? (rawBody as any).type
				: undefined;
		if (typeof type === 'function' && (rawBody as any).key === null) {
			body = type as ComponentBody;
			props = (rawBody as any).props;
		} else {
			// Host element / array / primitive / keyed or non-function component element →
			// render via childSlot inside the portal Block (genericPortalBody has stable
			// identity, so the portal reconciles its content across re-renders rather than
			// rebuilding).
			body = genericPortalBody as unknown as ComponentBody;
			props = rawBody;
		}
		childType = body;
	}
	return renderPortalStateImpl(
		prev,
		parentBlock,
		target,
		body,
		props,
		childType,
		rawBody,
		host,
		env,
		key,
		renderReturnedValue,
		adoptOwner,
		adoptKey,
	);
}

function renderVoidPortalState(
	prev: PortalSlot | null,
	parentBlock: Block,
	target: Element | DocumentFragment,
	rawBody: ComponentBody | unknown,
	rawProps: any,
	host: Node,
	env?: any[],
	key: string | null = null,
	adoptOwner?: Scope | ChildSlot,
	adoptKey?: number,
): PortalSlot {
	return renderPortalStateImpl(
		prev,
		parentBlock,
		target,
		rawBody as ComponentBody,
		rawProps,
		null,
		rawBody,
		host,
		env,
		key,
		null,
		adoptOwner,
		adoptKey,
	);
}

function renderPortalStateCore(
	prev: PortalSlot | null,
	parentBlock: Block,
	target: Element | DocumentFragment,
	body: ComponentBody,
	props: any,
	childType: unknown,
	rawBody: ComponentBody | unknown,
	host: Node,
	env: any[] | undefined,
	key: string | null,
	outputHandler: OutputHandler | null,
	adoptOwner?: Scope | ChildSlot,
	adoptKey?: number,
): PortalSlot {
	const hydration = hydrating ? CURSOR : null;
	if (hydration !== null) {
		return hydration.suspend(() =>
			renderPortalStateCore(
				prev,
				parentBlock,
				target,
				body,
				props,
				childType,
				rawBody,
				host,
				env,
				key,
				outputHandler,
				adoptOwner,
				adoptKey,
			),
		);
	}
	let state = prev;
	if (
		state === null ||
		state.target !== target ||
		state.key !== key ||
		state.childType !== childType
	) {
		// First mount, changed key, a different child element type, or the portal
		// moved to a different target → (re)build.
		if (state !== null) teardownPortalState(state);
		const start = document.createComment('portal');
		const end = document.createComment('/portal');
		// Mark the range so the raw de-opt reconciler treats it as FOREIGN content:
		// a portal may target an octane-managed element, and its nodes must survive
		// the target owner's re-renders (React parity — portals coexist with the
		// container's own children). See reconcileDeoptChildren.
		(start as any).$$portalEnd = end;
		// Hooks in the portal body can run before its direct children receive the
		// ordinary $$portalParent stamp below.
		(start as any).$$portalParent = host;
		// A root render builds the portal off-document; its commit appends it.
		const transaction = ROOT_RENDER_TRANSACTION;
		const into =
			transaction !== null && !transaction.aborted && !ROOT_RENDER_ROLLBACK
				? queueFrontier(parentBlock, target, null, true)
				: target;
		into.appendChild(start);
		into.appendChild(end);
		// The portal owns its start/end markers (default exclusiveMarkers=false), so
		// unmountBlock removes them WITH the content — toggling a portal on/off never
		// leaves orphan `<!--portal-->` comments in a persistent target (e.g.
		// document.body across menu open/close cycles).
		const block = createBlock(
			'portal',
			parentBlock,
			into,
			start,
			end,
			body,
			props,
			env,
			outputHandler,
		);
		if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__) {
			__profileTrackComponent(block, profilePortalComponent(rawBody, body));
		}
		state = {
			__kind: 'portalSlotSlot',
			block,
			target,
			key,
			childType,
			host,
			start,
			end,
			registered: false,
		};
		if (host.nodeType === 11) noteFrontierMember(host, state);
		activityPortalCreated?.(block);
		installPortalEvents();
		if (into !== target) {
			// Its target starts delegating with the commit that inserts it.
			transaction!.ops.push(registerPortalTarget, state);
		} else {
			registerPortalTarget(state);
			if (ROOT_RENDER_TRANSACTION !== null) {
				const created = state;
				journalUndo(() => releasePortalTarget(created));
			}
		}
		if (adoptOwner !== undefined) adoptPortalState(adoptOwner, adoptKey, prev, state);
		try {
			renderBlock(block);
		} catch (error) {
			// Only the first mount: an update that suspends leaves a placed portal where it is.
			state.unplaced = true;
			throw error;
		}
	} else {
		if (state.host !== host) {
			journalRootProperty(state, 'host', state.host);
			journalRootProperty(state.start!, '$$portalParent', (state.start as any).$$portalParent);
			(state.start as any).$$portalParent = host;
		}
		state.host = host;
		const block = state.block!;
		// `memo(Component)` as the portal's child: a re-created element with equal
		// props skips the body, as componentSlot and childSlot honor React.memo.
		if (!(MEMO_BAIL && block.body === body && MEMO_BAIL(block, body, props))) {
			if (block.body !== body) journalRootProperty(block, 'body', block.body);
			if (block.props !== props) journalRootProperty(block, 'props', block.props);
			if (block.extra !== env) journalRootProperty(block, 'extra', block.extra);
			block.body = body;
			block.props = props;
			block.extra = env;
			if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__) {
				__profileTrackComponent(block, profilePortalComponent(rawBody, body));
			}
			renderBlock(block);
			// After the render, so one that suspends again leaves the portal unplaced.
			if (state.unplaced === true) atCommit(movePortalToEnd, state);
		}
	}
	// Stamp `$$portalParent` on every direct child the portal placed between its
	// start/end markers. The dispatcher reads this when bubbling up: on reaching a
	// stamped node it jumps to the logical parent's DOM context instead of
	// continuing into the portal target's natural ancestors — mirroring React's
	// per-fiber portal walk so a click inside a modal bubbles up the logical tree.
	let n: ChildNode | null = getNextSibling(state.start!);
	if (state.interleavedFragment === undefined) {
		while (n !== null && n !== state.end) {
			(n as any).$$portalParent = host;
			(n as any).$$portalContainer = target;
			n = getNextSibling(n);
		}
	} else {
		while (n !== null && n !== state.end) {
			const foreignEnd = (n as any).$$portalEnd as Node | undefined;
			if (foreignEnd !== undefined) {
				n = nodeAfterPortalRange(n, foreignEnd) as ChildNode | null;
				continue;
			}
			(n as any).$$portalParent = host;
			(n as any).$$portalContainer = target;
			n = getNextSibling(n);
		}
	}
	return state;
}

const renderPortalStateImpl: typeof renderPortalStateCore =
	/* @__PURE__ */ focusEntry(renderPortalStateCore);

// Tear a portal down: fire its body's cleanups, remove its DOM (incl. the owned
// markers) from the target, and release the target's delegated listeners. Idempotent
// — safe to call twice (childSlot teardown + a later scope-unmount sweep).
function teardownRegisteredPortalState(state: PortalSlot): void {
	// A suspended first mount can already own a committed range. A discarded
	// render must leave both that range and its portal slot intact.
	if (state.block !== null && state.target !== null && defersRootUnmount(state.block)) {
		queueRootDeletion(state, state.start, state.end);
		return;
	}
	if (state.block) {
		// Its DOM lies outside every enclosing deletion's range: retire it here. A
		// portal compiled into a template routes its events through a host element
		// inside its owner, which the enclosing deletion has already retired.
		retireHostRange(state.start, state.end);
		unmountBlock(state.block, true);
		state.block = null;
	}
	releasePortalTarget(state);
}

/**
 * Give back this portal's share of its target's event delegation. The share is
 * a refcount, so it is released once: a root render that rolls back reaches a
 * portal it created through the portal's creation undo and again through its
 * owner's teardown. A released portal no longer owns a target.
 */
function releaseRegisteredPortalTarget(state: PortalSlot): void {
	if (state.target) {
		if (state.registered) {
			unregisterPortalEventRange(state.target, state);
			unregisterDelegationTarget(state.target);
		}
		state.target = null;
	}
}

function genericPortalBody(value: any, scope: Block): void {
	childSlot(scope, 0, scope.parentNode, value, scope.endMarker);
}

/**
 * `createPortal(children, target, keyOrProps?)`. A string/number third argument
 * is a reconciliation key. An object remains Octane's optional props for a
 * function portal body. The
 * compiler recognises `{createPortal(...)}` at JSX child position and lowers it to a
 * direct `portal(...)` runtime call — no descriptor allocation on the hot path. This
 * function exists so non-JSX call sites (storing in a variable, passing through props,
 * etc.) still produce something the runtime can dispatch on.
 */

function portalKey(value: unknown): string | null {
	return typeof value === 'string' || typeof value === 'number' ? String(value) : null;
}
export interface PortalDescriptor {
	$$kind: typeof PORTAL_TAG;
	key: string | null;
	// The RAW renderable handed to createPortal — a ComponentBody, an ElementDescriptor,
	// or any other renderable (host/array/text). normalizePortalBody resolves it to a
	// ComponentBody + props when the portal Block renders.
	body: ComponentBody | ElementDescriptor | unknown;
	target: Element | DocumentFragment;
	props: any;
}
/* @__NO_SIDE_EFFECTS__ */
export function createPortal(
	body: ComponentBody | ElementDescriptor | unknown,
	target: Element | DocumentFragment | 'body',
	props: any = undefined,
): PortalDescriptor {
	if (target === 'body') target = document.body;
	PORTAL_CHILD = renderPortalChild;
	if (!KEYED_LISTS_USED) installKeyedReconciler();
	const key = portalKey(props);
	return { $$kind: PORTAL_TAG, body, target, key, props: key === null ? props : undefined };
}
