import { Activity, createContext, use, useLayoutEffect, useState } from 'octane';
import { createUniversalHostBoundary } from '../../src/universal.js';

export const UniversalTheme = createContext('default');
const ObjectBoundary = createUniversalHostBoundary('object');

function ThrowAfterPrepare(props) @{
	if (props.fail) throw new Error('later sibling failed');
	<span class="after">{'after'}</span>
}

export function UniversalBoundaryFixture(props) @{
	useLayoutEffect(() => {
		props.log('dom-layout');
		return () => props.log('dom-cleanup');
	}, [props.log]);
	<>
		<UniversalTheme value={props.theme}>
			@try {
				<>
					<ObjectBoundary root={props.root} component={props.component} props={props.childProps} />
					<ThrowAfterPrepare fail={props.failAfterPrepare} />
				</>
			} @catch (error) {
				<span class="caught">{'caught: ' + error.message}</span>
			}
		</UniversalTheme>
	</>
}

export function UniversalSchedulerBridgeApp(props) @{
	const [version, setVersion] = useState(0);
	useLayoutEffect(() => props.captureUpdate(setVersion), [props.captureUpdate, setVersion]);

	<ObjectBoundary
		root={props.root}
		component={props.component}
		props={{ version, onLayout: props.onUniversalLayout }}
	/>
}

/** With `newProps`, scenes get a new prop whenever the `@try` body renders, as a Canvas does. */
export function UniversalScenesFixture(props: any) @{
	const [page, setPage] = useState({ title: 'old', wait: null });
	useLayoutEffect(() => props.captureUpdate(setPage), [props.captureUpdate, setPage]);
	@try {
		<>
			@for (const root of props.roots; index i; key i) {
				<ObjectBoundary
					root={root}
					component={props.component}
					props={{
						index: i,
						title: page.title,
						onSelect: props.newProps ? () => setPage(page) : null,
					}}
				/>
			}
			<SuspendAfterPrepare wait={page.wait} />
		</>
	} @pending {
		<p class="projected-pending">{'pending'}</p>
	}
}

export function UniversalPendingBoundaryFixture(props) @{
	@try {
		<ObjectBoundary root={props.root} component={props.component} props={props.childProps} />
	} @pending {
		<p class="projected-pending">{'pending'}</p>
	}
}

function SuspendAfterPrepare(props) @{
	if (props.wait !== null) use(props.wait);
	<span class="after">{'after'}</span>
}

export function UniversalSuspendingSiblingFixture(props) @{
	const [suspend, setSuspend] = useState(false);
	useLayoutEffect(() => props.captureUpdate(setSuspend), [props.captureUpdate, setSuspend]);
	@try {
		<>
			<ObjectBoundary
				root={props.root}
				component={props.component}
				props={props.childProps?.(suspend)}
			/>
			<SuspendAfterPrepare wait={suspend ? props.wait : null} />
		</>
	} @pending {
		<p class="projected-pending">{'pending'}</p>
	}
}

export function UniversalActivityBoundaryFixture(props: any) @{
	<Activity mode={props.mode}>
		<ObjectBoundary root={props.root} component={props.component} />
	</Activity>
}

export function UniversalThrowingSiblingFixture(props) @{
	const [fail, setFail] = useState(false);
	useLayoutEffect(() => props.captureUpdate(setFail), [props.captureUpdate, setFail]);
	@try {
		<>
			<ObjectBoundary root={props.root} component={props.component} />
			<ThrowAfterPrepare fail={fail} />
		</>
	} @catch (error) {
		<span class="caught">{'caught: ' + error.message}</span>
	}
}
