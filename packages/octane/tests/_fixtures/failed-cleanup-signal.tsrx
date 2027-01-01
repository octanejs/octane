import { use, useEffectEvent, useLayoutEffect, useState } from 'octane';
import { createScope } from 'octane/signals';

export interface SignalCommitProps {
	api: { set: (count: number) => void; seen: () => number };
	onRef: (entry: string) => void;
	/** What the @catch waits for. */
	details: Promise<string>;
}

const scope = createScope({ scopeKey: 'failed-cleanup-with-signal' });
const label$ = scope.signal$('label', 'label');

function KeyedPart(props: Pick<SignalCommitProps, 'onRef'> & { count: number }) @{
	<i
		ref={(element: HTMLElement | null) => {
			props.onRef((element === null ? '-' : '+') + props.count);
		}}
	>
		part
	</i>
}

function EventPart(props: Pick<SignalCommitProps, 'api'> & { count: number }) @{
	const seen = useEffectEvent(() => props.count);
	useLayoutEffect(() => {
		props.api.seen = () => seen();
	}, []);
	<i>event</i>
}

function FailingPart() @{
	useLayoutEffect(
		() => () => {
			throw new Error('cleanup-boom');
		},
		[],
	);
	<b>content</b>
}

function Details(props: Pick<SignalCommitProps, 'details'>) @{
	<b>{use(props.details)}</b>
}

/** A page that reads a signal, and replaces a part whose cleanup fails. */
export function SignalCommitHost(props: SignalCommitProps) @{
	const [count, setCount] = useState(0);
	props.api.set = setCount;
	<main>
		<em>{label$.get()}</em>
		<KeyedPart key={count} {count} onRef={props.onRef} />
		<EventPart {count} api={props.api} />
		@try {
			<div>
				@if (count === 0) {
					<FailingPart />
				} @else {
					<b>removed</b>
				}
			</div>
		} @catch (error) {
			<Details details={props.details} />
		}
	</main>
}
