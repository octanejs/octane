'use strong';

import { useElementSize as useOctaneSize } from 'octane/dom';
import { useElementSize } from '@octanejs/mantine-hooks';

const border = { box: 'border-box' } as const;

export function ElementSizes() @{
	const [ref, size] = useOctaneSize('border-box');
	const mantine = useElementSize(border);
	<div ref={[ref, mantine.ref]}>
		<output>{size ? `${size.inlineSize}:${size.blockSize}` : 'unknown'}</output>
		<span>{`${mantine.width}:${mantine.height}`}</span>
	</div>
}
