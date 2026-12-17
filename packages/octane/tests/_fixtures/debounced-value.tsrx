'use strong';

import { Activity, Suspense, memo, use, useDebouncedValue } from 'octane';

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

const MemoSearch = memo(Search);

export function Panel({ mode, ...props }: Props & { mode: 'hidden' | 'visible' }) @{
	<Activity mode={mode}>
		<Suspense fallback={<p>pending</p>}>
			<MemoSearch {...props} />
		</Suspense>
	</Activity>
}

function Results({ pending }: { pending: Promise<void> }) @{
	use(pending);
	<p>ready</p>
}

export function Page({ query, pending }: { query: string; pending: Promise<void> }) @{
	<Suspense fallback={<i>loading</i>}>
		<MemoSearch query={query} />
		<Results pending={pending} />
	</Suspense>
}
