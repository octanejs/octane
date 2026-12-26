'use strong';

import { useMediaQuery } from 'octane/dom';
import { useMediaQuery as useMantineQuery } from '@octanejs/mantine-hooks';

function MantineMatch({ query }: { query: string }) {
	return String(useMantineQuery(query));
}

export function MediaMatch({ query = '(min-width: 800px)' }: { query?: string }) @{
	const matches = useMediaQuery(query);
	<output>
		{`${matches}:`}
		<MantineMatch query={query} />
	</output>
}
