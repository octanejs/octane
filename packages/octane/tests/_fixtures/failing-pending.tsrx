import { use, useEffect, useLayoutEffect, useState } from 'octane';

export type Place = 'render' | 'ref' | 'layout effect' | 'effect' | 'own update' | 'outer update';

export interface PageProps {
	/** Where the `@pending` fails. */
	place: Place;
	/** Whether another `@try` with a `@catch` stands around it. */
	nested: boolean;
	set: {
		request: (request: Promise<string>) => void;
		/** Let an update of the `@pending` fail. */
		fail: () => void;
	};
}

function Content({ set }: PageProps) @{
	const [request, setRequest] = useState<Promise<string> | null>(null);
	set.request = setRequest;
	<p>{(request === null ? 'content' : use(request)) as string}</p>
}

function Loading({ place, set, outdated }: PageProps & { outdated: boolean }) @{
	const [failed, setFailed] = useState(false);
	const fail = (now: Place) => {
		if (place === now) throw new Error('loading failed');
	};
	if (place === 'own update') set.fail = () => setFailed(true);
	if (failed) fail('own update');
	if (outdated) fail('outer update');
	fail('render');
	useLayoutEffect(() => fail('layout effect'), []);
	useEffect(() => fail('effect'), []);
	<p ref={(node: Element | null) => node && fail('ref')}>loading</p>
}

function Boundary(props: PageProps) @{
	const [outdated, setOutdated] = useState(false);
	if (props.place === 'outer update') props.set.fail = () => setOutdated(true);
	<section>
		@try {
			<Content {...props} />
		} @pending {
			<Loading {...props} {outdated} />
		} @catch (error, reset) {
			<button onClick={reset}>{(error as Error).message as string}</button>
		}
	</section>
}

export function Page(props: PageProps) @{
	<>
		<input />
		@if (props.nested) {
			@try {
				<Boundary {...props} />
			} @catch (error) {
				<p>{('outer: ' + (error as Error).message) as string}</p>
			}
		} @else {
			<Boundary {...props} />
		}
	</>
}
