'use strong';

import { useInitialValue } from 'octane';
import { useDocumentVisibility } from 'octane/dom';

export function Visibility() @{
	const state = useDocumentVisibility();
	const initial = useInitialValue(state);
	<output data-initial={initial ?? 'unknown'}>{state ?? 'unknown'}</output>
}
