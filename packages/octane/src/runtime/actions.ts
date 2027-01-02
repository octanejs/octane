// Form actions
//
// React 19 actions: form action submission, useActionState, useFormStatus,
// useOptimistic and form resets.

// Evaluates after the module it names; runtime.ts explains the chain.
export {} from './templates.js';
import { hydrating } from '../hydration-flag.js';
import { EVENT_DISCRETE } from '../event-names.js';
import { __profileSchedule } from '../profiling.js';
import { formatClientError } from '../error-codes.client.generated.js';
import type { QueuedCell, HookSlot, Block, Scope, TransitionActionBatch } from './types.js';
import {
	resolveSlot,
	noop,
	TRANSITION_ROOT_DRIVER,
	TRANSITION_HOOK_DRIVER,
	installTransitionHookDriver,
	installSubmitDispatchDriver,
	installFormResetDriver,
} from './drivers.js';
import {
	VIEW_TRANSITION_DRIVER,
	TRANSITION_DEPTH,
	ASYNC_TRANSITION_COUNT,
	isTransitionUpdateContext,
	scheduleRender,
	scheduleHookPublication,
	journalRootProperty,
	createTransitionHook,
	readTransitionError,
	throwTransitionError,
} from './engine.js';
import {
	deferHiddenRevealAction,
	foldHookQueue,
	queueHookUpdate,
	ensureHooks,
	registerHookCleanup,
	missingSlot,
} from './hooks.js';
import {
	transitionActionBatchForUpdate,
	onTransitionBatchFinished,
	reportTransitionError,
	rootTransitionBatch,
	startTransition,
	type TransitionHookSlot,
} from './transitions.js';
import { CURSOR } from './hydration.js';
import { reassertControlledIn } from './portals.js';
import { findSuspenseHiddenTry, findTryHandler } from './suspense.js';
import { CURRENT_SCOPE, CURRENT_BLOCK, ROOT_RENDER_TRANSACTION } from './render.js';
import { atCommit } from './commit.js';
import { blockRare } from './block.js';
import { DEOPT_DESC } from './deopt.js';
import { setAttribute } from './host-props.js';
import { __delegateEvents, ACTIVE_SUBMIT_DISPATCH } from './events.js';
import { queueFormActionAuthoringDiagnostic, atCommitIf } from './forms.js';

// The consumer's bundler substitutes the whole Node environment expression below,
// so the source guard must stay written out literally. Declared module-locally — never
// `declare global`, which would ship in the tarball — so this file type-checks in
// a browser app that has no `@types/node`.
declare const process: { env: { NODE_ENV?: string } };

declare const __OCTANE_PROFILE_ENABLED__: boolean;
declare const __OCTANE_FUNCTION_FORM_ACTIONS__: boolean;

// Function form actions are the only submits the runtime intercepts, and
// setFormAction is the only writer of `$$formAction`. Installing the handler
// from there keeps the Action/transition graph out of every bundle that only
// delegates events; the dispatch loop still records the submit for manual
// useFormStatus activation.
export let FORM_SUBMIT_DRIVER: typeof handleFormSubmit | null = null;
export function clearCurrentTarget(event: Event): void {
	// Deleting the own property re-exposes Event.prototype's native getter.
	delete (event as any).currentTarget;
}

// ---------------------------------------------------------------------------
// React 19 Actions — <form action={fn}>, useActionState, useFormStatus,
// useOptimistic. A function passed to a form/button action intercepts native
// submit, builds FormData, and runs the action inside a transition. Submission
// status is published per-form so a descendant useFormStatus() can read it.
// ---------------------------------------------------------------------------

export interface FormStatus {
	pending: boolean;
	data: FormData | null;
	method: string | null;
	action: ((formData: FormData) => unknown) | string | null;
}
const IDLE_FORM_STATUS: FormStatus = { pending: false, data: null, method: null, action: null };

// Per-form current submission status + the descendant useFormStatus subscribers.
const FORM_STATUS = new WeakMap<HTMLFormElement, FormStatus>();
const FORM_STATUS_LISTENERS = new WeakMap<HTMLFormElement, Set<() => void>>();

function setFormStatus(form: HTMLFormElement, status: FormStatus): void {
	FORM_STATUS.set(form, status);
	const ls = FORM_STATUS_LISTENERS.get(form);
	if (ls) for (const l of ls) l();
}

// ---------------------------------------------------------------------------
// Manual-action useFormStatus activation (React parity — FormActionEventPlugin):
// besides the intercepted `<form action={fn}>` path, React publishes pending
// status when startTransition is called synchronously during a form's submit
// dispatch whose default was prevented (the `onSubmit={e => { e.preventDefault();
// startTransition(async () => …) }}` idiom). React entangles the pending state
// with the transitions the event scheduled (currentEventTransitionLane);
// octane's equivalent is a per-dispatch record: dispatchDelegated opens it for
// a submit event targeting a form, startTransition registers on it, and when
// the walk ends with the default prevented (and the intercepted path didn't
// claim the submit) pending status is published until every registered
// transition settles. Shares handleFormSubmit's `$$pendingSubmits` counter so
// overlapping manual and intercepted submissions coalesce to one idle flip.
// ---------------------------------------------------------------------------

