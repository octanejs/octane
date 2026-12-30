import { cache, cacheSignal, use } from 'octane';

export { cache, cacheSignal };

export type Props = { read: () => string; gate?: Promise<void> | undefined };

// Keep compiler memoization from supplying the retry's result.
function useTitle({ read, gate }: Props) {
	const title = read();
	if (gate) use(gate);
	return title;
}

export function Value(props: Props) @{
	const title = useTitle(props);
	<label title={title} />
}

export function Pair({ read }: Props) @{
	<>
		<Value read={read} />
		<Value read={read} />
	</>
}

export function Boundary({ read, gate }: Props) @{
	@try {
		<Value read={read} gate={gate} />
	} @pending {
		<label title="Loading" />
	}
}
