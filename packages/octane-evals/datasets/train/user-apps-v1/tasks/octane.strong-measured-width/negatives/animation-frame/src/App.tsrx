'use strong';
// Workaround: defer the update to an animation frame. The frame callback runs
// before the next paint, so Strong treats an update in it as effect setup and
// rejects it. useLayoutSnapshot measures before paint without a second state
// value or an extra frame.
import { useLayoutEffect, useRef, useState } from 'octane';

export function App({ text }: { text: string }) @{
	const label = useRef<HTMLSpanElement | null>(null);
	const [width, setWidth] = useState(0);

	useLayoutEffect(() => {
		// Measure in the next frame, once the browser has laid out this text.
		const frame = requestAnimationFrame(() => {
			if (label.current?.textContent === text) setWidth(label.current.offsetWidth);
		});
		return () => cancelAnimationFrame(frame);
	});

	<figure>
		<span ref={label}>{text as string}</span>
		<figcaption>{`${width}px wide` as string}</figcaption>
	</figure>
}