export interface SubmitDispatchRec {
	form: HTMLFormElement;
	event: SubmitEvent;
	/** Effective default action and submitter captured before user callbacks. */
	action: unknown;
	submitter: HTMLElement | null;
	/** Transitions started synchronously during this dispatch, not yet settled. */
	transitions: number;
	/** A write counts even when it joins a block already queued by another transition. */
	updates: number;
	/** Pending status was published for this dispatch (manual-action path). */
	published: boolean;
	/** handleFormSubmit ran for this dispatch — status is its responsibility. */
	intercepted: boolean;
}

export function snapshotSubmitDispatch(
	form: HTMLFormElement,
	event: SubmitEvent,
): SubmitDispatchRec {
	let submitter = event.submitter;
	let action: unknown = (form as any).$$formAction;
	if (submitter !== null && submitter !== undefined) {
		const override = (submitter as any).$$formAction ?? submitter.getAttribute('formaction');
		if (override != null) {
			action = override;
			// An explicit formAction owns the action input; its submit button is
			// not a named field in that action's FormData (React 19 semantics).
			submitter = null;
		}
	}
	return {
		form,
		event,
		action,
		submitter: submitter ?? null,
		transitions: 0,
		updates: 0,
		published: false,
		intercepted: false,
	};
}

// Runs when the submit dispatch's handler walk finishes (dispatchDelegated).
export function publishRegisteredManualFormPending(rec: SubmitDispatchRec): void {
	if (rec.intercepted || rec.transitions === 0 || !rec.event.defaultPrevented) return;
	const form = rec.form;
	let data: FormData | null = null;
	try {
		data = new FormData(form, rec.event.submitter);
	} catch {
		/* jsdom quirks — status still activates with data: null */
	}
	const fa = form as any;
	fa.$$pendingSubmits = (fa.$$pendingSubmits || 0) + 1;
	rec.published = true;
	setFormStatus(form, {
		pending: true,
		data,
		method: form.method || 'get',
		// React reports the form's action PROP here; octane's equivalents are the
		// intercept function ($$formAction) or the plain attribute.
		action: (fa.$$formAction as FormStatus['action']) ?? form.getAttribute('action'),
	});
}

// Runs once per registered transition, on settle (fulfil, reject, or sync throw).
export function settleSubmitTransition(rec: SubmitDispatchRec): void {
	rec.transitions--;
	if (rec.transitions !== 0 || !rec.published) return;
	const fa = rec.form as any;
	fa.$$pendingSubmits = Math.max(0, (fa.$$pendingSubmits || 1) - 1);
	if (fa.$$pendingSubmits === 0) setFormStatus(rec.form, IDLE_FORM_STATUS);
}

// Forms whose reset was requested during a transition/action window, applied
// when the window closes (see flushFormResets / startTransition).
let PENDING_FORM_RESETS: Set<HTMLFormElement> | null = null;

function resetFormNow(form: HTMLFormElement): void {
	try {
		form.reset();
		// The native reset restored DEFAULTS; controlled fields snap back to
		// their rendered values (React applies queued resets the same way).
		reassertControlledIn(form);
	} catch {
		/* jsdom/detached form */
	}
}

/**
 * React DOM's `requestFormReset(form)` — schedule a reset of the form's
 * uncontrolled fields, tied to the enclosing transition/action: the reset is
 * deferred until the action window closes (every in-flight async transition has
 * settled), matching React's "reset when the action's transition commits". This
 * is the manual companion to the automatic reset a plain `<form action={fn}>`
 * gets on success — use it from `onSubmit` + `startTransition` flows or
 * `useActionState` forms that DO want a reset.
 *
 * Called outside any transition or action, React logs an error; octane does the
 * same and applies the reset immediately (the least surprising fallback).
 */
export function requestFormReset(form: HTMLFormElement): void {
	if (isTransitionUpdateContext()) {
		installFormResetDriver();
		(PENDING_FORM_RESETS ??= new Set()).add(form);
		return;
	}
	if (process.env.NODE_ENV !== 'production')
		console.error(
			'requestFormReset was called outside a transition or action. To fix, move to ' +
				'an action, or wrap with startTransition.',
		);
	resetFormNow(form);
}

