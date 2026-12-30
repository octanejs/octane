// Development diagnostics and profiling
//
// The profiling counters this runtime declares, component source locations, and
// HTML nesting validation. The profiling probes themselves live in
// profile-probes.ts.

// Evaluates after the module it names; runtime.ts explains the chain.
export {} from './elements.js';
import { __profileCounters, __profileHookSource, __profileTiming } from '../profiling.js';
import {
	invalidHtmlNestingWithParent,
	invalidHtmlNestingWithAncestor,
	invalidHtmlTextNesting,
} from '../html-tree-validation.js';
import type { ComponentBody, Scope, Block, RootContainer, HookSlot } from './types.js';
import { CURRENT_SCOPE, CURRENT_BLOCK } from './render.js';
import { sourceComponents } from './engine.js';

// The consumer's bundler substitutes the whole Node environment expression below,
// so the source guard must stay written out literally. Declared module-locally — never
// `declare global`, which would ship in the tarball — so this file type-checks in
// a browser app that has no `@types/node`.
declare const process: { env: { NODE_ENV?: string } };

declare const __OCTANE_PROFILE_ENABLED__: boolean;

// Every counter below has a profile-guarded probe in this module. A counter a
// renderer does not declare reads as absent rather than zero.
if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
	__profileCounters('dom', [
		'component.render',
		'component.renderSuspended',
		'component.renderErrored',
		'component.bailout',
		'block.create',
		'block.unmount',
		'arm.keep',
		'arm.swap',
		'boundary.fallback',
		'boundary.catch',
		'scheduler.drain',
		'commit.root',
		'rollback.root',
		'rollback.journalEntries',
		'rollback.capture',
		'component.renderPhaseReplay',
		'block.lite.mount',
		'block.lite.fallback',
		'block.deopt',
		'block.cacheHit',
		'arm.swapOffscreen',
		'for.skip',
		'for.empty.mount',
		'for.empty.unmount',
		'list.reconcile',
		'list.insert',
		'list.remove',
		'list.update',
		'list.move',
		'list.lis',
		'boundary.suspend',
		'boundary.hold',
		'boundary.reveal',
		'boundary.retry',
		'boundary.reset',
		'activity.hide',
		'activity.show',
		'viewTransition.flush',
		'rollback.journal',
		'rollback.transitionDiscarded',
		'rollback.renderInvalidated',
		'rollback.hydration',
		'row.park',
		'flush.sync',
		'flush.transition',
		'flush.deferred',
		'commit.effects',
		'task.post',
		'suspend.throw',
		'use.stratum',
		'cascade.layout',
		'cascade.layoutDepth',
		'effect.run.insertion',
		'effect.run.layout',
		'effect.run.passive',
		'effect.cleanup.insertion',
		'effect.cleanup.layout',
		'effect.cleanup.passive',
		'ref.attach',
		'ref.detach',
	]);

// DEV: main-thread timing (#3479). Development and profile builds time each
// delegated event handler, effect body and cleanup, and component render. Times
// are self times: a call's own time, less the timed calls nested in it, so a
// render that flushSync runs inside a handler, or a child component's render,
// counts once, against itself. In development, a call over the Long Tasks API
// threshold warns once per call site; profile builds also hand every time to
// `profiler.timings()`. Each call site sits behind the development or profile
// guard, so production keeps none of it.

/** Timed call kinds, in the profiler's `ProfileTiming['kind']` order. */
const TIMED_HANDLER = 0;
export const TIMED_EFFECT = 1;
export const TIMED_CLEANUP = 2;
const TIMED_RENDER = 3;

// A task over 50 ms delays input: the Long Tasks API threshold.
const LONG_TASK_MS = 50;
const EFFECT_HOOK_NAMES = ['useInsertionEffect', 'useLayoutEffect', 'useEffect'];

