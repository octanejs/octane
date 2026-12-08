'use strong';

import { useLinkedState, useState } from 'octane';

type ThreadLoad = { environment: string; thread: string; loading: boolean; error?: string };

export function ThreadStatus(load: ThreadLoad) @{
	const [error] = useLinkedState<ThreadLoad, string | undefined>(load, (next, previous) =>
		next.loading &&
		previous?.source.environment === next.environment &&
		previous.source.thread === next.thread
			? previous.value
			: next.error,
	);
	<output>{error ?? (load.loading ? 'Loading' : 'Ready')}</output>
}

type Group = { comments: string[]; resolved: boolean };
type Row = Group & { anchor: string };

function CommentGroup({ comments }: Group) @{
	const [open, setOpen] = useState(false);
	<article>
		<button aria-expanded={open} onClick={() => setOpen(!open)}>
			Comments
		</button>
		@if (open) {
			<p>{comments.join(', ')}</p>
		}
	</article>
}

export function Activity({ groups }: { groups: Group[] }) @{
	const [rows] = useLinkedState<Group[], Row[]>(groups, (next, previous) =>
		next.map((group) => ({
			...group,
			anchor:
				previous?.value.find((row) => group.comments.includes(row.anchor))?.anchor ??
				group.comments[0],
		})),
	);
	<section>
		@for (const row of rows; key row.anchor + ':' + row.resolved) {
			<CommentGroup {...row} />
		}
	</section>
}