// Apply the queued form resets once NO transition/action window remains open.
// Called from every startTransition settle path; the guard makes overlapping
// async actions coalesce — resets fire when the LAST one settles (success or
// failure: React applies queued resets when the transition commits, and an
// action whose error routes to a boundary still commits).
export function flushFormResets(): void {
	if (PENDING_FORM_RESETS === null) return;
	if (TRANSITION_DEPTH > 0 || ASYNC_TRANSITION_COUNT > 0) return;
	const forms = PENDING_FORM_RESETS;
	PENDING_FORM_RESETS = null;
	for (const f of forms) resetFormNow(f);
}

/**
 * Compiler-emitted binding for `<form action={fn}>` / `<button formAction={fn}>`.
 * A FUNCTION value wires submit interception (stored on the element as
 * `$$formAction`, with submit delegation installed once);
 * a string/null value falls back to the native attribute so ordinary form posts
 * still work. The previous-value argument remains part of the compiler ABI.
 */
export function setFormAction(
	el: HTMLFormElement | HTMLButtonElement | HTMLInputElement,
	name: string,
	value: unknown,
	_prev: unknown,
): void {
	// Its first value comes from the render. A later one can come from the commit.
	(el as any).$$formOwner ??= CURRENT_SCOPE;
	if (typeof value !== 'function') {
		setFormActionAttribute(el, name, value);
	} else if (
		typeof __OCTANE_FUNCTION_FORM_ACTIONS__ !== 'undefined' &&
		__OCTANE_FUNCTION_FORM_ACTIONS__ === false
	) {
		throw new Error(formatClientError(376));
	} else {
		(el as any).$$formAction = value;
		if (process.env.NODE_ENV !== 'production') queueFormActionAuthoringDiagnostic(el);
		if (!(el as any).$$formSubmitWired) {
			(el as any).$$formSubmitWired = true;
			FORM_SUBMIT_DRIVER = handleFormSubmit;
			installSubmitDispatchDriver();
			__delegateEvents(['submit'], [EVENT_DISCRETE]);
		}
		// A function action implies a non-native submit; drop any stale attribute,
		// an adopted server element's at commit.
		if (el.hasAttribute(name)) atCommitIf(hydrating && CURSOR !== null, dropAttribute, [el, name]);
	}
}

function dropAttribute([el, name]: [Element, string]): void {
	el.removeAttribute(name);
}

// A string or nullish action is the native attribute. Clearing the action must
// preserve the independently authored onSubmit.
export function setFormActionAttribute(
	el: Element,
	name: string,
	value: unknown,
	_prev?: unknown,
): void {
	// Only a descriptor host without installed form actions passes a function
	// here (DESCRIPTOR_FORM_ACTION): a compiler classification gap.
	if (process.env.NODE_ENV !== 'production' && typeof value === 'function')
		throw new Error(formatClientError(342));
	(el as any).$$formAction = undefined;
	setAttribute(el, name, value);
}

/**
 * A form with an Action acts like a `useTransition` of the component that
 * renders it, so a `@catch` around it shows the Action's error. Without a
 * `@catch`, startTransition reports it and the page stays.
 */
function formTransition(
	form: HTMLFormElement,
	submitter: HTMLElement | null | undefined,
): TransitionHookSlot['start'] | undefined {
	// Without an `action`, the button that has the formAction knows its component.
	const scope: Scope | null = (form as any).$$formOwner ?? (submitter as any)?.$$formOwner;
	if (!scope) return;
	const block = blockOfScope(scope);
	if (findTryHandler(block) === null) return;
	return ((form as any).$$formHook ??= createFormHook(form, scope, block)).start;
}

/** A lite component or branch renders in the Block of its parent. */
const blockOfScope = (scope: Scope): Block =>
	scope.block.block ? scope.block : (scope.block as any).ownerBlock;

function createFormHook(form: HTMLFormElement, scope: Scope, block: Block): TransitionHookSlot {
	const hook = createTransitionHook(scope, block, noop);
	hook.form = form;
	const forms = (blockRare(block).forms ??= new Set());
	forms.add(hook);
	registerHookCleanup(scope, () => {
		forms.delete(hook);
		// An Action that still runs is no longer the newest, so its error goes to the console.
		hook.starts++;
	});
	return hook;
}

/**
 * The Action's own updates can take the form away, and its error then goes to the
 * console. The component throws before they run, so the error waits until they show.
 */
export function holdFormError(
	error: unknown,
	batch: TransitionActionBatch,
	hook: TransitionHookSlot | undefined,
): boolean {
	batch = rootTransitionBatch(batch);
	if (hook?.form === undefined || batch.finished || (!batch.blocks.length && !batch.signals))
		return false;
	const start = hook.starts;
	onTransitionBatchFinished(batch, () =>
		// After the commit that this drain still has to make.
		queueMicrotask(() => {
			if (hook.starts === start) reportTransitionError(error, hook);
			else console.error(error);
		}),
	);
	return true;
}

/**
 * Before a component or a branch renders. Not for its whole Block: the next page may replace the
 * part with the form, and then the error goes to the console once the form has left.
 */