// Self time of the finished timed calls inside the open one. Each open call
// keeps its caller's sum and its own start on the stack, so a call site holds
// no local that a production bundler might keep.
let timedNested = 0;
const timedCallers: number[] = [];
let longTaskSites: Set<string> | null = null;
// A Strong module's movability notes, by component declaration site: for each
// handler, effect and render region a `module worker` export could run, its
// timed call kind, the line of its element or call, and the advice.
let workerNotes: Map<string, ReadonlyArray<readonly [number, number, string]>> | null = null;

/** DEV: record a Strong component's movability notes for the long-task warning. */
export function registerWorkerNotes(
	component: string,
	notes: ReadonlyArray<readonly [number, number, string]>,
): void {
	(workerNotes ??= new Map()).set(component, notes);
}

/** DEV: start timing a call. Its end function must run in a `finally`. */
export function beginTiming(): void {
	timedCallers.push(timedNested, clock());
	timedNested = 0;
}

// Plain development only compares against 50 ms, so it reads the cheaper
// millisecond clock; profile builds keep the precise one their rows report.
function clock(): number {
	return typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__
		? performance.now()
		: Date.now();
}

// The call's self time, or -1 when it is short and no profiler records it.
function endTiming(): number {
	const total = clock() - timedCallers.pop()!;
	const time = total - timedNested;
	timedNested = timedCallers.pop()! + total;
	return time > LONG_TASK_MS ||
		(typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
		? time
		: -1;
}

/** DEV: end a delegated handler's timing. Its element is still `event.currentTarget`. */
export function endHandlerTiming(event: Event): void {
	const time = endTiming();
	if (time < 0) return;
	const el = event.currentTarget as
		(Element & { __oct_src?: unknown; __oct_scope?: Scope | null }) | null;
	reportTiming(TIMED_HANDLER, time, event.type, el?.__oct_scope, el?.__oct_src, el?.localName);
}

/** DEV: end an effect body's or cleanup's timing; a profile build locates `slot`. */
export function endEffectTiming(
	kind: number,
	phase: number,
	scope: Scope | null,
	slot?: HookSlot,
): void {
	const time = endTiming();
	if (time < 0) return;
	const site =
		typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__
			? __profileHookSource(slot)
			: undefined;
	reportTiming(kind, time, EFFECT_HOOK_NAMES[phase] ?? 'effect', scope, site);
}

/** DEV: end a component render's timing. */
export function endRenderTiming(scope: Scope): void {
	const time = endTiming();
	if (time >= 0) reportTiming(TIMED_RENDER, time, '', scope, undefined);
}

// `site` is the call's own `file:line:col`. Without one, its component's
// declaration locates it, or for element children, the element that passes
// them. A render's site is that location.
function reportTiming(
	kind: number,
	time: number,
	name: string,
	scope: Scope | null | undefined,
	site: unknown,
	tag?: string,
): void {
	// The innermost body, then the component that renders it: element children
	// compile to a body that renders inside the component receiving them.
	const chain = sourceComponents(scope, 1);
	const first = chain[0];
	const children = first?.children === true;
	const last = chain[chain.length - 1];
	const owner = last?.children ? undefined : last;
	const component = children ? `children of ${owner?.name ?? 'Unknown'}` : (owner?.name ?? null);
	const render = kind === TIMED_RENDER;
	if (render) site = first?.loc;
	const exact = typeof site === 'string';
	const source = exact ? (site as string) : typeof first?.loc === 'string' ? first.loc : '';
	if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
		__profileTiming(kind, render ? (component ?? 'Unknown') : name, component, source, time);
	// A test environment's timings say nothing about a page's, and a production
	// profile build only records them.
	if (
		time <= LONG_TASK_MS ||
		process.env.NODE_ENV === 'test' ||
		process.env.NODE_ENV === 'production'
	)
		return;
	const label = children
		? `the children of <${owner?.name ?? 'Unknown'}>`
		: `<${component ?? 'Unknown'}>`;
	const what = render
		? `render of ${label}`
		: kind === TIMED_HANDLER
			? `\`${name}\` handler${tag ? ` on <${tag}>` : ''}`
			: `\`${name}\`${kind === TIMED_CLEANUP ? ' cleanup' : ''}`;
	const inComponent = component === null || render ? '' : ` in ${label}`;
	const subject = exact
		? `The ${what} at ${source}${inComponent}`
		: `A ${what}${inComponent}${source ? ` (${source})` : ''}`;
	const sites = (longTaskSites ??= new Set());
	if (sites.has(subject)) return;
	sites.add(subject);
	// A note replaces the generic advice when it is the only one of the call's
	// kind at the call's line, or in its component when the line is unknown.
	// Children take none: the notes found would be for the component they
	// render in, not the one that wrote them.
	const parts = source.split(':');
	const line = exact && !render ? Number(parts[parts.length - 2]) : 0;
	const notes = children
		? undefined
		: workerNotes
				?.get(owner?.loc as string)
				?.filter((note) => note[0] === kind && (line === 0 || note[1] === line));
	const message =
		`Octane: ${subject} took ${Math.round(time)} ms. The page cannot respond to input ` +
		`during a task over ${LONG_TASK_MS} ms. ${
			notes?.length === 1
				? notes[0][2]
				: 'Make the work cheaper, split it up, or move it into a `module worker` block.'
		} This warns once per call site.`;
	// This runs in the timed call's `finally`, before the runtime restores its
	// render and effect state, so a console that throws must not escape here.
	// Rethrow it later, as an uncaught error; console.error may throw as well.
	try {
		console.warn(message);
	} catch (error) {
		queueMicrotask(() => {
			throw error;
		});
	}
}

/**
 * DEV ONLY: format the source location of a slot (`childSlot`/`componentSlot`/control-flow/
 * text-hole, keyed by its slot index) as `App.tsrx:42:5`, for hydration-mismatch warnings.
 * Returns `''` when no dev LOC table is present (prod, or a slot without a recorded
 * position) so callers degrade gracefully. The structured table (`scope.locs`) stays
 * available for a future DevTools element→source layer. Used by the P2/P3 mismatch paths.
 */
export function siteLoc(scope: Scope, slotKey: number): string {
	const locs = scope.locs;
	if (locs === undefined) return '';
	const lc = locs[slotKey];
	if (lc === undefined) return '';
	return `${scope.locFile ?? '<unknown>'}:${lc[0]}:${lc[1]}`;
}

// Function source is immutable, so one scan per function is enough. Misses are
// cached too: dev-runtime ancestor walks repeat this for every mounted host.
const COMPONENT_SOURCE_LOCS: WeakMap<Function, string | undefined> | null =
	process.env.NODE_ENV === 'production' ? null : new WeakMap();

/** DEV root-location fallback for anonymous ESM default functions. */
export function componentSourceLoc(body: unknown): string | undefined {
	if (typeof body !== 'function') return undefined;
	try {
		const stamped = (body as any).__oct_loc;
		if (typeof stamped === 'string') return stamped;
	} catch {
		// A user proxy/getter must not turn a diagnostic fallback into a render error.
	}
	const cache = COMPONENT_SOURCE_LOCS;
	if (cache !== null && cache.has(body)) return cache.get(body);
	let loc: string | undefined;
	try {
		const source = Function.prototype.toString.call(body);
		const match = /["']__octane_loc:([^"'\\\s]+)["']/.exec(source);
		if (match !== null) loc = decodeURIComponent(match[1]);
	} catch {
		// Native/proxied functions may not expose useful source; omit the location.
	}
	cache?.set(body, loc);
	return loc;
}

export function warnRootUnmountArgument(): void {
	if (process.env.NODE_ENV !== 'production') {
		console.error(
			'does not support a callback argument. To execute a side effect after rendering, ' +
				'declare it in a component body with useEffect().',
		);
	}
}

export function warnRootLifecycleUnmount(): void {
	if (process.env.NODE_ENV !== 'production') {
		console.error(
			'Attempted to synchronously unmount a root while Octane was already rendering. ' +
				'Octane cannot finish unmounting the root until the current render has completed, ' +
				'which may lead to a race condition.',
		);
	}
}

let HTML_NESTING_WARNINGS: WeakMap<Block, Set<string>> | null = null;

/** Compiler ABI: validate an authored candidate and publish only from a DEV render. */
export function devHtmlNesting(
	childTag: string,
	ancestors: string[],
	childLocation?: string,
	ancestorLocation?: string,
): void {
	if (process.env.NODE_ENV !== 'production') {
		const activeBlock = CURRENT_SCOPE?.block ?? CURRENT_BLOCK;
		let message: string | null = null;
		if (ancestors.length === 0) {
			let parent = activeBlock?.parentNode ?? null;
			// Dependency-only keyed survivors intentionally skip renderBlock, so
			// CURRENT_SCOPE still belongs to their parent component. Recover the
			// actual list parent from the already-mounted row's authored location;
			// otherwise an intervening <ul> disappears from parser-scope checks.
			const ownedSlots = CURRENT_SCOPE?._slots;
			if (childLocation !== undefined && ownedSlots !== null && ownedSlots !== undefined) {
				for (const slot of ownedSlots) {
					if (
						slot?.__kind === 'forBlockSlot' &&
						(slot.head?.startMarker as Element & { __oct_loc?: string })?.__oct_loc ===
							childLocation
					) {
						parent = slot.start.parentNode;
						break;
					}
				}
			}
			const actualAncestors: string[] = [];
			while (parent !== null && parent.nodeType === 1) {
				const element = parent as Element;
				if (element.namespaceURI !== 'http://www.w3.org/1999/xhtml') break;
				actualAncestors.push(element.localName);
				const location = (element as Element & { __oct_loc?: string }).__oct_loc;
				message =
					actualAncestors.length === 1
						? invalidHtmlNestingWithParent(childTag, element.localName, childLocation, location)
						: invalidHtmlNestingWithAncestor(childTag, actualAncestors, childLocation, location);
				if (message !== null) break;
				parent = element.parentNode;
			}
		} else {
			message =
				childTag === '#text'
					? invalidHtmlTextNesting(childLocation ?? '', ancestors[0], ancestorLocation)
					: ancestors.length === 1
						? invalidHtmlNestingWithParent(childTag, ancestors[0], childLocation, ancestorLocation)
						: invalidHtmlNestingWithAncestor(childTag, ancestors, childLocation, ancestorLocation);
		}
		if (message === null) return;
		if (activeBlock !== null) {
			const warningSets = (HTML_NESTING_WARNINGS ??= new WeakMap());
			let warnings = warningSets.get(activeBlock);
			if (warnings === undefined) {
				warnings = new Set();
				warningSets.set(activeBlock, warnings);
			} else if (warnings.has(message)) {
				return;
			}
			warnings.add(message);
		}
		console.error(
			'Octane invalid HTML nesting: ' +
				message +
				'\n\nThe browser will repair this HTML before hydration. This can cause a hydration mismatch.',
		);
	}
}

/** Validate the supported Element root as the authored tree's outer HTML ancestor. */
export function validateRootHtmlNesting(
	container: RootContainer,
	body: ComponentBody,
	content: Node,
): void {
	if (process.env.NODE_ENV !== 'production') {
		if (container.nodeType !== 1) return;
		const element = container as Element;
		if (
			componentSourceLoc(body) === undefined ||
			element.namespaceURI !== 'http://www.w3.org/1999/xhtml' ||
			element.localName === 'div' ||
			element.localName === 'body' ||
			element.localName === 'html' ||
			element.localName.includes('-')
		) {
			return;
		}
		const root = (content as Element).firstElementChild;
		if (root === null) return;
		if (invalidHtmlNestingWithParent(root.localName, element.localName) !== null) {
			devHtmlNesting(root.localName, [element.localName]);
			return;
		}
		let child = root.firstElementChild;
		const ancestors = [root.localName, element.localName];
		while (child !== null && child.namespaceURI === 'http://www.w3.org/1999/xhtml') {
			if (invalidHtmlNestingWithAncestor(child.localName, ancestors) !== null) {
				devHtmlNesting(child.localName, ancestors);
				return;
			}
			ancestors.splice(ancestors.length - 1, 0, child.localName);
			child = child.firstElementChild;
		}
	}
}
