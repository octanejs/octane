'use strong';

import { useReducedMotion } from 'octane/dom';
import { useReducedMotion as useMantineMotion } from '@octanejs/mantine-hooks';

// Keep Mantine's updates from masking a missed notification in the Octane reader.
function MantineMotion() {
	return String(useMantineMotion());
}

export function ReducedMotion() @{
	const reduced = useReducedMotion();
	<output>
		{`${reduced}:`}
		<MantineMotion />
	</output>
}