export function throwFormError(scope: Scope): void {
	blockOfScope(scope).rare?.forms?.forEach((hook) => {
		// A returned form has no branch of its own (checkFormError).
		if (
			hook.stays === readTransitionError(hook) ||
			(hook.scope === scope && !(hook.form as any)[DEOPT_DESC])
		)
			throwTransitionError(hook);
	});
}

/**
 * The render that brings a form's error may not throw it: the form was returned, or the compiler
 * skipped its part (compilerMemoRegion). It then goes to the `@catch`, if the form stays.
 */
export function checkFormError(hook: TransitionHookSlot): void {
	const { block, form, error } = hook;
	// After the commit.
	queueMicrotask(() => {
		if (!error || hook.error !== error || block.disposed) return;
		if (form!.getRootNode() !== block.parentNode.getRootNode()) {
			block.rare!.forms!.delete(hook);
			(form as any).$$formHook = undefined;
			hook.starts++;
			hook.error = undefined;
			console.error(error.value);
			return;
		}
		// Content that waits shows first. Its next page may replace the form.
		const waiting = findSuspenseHiddenTry(block);
		if (waiting !== null) deferHiddenRevealAction(waiting, () => checkFormError(hook));
		else {
			hook.stays = error;
			scheduleRender(block);
		}
	});
}

function handleFormSubmit(
	form: HTMLFormElement,
	event: Event,
	action: unknown,
	submitter: HTMLElement | null,
): void {
	if (typeof action !== 'function') return; // native submit / no function action
	event.preventDefault();
	// This submit is the intercepted-action path's responsibility — suppress the
	// manual startTransition activation for the same dispatch (the action's own
	// transition would otherwise double-publish through the record).
	if (ACTIVE_SUBMIT_DISPATCH !== null && ACTIVE_SUBMIT_DISPATCH.form === form)
		ACTIVE_SUBMIT_DISPATCH.intercepted = true;

	// Construct all successful controls in document order before formdata fires.
	const data = new FormData(form, submitter);

	const fn = action as (formData: FormData) => unknown;
	// Track in-flight submissions per form. A useActionState dispatcher returns a
	// promise that resolves when THAT dispatch's action finishes — not when the
	// whole sequential queue drains — so a rapid second submit must NOT flip the
	// form's status to idle while a later queued action is still running. Only
	// clear when the count returns to 0.
	const fa = form as any;
	fa.$$pendingSubmits = (fa.$$pendingSubmits || 0) + 1;
	setFormStatus(form, { pending: true, data, method: 'post', action: fn });

	// useActionState dispatchers self-wrap in a transition AND keep typed-in
	// values (no auto-reset); a raw action function is wrapped here and its form
	// is reset on success.
	const isDispatcher = (fn as any).$$isActionDispatcher === true;

	const settle = (ok: boolean) => {
		fa.$$pendingSubmits = Math.max(0, (fa.$$pendingSubmits || 1) - 1);
		if (fa.$$pendingSubmits === 0) setFormStatus(form, IDLE_FORM_STATUS);
		// React resets a plain <form action={fn}>'s uncontrolled fields on success;
		// useActionState-driven forms keep their values. form.reset() restores
		// uncontrolled inputs to defaultValue; reassertControlledIn then snaps
		// controlled fields back to their rendered values (React parity — the
		// reset must not clobber controlled state).
		if (ok && !isDispatcher) {
			try {
				form.reset();
				reassertControlledIn(form);
			} catch {
				/* jsdom/detached form */
			}
		}
	};

	let result: unknown;
	// startTransition reports a synchronous throw. The form then keeps what was typed.
	let returned = isDispatcher;
	try {
		if (isDispatcher) {
			result = fn(data);
		} else {
			(formTransition(form, (event as SubmitEvent).submitter) ?? startTransition)(() => {
				result = fn(data);
				returned = true;
				return result as void | Promise<unknown>;
			});
		}
	} catch (err) {
		// A SYNCHRONOUS throw from the action (or a startTransition rethrow) would
		// otherwise skip the settle wiring below, leaving the form's status stuck
		// on `pending`. Clear it, then report — an error thrown inside a DOM submit
		// handler has no meaningful propagation target (mirrors the runtime's
		// effect-error handling: recover + console.error).
		settle(false);
		console.error(err);
		return;
	}
	Promise.resolve(result).then(
		() => settle(returned),
		() => settle(false),
	);
}

