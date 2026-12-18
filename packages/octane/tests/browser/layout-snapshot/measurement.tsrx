'use strong';

import { useLayoutSnapshot, useRef } from 'octane';
import { useElementSize } from 'octane/dom';

export function Observed() @{
	const [borderRef, border] = useElementSize('border-box');
	const [contentRef, content] = useElementSize('content-box');
	<section>
		<div ref={[borderRef, contentRef]} />
		<output>
			{border && content
				? `${border.inlineSize}:${border.blockSize} / ${content.inlineSize}:${content.blockSize}`
				: 'unknown'}
		</output>
	</section>
}

export interface MeasurementProps {
	width: number;
}

export function Measured(props: MeasurementProps) @{
	const target = useRef<HTMLDivElement | null>(null);
	const width = useLayoutSnapshot(() => target.current?.getBoundingClientRect().width ?? -1, {
		initial: 0,
	});
	<section>
		<div ref={target} data-width={props.width}></div>
		<output>{String(width)}</output>
	</section>
}

export interface WidthTarget {
	target: { current: HTMLDivElement | null };
}

export function MeasuredSibling(props: WidthTarget) @{
	const width = useLayoutSnapshot(() => props.target.current?.getBoundingClientRect().width ?? -1, {
		initial: 140,
	});
	<output>{String(width)}</output>
}

export function SnapshotResize(props: WidthTarget) @{
	const source = useRef<HTMLDivElement | null>(null);
	const width = useLayoutSnapshot(() => source.current?.getBoundingClientRect().width ?? -1, {
		initial: 140,
	});
	<div>
		<div ref={source} style={{ width: '260px' }} />
		<div ref={props.target} data-width={width}></div>
	</div>
}
