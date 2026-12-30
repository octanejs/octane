import { Activity, Suspense, use, useLayoutEffect } from 'octane';

interface Props {
	read: () => string | Promise<string>;
	before?: Promise<void>;
	after?: Promise<void>;
	commit?: (value: string) => void;
}

// Run read() on every retry, outside the compiler's expression memoization.
function useValue(read: Props['read']) {
	const result = read();
	return typeof result === 'string' ? result : use(result);
}

export function Value({ read, before, after, commit }: Props) @{
	if (before) use(before);
	const value = useValue(read);
	if (after) use(after);
	useLayoutEffect(() => commit?.(value), [value]);
	<span>{value as string}</span>
}

export function Boundary({
	read,
	commit,
	pair,
	boundary,
}: Props & { pair?: boolean; boundary: 'Activity' | 'Suspense' }) @{
	<>
		@if (pair) {
			<Value read={read} />
		}
		@if (boundary === 'Activity') {
			<Activity mode="visible">
				<Value read={read} commit={commit} />
			</Activity>
		} @else {
			<Suspense fallback={<i>Loading</i>}>
				<Value read={read} commit={commit} />
			</Suspense>
		}
	</>
}