// ---------------------------------------------------------------------------
// useActionState(action, initialState, permalink?) → [state, formAction, isPending]
//
// `action(previousState, payload)` runs inside a transition. `formAction` is a
// stable dispatcher you wire to `<form action={formAction}>` (payload = FormData)
// or call directly (`formAction(payload)`). Dispatches run SEQUENTIALLY, each
// receiving the previous COMPLETED result as previousState. Each runs the action
// that was current when it was dispatched (React stores it on the queue node),
// so a rerender never retargets an already-queued payload. `isPending` is true
// from dispatch until the queue drains. The action's resolved value becomes the
// new state. An error is published the same way, and the component throws it for
// the nearest @try boundary. Without a boundary, or once the component has gone,
// it goes to console.error.
// `permalink` (server-action progressive enhancement) is accepted for signature
// parity and ignored — octane actions run only on the client (no server-action
// execution); SSR renders the initial state. Form auto-reset is intentionally
// skipped for useActionState forms (typed-in values are kept), matching React.
// ---------------------------------------------------------------------------

interface ActionStateSlot<S> extends QueuedCell {
	/** With an `error`, the component throws it when it renders. */
	value: { result: S; error?: { value: unknown } };
	/** The first error. Null once the component has thrown it. */
	error: { value: unknown } | null | undefined;
	isPending: boolean;
	pendingCount: number;
	chain: Promise<S>;
	action: (prev: S, payload: any) => S | Promise<S>;
	dispatch: ((payload?: any) => Promise<S>) & { $$isActionDispatcher?: true };
}

export function useActionState<S>(
	action: (prevState: S, payload: any) => S | Promise<S>,
	initialState: S,
	permalinkOrSlot?: string | symbol,
	slot?: HookSlot,
): [S, (payload?: any) => void, boolean];
export function useActionState<S>(
	action: (prevState: S, payload: any) => S | Promise<S>,
	initialState: S,
	permalinkOrSlot?: string | symbol,
	slot?: HookSlot,
): [S, (payload?: any) => void, boolean] {
	// `permalink` is optional, the compiler appends the slot last. Disambiguate:
	// a trailing symbol in the 3rd position means no permalink was passed.
	if (typeof permalinkOrSlot === 'symbol') slot = permalinkOrSlot;
	slot = resolveSlot(slot);
	if (slot === undefined) missingSlot('useActionState');
	const scope = CURRENT_SCOPE!;
	const block = CURRENT_BLOCK!;
	let s = scope.hooks?.get(slot) as ActionStateSlot<S> | undefined;
	if (s === undefined) {
		const initial = { result: initialState };
		const slotRef: ActionStateSlot<S> = {
			value: initial,
			base: initial,
			queue: null,
			last: null,
			stamp: 0,
			at: 0,
			isPending: false,
			pendingCount: 0,
			error: undefined,
			chain: Promise.resolve(initialState),
			action,
			dispatch: undefined as any,
		};
		const setPending = (next: boolean): void => {
			if (slotRef.isPending !== next) {
				slotRef.isPending = next;
				if (!block.disposed) {
					if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
						__profileSchedule(block, 'action-state-pending', slot);
					// The rising edge is a pending cue; the falling edge commits with the result.
					if (next) {
						if (VIEW_TRANSITION_DRIVER) VIEW_TRANSITION_DRIVER.markActionCue();
						installTransitionHookDriver();
						TRANSITION_HOOK_DRIVER!.markCue(block);
					}
					scheduleRender(block, false, next);
				}
			}
		};
		const dispatch = ((payload?: any): Promise<S> => {
			// Native form actions dispatch before this hook starts its queued
			// transition. The intercepted submit already supplies action context.
			const outsideTransition =
				process.env.NODE_ENV !== 'production' &&
				transitionActionBatchForUpdate() === null &&
				ACTIVE_SUBMIT_DISPATCH?.intercepted !== true;
			// Pin the dispatch-time action; renders keep replacing slotRef.action.
			const run = slotRef.action;
			slotRef.pendingCount++;
			setPending(true);
			// Sequential queue: each run sees the prior COMPLETED state.
			slotRef.chain = slotRef.chain.then(
				(prevState) =>
					new Promise<S>((resolveResult) => {
						const finish = (): void => {
							slotRef.pendingCount--;
							if (slotRef.pendingCount === 0) setPending(false);
						};
						startTransition(() => {
							const batch = transitionActionBatchForUpdate();
							const fail = (err: unknown): void => {
								if (block.disposed || slotRef.error !== undefined || findTryHandler(block) === null)
									console.error(err);
								else {
									// With the transition's other writes, like a result. They can remove
									// the component, and then nothing throws the error.
									const error = (slotRef.error = { value: err });
									queueHookUpdate(
										slotRef,
										block,
										batch,
										{ result: prevState, error },
										'action-state',
										slot,
									);
									registerHookCleanup(scope, () => {
										if (slotRef.error) console.error(err);
									});
								}
								finish();
								// Keep prior state so the next queued dispatch threads it.
								resolveResult(prevState);
							};
							let p: Promise<S>;
							try {
								const result = run(prevState, payload);
								if (
									process.env.NODE_ENV !== 'production' &&
									outsideTransition &&
									result != null &&
									typeof (result as any).then === 'function'
								) {
									console.error(
										'An async useActionState action was dispatched outside a transition or action. Use an action/formAction prop or wrap the dispatch in startTransition.',
									);
								}
								p = Promise.resolve(result);
							} catch (err) {
								// A SYNCHRONOUS throw from the action would otherwise escape
								// startTransition before `finish` is wired, leaving pendingCount
								// (and isPending) stuck true forever and rejecting the chain so the
								// queue stops threading. Settle it exactly like an async rejection.
								fail(err);
								return;
							}
							p.then((result) => {
								// Thread completed results through the promise chain, but
								// publish them with their writes, even if rendering the
								// result suspends before the first store read.
								if (!block.disposed && slotRef.error === undefined)
									queueHookUpdate(slotRef, block, batch, { result }, 'action-state', slot);
								finish();
								resolveResult(result);
							}, fail);
							return p.then(noop, noop);
						});
					}),
			);
			return slotRef.chain;
		}) as ActionStateSlot<S>['dispatch'];
		dispatch.$$isActionDispatcher = true;
		slotRef.dispatch = dispatch;
		s = slotRef;
		ensureHooks(scope).set(slot, slotRef);
	}
	// Keep the action reference fresh across renders (closures over latest props).
	s.action = action;
	// A cue that skipped the last result still presents the pending state.
	// The envelope distinguishes equal results and keeps functions as values.
	const value = s.queue === null ? s.value : foldHookQueue(s, null);
	if (value.error !== undefined) {
		// A dropped render hasn't shown it.
		journalRootProperty(s, 'error', s.error);
		s.error = null;
		throw value.error.value;
	}
	return [value.result, s.dispatch, s.isPending || (s.last !== null && s.last.action !== value)];
}

