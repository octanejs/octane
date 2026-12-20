'use strong';

import { useClientSize } from 'octane/dom';

export function ClientArea({
	padding,
	disabled,
	replace,
}: {
	padding?: number;
	disabled?: boolean;
	replace?: boolean;
}) @{
	const [ref, size] = useClientSize();
	<section>
		@if (replace) {
			<article ref={ref} />
		} @else {
			<div ref={disabled ? null : ref} style={{ padding: `${padding ?? 0}px` }} />
		}
		<output>{size ? `${size.width}:${size.height}` : 'unknown'}</output>
	</section>
}
