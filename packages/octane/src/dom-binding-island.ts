/**
 * Renderer-free activation for an independent island whose only child is a
 * zero-argument `'use dom bindings'` view. The compiler selects this activator
 * only when the view's own module proves that shape; every other island keeps
 * the renderer activator. Importing this module never loads the renderer.
 */
import { formatClientError } from './error-codes.client.generated.js';
import type { BindingHandle, BindingSource } from './dom-bindings.js';
import {
	BINDING_FIRST_COMMIT,
	type BindingFirstCommit,
	type BindingRange,
	type CompiledBindingProgram,
} from './dom-binding-program.js';
import { parseBindingMarker } from './dom-binding-protocol.js';
import {
	holdHydrationReplays,
	isHydrationSelectionIntentCurrent,
	type HydrationReplayIntent,
} from './hydration/event-capture.js';
import type {
	IndependentHydrateActivationContext,
	IndependentHydrateActivator,
} from './hydration/independent-island.js';
import { cloneHydrationReplayEvent } from './hydration/replay-event.js';
import { HYDRATION_PROTOCOL_VERSION, HYDRATION_START } from './hydration-protocol.js';
import { captureSignalOwner } from './signals/owner-context.js';
import type { SignalRendererOwnerIdentity } from './signals/types.js';
import { rendererRangeClose } from './stream-protocol.js';

// See the matching note in profiling.ts: this file ships in the tarball.
declare const process: { env: { NODE_ENV?: string } };

// A zero-argument view reads module signals; its source snapshot is unused.
const NO_PROPS: BindingSource<undefined> = {
	getSnapshot: () => undefined,
	subscribe: () => () => {},
};

/**
 * The island's output opens with the hydration protocol its server spoke
 * (hydration-protocol.ts); another version's ranges would be misread. The
 * server wraps the view in the island's frame ranges. Only those plain opens
 * and renderer-owned scripts may precede the view's own range.
 */
function islandRoot(
	element: Element,
	program: CompiledBindingProgram<undefined>,
): Element | BindingRange {
	const mark = element.firstChild;
	if (mark?.nodeType !== 8 || (mark as Comment).data !== HYDRATION_PROTOCOL_VERSION)
		throw new Error(formatClientError(286));
	for (let node = mark.nextSibling; node !== null; node = node.nextSibling) {
		if (node.nodeType === 8) {
			const data = (node as Comment).data;
			const marker = parseBindingMarker(data);
			if (marker?.kind === 'root' && marker.id === program.id) {
				const end = rendererRangeClose(node);
				if (end !== null) return { start: node as Comment, end };
				break;
			}
			if (data === HYDRATION_START) continue;
			break;
		}
		if (node.nodeType === 1) {
			const child = node as Element;
			if (child.localName === 'script') continue;
			if (child.getAttribute('data-octane-bindings') === program.id) return child;
			break;
		}
		if (node.nodeType !== 3 || (node as Text).data.trim() !== '') break;
	}
	throw new Error(formatClientError(286));
}

/** @internal Imported only by a compiler-selected island artifact. */
export function __createBindingIslandActivator(
	program: CompiledBindingProgram<undefined>,
): IndependentHydrateActivator {
	return (context: IndependentHydrateActivationContext) => {
		const { element, hydrated, signalOwner } = context;
		// A client mount has no server HTML to adopt. Naming the renderer here, even
		// for a later import, would let a bundler share its code with this entry.
		if (element.firstChild === null) {
			if (process.env.NODE_ENV !== 'production')
				console.error(
					"Octane: an independent <Hydrate> whose only child is a 'use dom bindings' view " +
						'stays empty when it first appears in the browser, because such a view needs ' +
						"the server's HTML. Put an element around the view, or remove `independent`.",
				);
			return;
		}
		const root = islandRoot(element, program);
		// Module signals belong to the document; an island root identity only
		// wraps that owner for renderer-created instance scopes.
		const owner =
			(signalOwner as SignalRendererOwnerIdentity | undefined)?.documentOwner ?? signalOwner;
		const adopt = (): BindingHandle & BindingFirstCommit => program.adopt(root, program, NO_PROPS);
		const handle = owner === undefined ? adopt() : captureSignalOwner(owner)(adopt);
		const replay = (replays: readonly HydrationReplayIntent[]): void => {
			for (const replay of replays) {
				if (replay.earlyBinding || !isHydrationSelectionIntentCurrent(replay)) continue;
				const target = replay.event.target as Node | null;
				if (target === null || target.nodeType !== 1 || !element.contains(target)) continue;
				target.dispatchEvent(cloneHydrationReplayEvent(replay.event, target as Element));
			}
		};
		// Later input for the island joins this queue until the view goes live.
		let intents: HydrationReplayIntent[] | null = null;
		const pending = handle[BINDING_FIRST_COMMIT]?.((activated) => {
			if (!activated) intents = null;
			// Announce and replay after the commit that installed the listeners has
			// finished, unless the island has unmounted since.
			else
				queueMicrotask(() => {
					const replays = intents;
					intents = null;
					if (replays === null) return;
					hydrated();
					replay(replays);
				});
		});
		// A first preparation that suspended keeps the server DOM without
		// listeners. Its captured and live input waits for that commit.
		if (pending) {
			intents = context.intents.slice();
			holdHydrationReplays(element, () => intents);
		} else {
			hydrated();
			replay(context.intents);
		}
		return {
			unmount: () => {
				intents = null;
				handle.dispose();
			},
		};
	};
}