// ---------------------------------------------------------------------------
// useFormStatus() → { pending, data, method, action }
//
// Reads the submission status of the nearest ANCESTOR <form> (found by walking
// the DOM up from this component's markers — so a <form> rendered BY this same
// component is correctly ignored, matching React). Subscribes to that form's
// status so a submission re-renders the consumer. Defaults to the idle status
// when there is no ancestor form or no active submission.
// ---------------------------------------------------------------------------

function findPortalAncestor(block: Block | null): Block | null {
	while (block !== null && block.kind !== 'portal') block = block.parentBlock;
	return block;
}

function findAncestorFormInBlocks(block: Block | null): HTMLFormElement | null {
	while (block !== null) {
		// A form can be the root of a block inside the same detached frontier;
		// prefer it before following that frontier's next parent outward.
		const root = block.startMarker;
		if ((root as any)?.nodeName === 'FORM') return root as HTMLFormElement;
		let n: Node | null = block.parentNode;
		let portal = findPortalAncestor(block);
		while (n !== null) {
			// A block inside a portal can have a target form as its DOM parent. Cross
			// that portal before treating any form in the target tree as an ancestor.
			if (portal !== null && n === portal.parentNode) {
				const host = (portal.startMarker as (Node & { $$portalParent?: Node }) | null)
					?.$$portalParent;
				n = host ?? n.parentNode;
				portal = findPortalAncestor(portal.parentBlock);
				continue;
			}
			if ((n as any).nodeName === 'FORM') return n as HTMLFormElement;
			const parent = n.parentNode;
			n =
				parent ??
				(n.nodeType === 11
					? ((n as DocumentFragment & { $$next?: { parent: Node | null } }).$$next?.parent ?? null)
					: null);
		}
		block = block.parentBlock;
	}
	return null;
}

function findAncestorFormInDetachedHost(node: Node, block: Block | null): HTMLFormElement | null {
	let portal = findPortalAncestor(block);
	let n: Node | null = node;
	while (n !== null) {
		if (portal !== null && n === portal.parentNode) {
			const host = (portal.startMarker as (Node & { $$portalParent?: Node }) | null)
				?.$$portalParent;
			n = host ?? n.parentNode;
			portal = findPortalAncestor(portal.parentBlock);
			continue;
		}
		if ((n as any).nodeName === 'FORM') return n as HTMLFormElement;
		n = n.parentNode;
	}
	return null;
}

function findAncestorForm(block: Block, portal: Block | null): HTMLFormElement | null {
	// Start above the range: a single-root Block's start is its own root element,
	// which may be the <form> this component renders.
	const start = block.startMarker;
	let n: Node | null = start ? start.parentNode : (block.parentNode ?? null);
	while (n) {
		// Portal children live in a foreign DOM tree. Stop at its target and resume
		// from the portal's logical host, which is available before the body renders.
		if (portal !== null && n === portal.parentNode) {
			const host = (portal.startMarker as (Node & { $$portalParent?: Node }) | null)
				?.$$portalParent;
			// A host built in a frontier is detached until commit, so walking its
			// DOM parents cannot reach an ancestor form from this first render.
			if (host !== undefined && !host.isConnected) {
				const localForm = findAncestorFormInDetachedHost(host, portal.parentBlock);
				if (localForm !== null) return localForm;
				const form = findAncestorFormInBlocks(portal.parentBlock);
				if (form !== null) return form;
			}
			n = host ?? n.parentNode;
			portal = findPortalAncestor(portal.parentBlock);
			continue;
		}
		if ((n as any).nodeName === 'FORM') return n as HTMLFormElement;
		const parent = n.parentNode;
		// A frontier is detached during render; its slot records the parent it
		// will commit into, which is still part of this component's source tree.
		n =
			parent ??
			(n.nodeType === 11
				? ((n as DocumentFragment & { $$next?: { parent: Node | null } }).$$next?.parent ?? null)
				: null);
	}
	return null;
}

