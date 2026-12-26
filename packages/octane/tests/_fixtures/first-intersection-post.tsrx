'use strong';

import { useInitialValue } from 'octane';
import {
	useFirstIntersectionPost,
	useIntersectionPostScope,
	type IntersectionPostScope,
} from 'octane/dom';

export function Sample(props: {
	path?: string;
	ratio?: number;
	scope?: IntersectionPostScope;
	item?: string;
	body?: string;
	pair?: boolean;
	retain?: boolean;
}) @{
	const scope = useIntersectionPostScope(props.path ?? '/output', props.ratio ?? 0.5);
	const ref = useFirstIntersectionPost(
		props.scope ?? scope,
		props.item ?? 'first',
		props.body ?? 'text',
	);
	const initial = useInitialValue(ref);
	<section>
		<article ref={ref} />
		<aside ref={props.retain ? initial : props.pair ? ref : null} />
	</section>
}

export function Button({ onClick: _$withSlot, body }: { onClick: () => void; body: string }) @{
	const scope = useIntersectionPostScope('/output', 0.5);
	const ref = useFirstIntersectionPost(scope, 'first', body);
	<button ref={ref} onClick={_$withSlot}>
		Open
	</button>
}
