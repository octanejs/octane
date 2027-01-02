import { Activity, use } from 'octane';
import { createScope } from 'octane/signals';

export const scope = createScope({ scopeKey: 'held-back-refs' });
const count$ = scope.signal$('count', 0);

export interface PageProps {
	first: (element: HTMLElement | null) => void;
	second: (element: HTMLElement | null) => void;
	data?: Promise<string> | undefined;
	hidden?: boolean;
}

function Content(props: PageProps) @{
	// With a signal on the page, the refs of a commit that a newer render replaces are held back.
	const count = count$.get();
	<>
		<b ref={props.first}>{count as number}</b>
		<i ref={props.second}>{'second'}</i>
		<p>{(props.data ? use(props.data) : 'text') as string}</p>
	</>
}

export function Waits(props: PageProps) @{
	<main>
		@try {
			<Content {...props} />
		} @pending {
			<p>{'loading'}</p>
		}
	</main>
}

export function Tab(props: PageProps) @{
	<main>
		<Activity mode={props.hidden ? 'hidden' : 'visible'}>
			<Content {...props} />
		</Activity>
	</main>
}