interface FormStatusSlot {
	form: HTMLFormElement | null;
	listener: (() => void) | null;
	// The owning Block tree is stable for this hook scope; cache its portal edge
	// so ordinary form-status renders keep the DOM-only ancestor fast path.
	portal: Block | null;
}

export function useFormStatus(slot?: HookSlot): FormStatus;
export function useFormStatus(slot?: HookSlot): FormStatus {
	slot = resolveSlot(slot);
	if (slot === undefined) missingSlot('useFormStatus');
	const scope = CURRENT_SCOPE!;
	const block = CURRENT_BLOCK!;
	let s = scope.hooks?.get(slot) as FormStatusSlot | undefined;
	if (s === undefined) {
		installSubmitDispatchDriver();
		s = { form: null, listener: null, portal: findPortalAncestor(scope.block) };
		const slotRef = s;
		ensureHooks(scope).set(slot, slotRef);
		registerHookCleanup(scope, () => {
			if (slotRef.form && slotRef.listener)
				FORM_STATUS_LISTENERS.get(slotRef.form)?.delete(slotRef.listener);
		});
	}
	// Re-resolve the nearest ANCESTOR <form> on EVERY render: a conditionally
	// rendered form (or a moved consumer) means the form can appear/change after
	// the first run. Re-subscribe when it changes; caching only the first result
	// would leave the hook stuck reporting idle for a form that showed up later.
	// Start from this component's own range: a lite Scope's stand-in sits at its
	// host node, inside any <form> the owning Block renders around it.
	const form = findAncestorForm(scope.block, s.portal);
	if (form !== s.form) {
		if (s.form && s.listener) FORM_STATUS_LISTENERS.get(s.form)?.delete(s.listener);
		s.form = form;
		if (form) {
			const listener = (): void => {
				if (!block.disposed) {
					if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
						__profileSchedule(block, 'form-status', slot);
					scheduleRender(block);
				}
			};
			s.listener = listener;
			let set = FORM_STATUS_LISTENERS.get(form);
			if (!set) {
				set = new Set();
				FORM_STATUS_LISTENERS.set(form, set);
			}
			set.add(listener);
		} else {
			s.listener = null;
		}
	}
	return s.form ? (FORM_STATUS.get(s.form) ?? IDLE_FORM_STATUS) : IDLE_FORM_STATUS;
}

// ---------------------------------------------------------------------------
// useOptimistic(state, updateFn?) → [optimisticState, addOptimistic]
//
// `optimisticState` equals `state` unless an Action/transition is in flight, in
// which case it is `state` folded through `updateFn(acc, value)` for each queued
// addOptimistic call. Without an updateFn the fold is React's basicStateReducer:
// a function value is an updater called with the pending state, as in useState,
// and any other value replaces it. A transition render that folds the owning
// batch's updates skips that batch's values and drops them at commit, as React
// reverts them in the transition's lane. Urgent renders show them, as React
// renders optimistic values urgently, unless a timeout fallback lets the batch
// commit while its hold stays open: an urgent render folding it then skips them
// too. A batch that finishes without such a render clears its values then, so
// later renders derive from the real state on success or revert to the
// unchanged state on error.
// addOptimistic should be called inside an Action.
// ---------------------------------------------------------------------------

interface OptimisticSlot<V> {
	queue: V[];
	owners: Array<TransitionActionBatch | null> | null;
	batches: Map<TransitionActionBatch, () => void> | null;
	unownedPending: boolean;
	add: (value: V) => void;
	/** Drop `owner`'s values, returning whether any were queued. */
	compact: (owner: TransitionActionBatch | null) => boolean;
}

function basicOptimisticReducer<S>(state: S, value: unknown): S {
	return typeof value === 'function' ? (value as (pending: S) => S)(state) : (value as S);
}

