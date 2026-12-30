'use strong';

import { useInitialValue } from 'octane';
import { useReducedMotion } from 'octane/dom';

export function Motion() @{
	const reduced = useReducedMotion();
	const initial = useInitialValue(reduced);
	<output data-initial={String(initial)}>{String(reduced)}</output>
}
