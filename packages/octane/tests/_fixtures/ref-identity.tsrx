import { Activity, useLayoutEffect, useState } from 'octane';

// The ref expression is `props.pick`, so a parent re-render with a different
// `pick` swaps the callback ref's identity (or sets it to null). React 19: the
// prior ref is detached (cleanup-return, or called with null) before the new
// one attaches.
export function IdentityRef(props) @{
	<div id="host" ref={props.pick}>
		{'x'}
	</div>
}

export function ActivityIdentityRef(props) @{
	<Activity mode={props.mode}>
		<IdentityRef pick={props.pick} />
	</Activity>
}

export function MeasuredButton({ sink }: { sink: { watch: (node: Element | null) => void } }) {
	const [count, setCount] = useState(0);
	return (
		<button onClick={() => setCount(count + 1)} ref={(node) => sink.watch(node)}>
			{count as number}
		</button>
	);
}

export function RefWrites({
	sink,
	report,
}: {
	sink: { count: number };
	report: (node: Element | null) => void;
}) @{
	let current: Element | null = null;
	useLayoutEffect(() => report(current), null);
	<button
		ref={(node) => {
			current = node;
		}}
	>
		<span
			ref={(node) => {
				if (node) sink.count++;
			}}
		/>
	</button>
}
