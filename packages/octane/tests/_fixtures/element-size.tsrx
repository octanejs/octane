'use strong';

import { Activity, Suspense, use, useState } from 'octane';
import { useElementSize } from 'octane/dom';

type Props = {
	box: 'border-box' | 'content-box';
	replace?: boolean;
	pending?: Promise<void>;
};

export function Measured({ box, replace, pending }: Props) @{
	const [ref, size] = useElementSize(box);
	const [saved, save] = useState<ResizeObserverSize | null>(null);
	if (pending) use(pending);
	<section>
		@if (replace) {
			<article ref={ref} />
		} @else {
			<div ref={ref} />
		}
		<output>{size ? `${size.inlineSize}:${size.blockSize}` : 'unknown'}</output>
		<button onClick={() => save(size)}>{saved && saved === size ? 'saved' : 'save'}</button>
	</section>
}

export function Panel({ hidden, ...props }: Props & { hidden?: boolean }) @{
	<Activity mode={hidden ? 'hidden' : 'visible'}>
		<Suspense fallback={<p>pending</p>}>
			<Measured {...props} />
		</Suspense>
	</Activity>
}