// Authored calls resolve to React's two overloads; the last one also takes the
// hook slot the compiler appends.
export function useOptimistic<S>(
	passthrough: S,
): [S, (action: S | ((pendingState: S) => S)) => void];
export function useOptimistic<S, V = S>(
	passthrough: S,
	updateFn: (state: S, value: V) => S,
): [S, (value: V) => void];
export function useOptimistic<S, V = S>(
	passthrough: S,
	updateFnOrSlot: ((state: S, value: V) => S) | symbol | undefined,
	slot?: HookSlot,
): [S, (value: V) => void];
export function useOptimistic<S, V = S>(
	passthrough: S,
	updateFnOrSlot?: ((state: S, value: V) => S) | symbol,
	slot?: HookSlot,
): [S, (value: V) => void] {
	let updateFn: ((state: S, value: V) => S) | undefined;
	if (typeof updateFnOrSlot === 'symbol') slot = updateFnOrSlot;
	else updateFn = updateFnOrSlot;
	slot = resolveSlot(slot);
	if (slot === undefined) missingSlot('useOptimistic');
	const scope = CURRENT_SCOPE!;
	const block = CURRENT_BLOCK!;
	let s = scope.hooks?.get(slot) as OptimisticSlot<V> | undefined;
	if (s === undefined) {
		const compact = (owner: TransitionActionBatch | null): boolean => {
			const queue = slotRef.queue;
			const owners = slotRef.owners;
			if (owners === null) {
				if (owner !== null || queue.length === 0) return false;
				queue.length = 0;
				return true;
			}
			let write = 0;
			for (let read = 0; read < queue.length; read++) {
				if (owners[read] === owner) continue;
				queue[write] = queue[read];
				owners[write++] = owners[read];
			}
			const removed = write !== queue.length;
			queue.length = write;
			owners.length = write;
			if (slotRef.batches === null || slotRef.batches.size === 0) slotRef.owners = null;
			return removed;
		};
		const revert = (): void => {
			if (block.disposed) return;
			if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
				__profileSchedule(block, 'optimistic-revert', slot);
			scheduleHookPublication(block);
		};
		const slotRef: OptimisticSlot<V> = {
			queue: [],
			owners: null,
			batches: null,
			unownedPending: false,
			compact,
			add: (value: V) => {
				const inAction = isTransitionUpdateContext();
				if (process.env.NODE_ENV !== 'production' && !inAction) {
					console.error(
						'An optimistic update was dispatched outside a transition or action. Wrap it in startTransition or call it from an action.',
					);
				}
				slotRef.queue.push(value);
				const batch = inAction ? transitionActionBatchForUpdate() : null;
				if (batch !== null) {
					const owners =
						slotRef.owners ?? (slotRef.owners = new Array(slotRef.queue.length - 1).fill(null));
					owners.push(batch);
					if (batch.finished) compact(batch);
					else {
						let batches = slotRef.batches;
						if (batches === null) slotRef.batches = batches = new Map();
						if (!batches.has(batch))
							batches.set(
								batch,
								onTransitionBatchFinished(batch, () => {
									batches!.delete(batch);
									if (batches!.size === 0) slotRef.batches = null;
									if (compact(batch)) revert();
								}),
							);
					}
				} else {
					slotRef.owners?.push(null);
					if (!slotRef.unownedPending) {
						slotRef.unownedPending = true;
						queueMicrotask(() => {
							slotRef.unownedPending = false;
							if (compact(null)) revert();
						});
					}
				}
				if (!block.disposed) {
					if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
						__profileSchedule(block, 'optimistic', slot);
					installTransitionHookDriver();
					TRANSITION_HOOK_DRIVER!.markCue(block);
					scheduleRender(block, false, true);
				}
			},
		};
		s = slotRef;
		ensureHooks(scope).set(slot, slotRef);
		registerHookCleanup(scope, () => {
			const batches = slotRef.batches;
			if (batches === null) return;
			for (const unsubscribe of batches.values()) unsubscribe();
			batches.clear();
			slotRef.batches = null;
		});
	}
	let optimistic = passthrough;
	const reduce = updateFn ?? basicOptimisticReducer;
	const queue = s.queue;
	const owners = s.owners;
	const transition = block.currentRenderMode === 'transition';
	let reverted: TransitionActionBatch[] | null = null;
	for (let i = 0; i < queue.length; i++) {
		const owner = owners === null ? null : owners[i];
		// The owner's updates fold here exactly as in foldHookQueue. A ready batch
		// with an open hold has only non-suspending (timeout fallback) holds left.
		if (
			owner !== null &&
			TRANSITION_ROOT_DRIVER &&
			(transition || (rootTransitionBatch(owner).pendingHolds ?? 0) !== 0) &&
			TRANSITION_ROOT_DRIVER.fold(owner, transition, ROOT_RENDER_TRANSACTION)
		) {
			if (reverted === null) reverted = [owner];
			else if (reverted.indexOf(owner) === -1) reverted.push(owner);
		} else optimistic = reduce(optimistic, queue[i]);
	}
	if (reverted !== null) for (const owner of reverted) atCommit(s.compact, owner);
	return [optimistic, s.add];
}
