/**
 * Histories carry a key and an index in each entry's state: the key names the
 * entry for scroll restoration and snapshots, and the index lets a cancelled
 * back/forward navigation be undone.
 */
export interface HistoryEntry {
	/** `pathname + search + hash`. */
	readonly href: string;
	readonly key: string;
	readonly index: number;
	readonly state: unknown;
}

export interface RouterHistory {
	current(): HistoryEntry;
	push(href: string, state?: unknown): HistoryEntry;
	replace(href: string, state?: unknown): HistoryEntry;
	/** Moves `delta` entries; its listener is told as for any back/forward navigation. */
	go(delta: number): void;
	/** Calls `listener` on back/forward navigation. Returns the unsubscribe. */
	listen(listener: () => void): () => void;
	/** Asks the user before the document unloads while `blocked` returns true. */
	blockUnload?(blocked: () => boolean): () => void;
}

interface StoredState {
	readonly __octane: { readonly key: string; readonly index: number };
	readonly state: unknown;
}

let keySeed = 0;
const nextKey = () => (++keySeed).toString(36) + Math.random().toString(36).slice(2, 8);

function read(raw: unknown, fallbackIndex: number): { key: string; index: number; state: unknown } {
	const s = raw as StoredState | null;
	if (s && typeof s === 'object' && s.__octane)
		return { key: s.__octane.key, index: s.__octane.index, state: s.state };
	return { key: 'default', index: fallbackIndex, state: raw ?? undefined };
}

export function createBrowserHistory(): RouterHistory {
	const href = () => window.location.pathname + window.location.search + window.location.hash;
	const loaded = read(window.history.state, 0);
	let index = loaded.index;
	const write = (method: 'pushState' | 'replaceState', to: string | undefined, state: unknown) => {
		const next = method === 'pushState' ? index + 1 : index;
		const key = nextKey();
		const stored: StoredState = { __octane: { key, index: next }, state };
		// The browser can refuse a write by throwing, which leaves its entries as they were.
		window.history[method](stored, '', to);
		index = next;
		return { href: href(), key, index, state };
	};
	// No router wrote the entry the page loaded on, so `read` gives it the
	// 'default' key. Stamp it, so a back navigation to it reads its own index
	// rather than the current one and can be undone when cancelled. It passes
	// no URL: a path starting with `//` would name another origin and throw.
	if (loaded.key === 'default') write('replaceState', undefined, loaded.state);
	return {
		current() {
			const s = read(window.history.state, index);
			return { href: href(), key: s.key, index: s.index, state: s.state };
		},
		push: (to, state) => write('pushState', to, state),
		replace: (to, state) => write('replaceState', to, state),
		go: (delta) => window.history.go(delta),
		listen(listener) {
			const onPop = () => {
				index = read(window.history.state, index).index;
				listener();
			};
			window.addEventListener('popstate', onPop);
			return () => window.removeEventListener('popstate', onPop);
		},
		blockUnload(blocked) {
			const onBeforeUnload = (event: BeforeUnloadEvent) => {
				if (!blocked()) return;
				event.preventDefault();
				event.returnValue = '';
			};
			window.addEventListener('beforeunload', onBeforeUnload);
			return () => window.removeEventListener('beforeunload', onBeforeUnload);
		},
	};
}

/** An in-memory history, for tests, servers and non-browser hosts. */
export function createMemoryHistory(initial = '/'): RouterHistory & {
	back(): void;
	forward(): void;
	readonly entries: readonly string[];
} {
	const stack: HistoryEntry[] = [{ href: initial, key: 'default', index: 0, state: undefined }];
	const entries: string[] = [initial];
	let index = 0;
	const listeners = new Set<() => void>();
	const go = (delta: number) => {
		const next = Math.min(Math.max(index + delta, 0), stack.length - 1);
		if (next === index) return;
		index = next;
		for (const listener of listeners) listener();
	};
	return {
		entries,
		current: () => stack[index],
		push(href, state) {
			index++;
			const entry = { href, key: nextKey(), index, state };
			stack.splice(index, stack.length, entry);
			entries.splice(index, entries.length, href);
			return entry;
		},
		replace(href, state) {
			const entry = { href, key: nextKey(), index, state };
			stack[index] = entry;
			entries[index] = href;
			return entry;
		},
		go,
		back: () => go(-1),
		forward: () => go(1),
		listen(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}
