// octane-no-slot
// A custom-hook module that Octane does not compile, like a plain `.ts` outside
// the app root whose package.json does not declare `octane`. Its base hooks
// carry no slots, so each takes the custom hook's call site as its slot.
import { useRef, useState, useSyncExternalStore } from 'octane';

export function useUnslottedCounter(start: number) {
	const [n, setN] = useState(start);
	return { n, inc: () => setN(n + 1) };
}

export function useUnslottedLabelledCounter(start: number, label: string) {
	const [n, setN] = useState(start);
	const initialLabel = useRef(label);
	return { text: initialLabel.current + ':' + n, inc: () => setN(n + 1) };
}

export interface CounterStore {
	get(): number;
	subscribe(listener: () => void): () => void;
	inc(): void;
}

export function createCounterStore(): CounterStore {
	let n = 0;
	const listeners = new Set<() => void>();
	return {
		get: () => n,
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		inc() {
			n++;
			for (const listener of listeners) listener();
		},
	};
}

// The shape of a zustand-style selector hook: a ref beside one subscription.
export function useUnslottedStoreLabel(store: CounterStore, label: string): string {
	const initialLabel = useRef(label);
	return initialLabel.current + ':' + useSyncExternalStore(store.subscribe, store.get);
}

export function useUnslottedStorePair(a: CounterStore, b: CounterStore): string {
	return useSyncExternalStore(a.subscribe, a.get) + '/' + useSyncExternalStore(b.subscribe, b.get);
}
