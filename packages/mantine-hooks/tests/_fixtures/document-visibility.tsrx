'use strong';

import { useDocumentVisibility } from 'octane/dom';
import { useDocumentVisibility as useMantineVisibility } from '@octanejs/mantine-hooks';

// Keep Mantine's updates from re-rendering Octane's reader if its subscription breaks.
function MantineVisibility() {
	return useMantineVisibility();
}

export function DocumentVisibility() @{
	const visibility = useDocumentVisibility();
	<output>
		{`${visibility}:`}
		<MantineVisibility />
	</output>
}
