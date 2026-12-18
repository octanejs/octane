import { use, useLayoutEffect, useState } from 'octane';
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
