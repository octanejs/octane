'use strong';

import { useInitialValue } from 'octane';
import { useWindowScrolledPast } from 'octane/dom';

export function Past({ threshold }: { threshold: number | null }) @{
	const past = useWindowScrolledPast(threshold);
	const initial = useInitialValue(past);
	<output data-initial={String(initial)}>{String(past)}</output>
}
