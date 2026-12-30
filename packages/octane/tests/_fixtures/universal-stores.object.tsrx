import { createContext, memo, use, useLayoutEffect, useState } from 'octane';
import { createStore, type Store } from 'octane/signals/client';

export { createStore };

export function ObjectReader({ store }: { store: Store<number> | null }) @{
	<label title={store ? String(use(store)) : 'Nothing'} />
}

export type MessageProps = {
	store: Store<Promise<string>> | null;
	gate?: Promise<string>;
	onRead?: () => void;
};

export function Message({ store, gate, onRead }: MessageProps) @{
	onRead?.();
	const value = store ? use(use(store)) : gate ? use(gate) : 'Nothing';
	<label title={value as string} />
}

export function Inbox(props: MessageProps) @{
	@try {
		<Message {...props} />
	} @pending {
		<label title="Loading" />
	}
}

export function Mailbox({
	store,
	register,
}: {
	store: Store<Promise<string>>;
	register: (set: (label: Promise<string>) => void) => void;
}) @{
	const [label, setLabel] = useState<Promise<string> | null>(null);
	useLayoutEffect(() => register(setLabel), []);
	<>
		<label title={label ? use(label) : 'Before'} />
		<Inbox store={store} />
	</>
}

function Content({ ready, gate }: { ready: Store<boolean>; gate: Promise<string> }) @{
	if (!use(ready)) use(gate);
	<label title="Ready" />
}

export function Nested({ ready, gate }: { ready: Store<boolean>; gate: Promise<string> }) @{
	@try {
		@try {
			<Content ready={ready} gate={gate} />
		} @pending {
			<Message store={null} gate={gate} />
		}
	} @pending {
		<label title="Outer" />
	}
}

type PairProps = { setup: Store<number>; content: Store<number>; tick?: number };

function Pair({ setup, content }: PairProps) @{
	const first = use(setup);
	<>
		<label title={`setup ${first}`} />
		@if (first > 0) {
			const second = use(content);
			<label title={`content ${second}`} />
		}
	</>
}

const MemoPair = memo(Pair);
const KeptPair = memo(Pair, () => true);
const Tick = createContext(0);

/** Every new tick renders this again and keeps the memoized pair. */
export function KeepsPair({
	kept,
	setup,
	content,
	other,
	register,
}: {
	kept: 'equal props' | 'compare' | 'provider';
	setup: Store<number>;
	content: Store<number>;
	other: Store<number>;
	register: (set: (tick: number) => void) => void;
}) @{
	const [tick, setTick] = useState(0);
	useLayoutEffect(() => register(setTick), []);
	<>
		<label title={`tick ${tick} ${use(other)}`} />
		@if (kept === 'provider') {
			<Tick value={tick}>
				<MemoPair setup={setup} content={content} />
			</Tick>
		} @else if (kept === 'compare') {
			<KeptPair setup={setup} content={content} tick={tick} />
		} @else {
			<MemoPair setup={setup} content={content} />
		}
	</>
}

const KeptReader = memo(ObjectReader);

/** A memoized reader beside a message that can wait. */
export function KeptInbox({ count, ...message }: MessageProps & { count: Store<number> }) @{
	@try {
		<>
			<KeptReader store={count} />
			<Message {...message} />
		</>
	} @pending {
		<label title="Loading" />
	}
}
