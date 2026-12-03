// Compatibility-mode controls: their effects write layout state, which Strong
// mode rejects.
import { useLayoutEffect, useRef, useState } from 'octane';
import type { MeasurementProps, WidthTarget } from './measurement.tsrx';

// A deliberately delayed publication verifies that the first-frame observer
// detects a stale snapshot instead of merely waiting until a value appears.
export function Deferred(props: MeasurementProps) @{
	const target = useRef<HTMLDivElement | null>(null);
	const [width, setWidth] = useState(0);
	useLayoutEffect(() => {
		const element = target.current;
		const frame = requestAnimationFrame(() =>
			setWidth(element?.getBoundingClientRect().width ?? -props.width),
		);
		return () => cancelAnimationFrame(frame);
	});
	<section>
		<div ref={target} data-width={props.width}></div>
		<output>{String(width)}</output>
	</section>
}

export function EffectResize(props: WidthTarget & { immediate: boolean }) @{
	const [width, setWidth] = useState(140);
	useLayoutEffect(() => {
		if (props.immediate) {
			props.target.current!.style.width = '260px';
		} else {
			setWidth(260);
		}
	}, []);
	<div ref={props.target} data-width={width}></div>
}
