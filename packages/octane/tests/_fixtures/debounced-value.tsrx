'use strong';

import { Activity, Suspense, use, useDebouncedValue } from 'octane';

type Props = {
	query: string;
	delay?: number;
	skip?: boolean;
	pending?: Promise<void>;
};

export function Search({ query, delay = 100, skip, pending }: Props) @{
	const result = skip ? 'off' : useDebouncedValue(query, delay);
	if (pending) use(pending);
	<output>{result}</output>
}

export function Panel(props: Props & { mode: 'hidden' | 'visible' }) @{
	<Activity mode={props.mode}>
		<Suspense fallback={<p>pending</p>}>
			<Search {...props} />
		</Suspense>
	</Activity>
}
