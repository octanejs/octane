import { ViewTransition, useLayoutEffect, useState } from 'octane';
import type { WritableSignal } from 'octane/signals';
import { useSignal$ } from 'octane/signals/client';

function Reader(props: { expose$: (value$: WritableSignal<number>) => void; events: string[] }) @{
	const value$ = useSignal$(0);
	props.expose$(value$);
	props.events.push('render:' + value$.get());
	useLayoutEffect(
		() => () => {
			props.events.push('unmount');
		},
		[],
	);
	<i>{String(value$.get()) as string}</i>
}

function Publisher(props: { publish: (on: boolean) => void }) @{
	useLayoutEffect(() => {
		props.publish(true);
		return () => props.publish(false);
	}, []);
	<p>{'page'}</p>
}

/** The page publishes the reader into a slot outside its boundary; leaving the page unpublishes it. */
export function PublishedReaderApp(props: {
	page: boolean;
	expose$: (value$: WritableSignal<number>) => void;
	events: string[];
}) @{
	const [published, setPublished] = useState(false);
	<>
		<ViewTransition>
			<div>
				@if (props.page) {
					<Publisher publish={setPublished} />
				}
			</div>
		</ViewTransition>
		@if (published) {
			<Reader expose$={props.expose$} events={props.events} />
		}
	</>
}
