'use strong';

import { useWindowScroll } from '@octanejs/mantine-hooks';
import { useWindowScrolledPast } from 'octane/dom';

function Position() {
	const [{ y }] = useWindowScroll();
	return String(y);
}

export function ScrollHeader() @{
	const border = useWindowScrolledPast(0);
	const action = useWindowScrolledPast(300);
	<output>
		{`${border}:${action}:`}
		<Position />
	</output>
}
