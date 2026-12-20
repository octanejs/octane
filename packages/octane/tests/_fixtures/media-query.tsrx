'use strong';

import { useInitialValue } from 'octane';
import { useMediaQuery } from 'octane/dom';

export function Query({ query }: { query: string | null }) @{
	const matches = useMediaQuery(query);
	const initial = useInitialValue(matches);
	<button data-initial={String(initial)}>{String(matches)}</button>
}
