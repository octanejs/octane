import { Hydrate, useLayoutEffect, useRef } from 'octane';
import type { HydrateWhen } from 'octane/hydration';
import type { DerivedSignal, Resource, Scope, WritableSignal } from 'octane/signals';
import 'octane/signals';

export interface NativeHydrationState {
	scope: Scope;
	value$: WritableSignal<string>;
	log?: (value: string) => void;
}

export function StreamedSignalShell(props: { onInput?: (event: Event) => void }) @{
	<>
		<section>
			<p>{'shell'}</p>
			<input defaultValue="server draft" onInput={props.onInput} />
		</section>
		<script
			type="application/json"
			id="authored-data"
			dangerouslySetInnerHTML={{ __html: '{"source":"authored"}' }}
		/>
	</>
}

export function SignalHydration(props: NativeHydrationState) @{
	const value = props.scope.get(props.value$);
	const output = useRef<HTMLOutputElement | null>(null);
	useLayoutEffect(() => {
		props.log?.(value + ':' + output.current?.textContent + ':' + props.scope.get(props.value$));
	}, [value, props.log]);
	<section>
		<output ref={output}>{value}</output>
		<input defaultValue="server draft" />
	</section>
}

export function LatestHydration(props: { resource$: Resource<string>; fallback: string }) @{
	<output>{props.resource$.latest(props.fallback) as string}</output>
}

export function ChannelsHydration(props: NativeHydrationState) @{
	const value = props.scope.get(props.value$);
	const snapshot = props.value$.snapshot();
	const snapshotValue = snapshot.status === 'ready' ? snapshot.value : snapshot.status;
	<output>{value + '/' + snapshotValue}</output>
}

export function DuplicateOwnerHydration(props: {
	first: NativeHydrationState;
	second: NativeHydrationState;
}) @{
	<section>
		<SignalHydration scope={props.first.scope} value$={props.first.value$} />
		<SignalHydration scope={props.second.scope} value$={props.second.value$} />
	</section>
}

export function SnapshotHydration(props: { resource$: Resource<string> }) @{
	<output>{props.resource$.snapshot().status}</output>
}

function NativeResourceHydration(props: {
	resource$: Resource<string>;
	log?: (value: string) => void;
}) @{
	const value = props.resource$.get();
	useLayoutEffect(() => {
		props.log?.('resource:' + value);
	}, [value, props.log]);
	<output class="resource">{value}</output>
}

export function NativeBoundaryHydration(
	props: NativeHydrationState & {
		resource$: Resource<string>;
		resourceLog?: (value: string) => void;
	},
) @{
	<section>
		@try {
			<NativeResourceHydration resource$={props.resource$} log={props.resourceLog} />
		} @pending {
			<i class="pending">{'waiting'}</i>
		} @catch (_error) {
			<i class="caught">{'caught'}</i>
		}
		<SignalHydration scope={props.scope} value$={props.value$} log={props.log} />
	</section>
}

export function DeferredNativeHydration(props: NativeHydrationState & { when: HydrateWhen }) @{
	<section>
		<p class="outside">{'outside'}</p>
		<Hydrate when={props.when} split={false}>
			<SignalHydration scope={props.scope} value$={props.value$} log={props.log} />
		</Hydrate>
	</section>
}

interface DirectControlledHydrationState extends NativeHydrationState {
	length$: DerivedSignal<string>;
}

export function ControlledSignalHydration(props: DirectControlledHydrationState) @{
	<section>
		<input value={props.value$} />
		<output title={props.length$}>Characters: {props.length$}</output>
	</section>
}

export function DeferredControlledSignalHydration(
	props: DirectControlledHydrationState & {
		when: HydrateWhen;
	},
) @{
	<Hydrate when={props.when} split={false}>
		<ControlledSignalHydration scope={props.scope} value$={props.value$} length$={props.length$} />
	</Hydrate>
}

interface AdoptedRenderProps {
	render: (name: string) => void;
}

export function AdoptedLeaf(props: AdoptedRenderProps) @{
	props.render('leaf');
	<i>{'leaf'}</i>
}

// A section-level reader: rendering it again renders its children again too.
export function AdoptedSection(props: NativeHydrationState & AdoptedRenderProps) @{
	const value = props.scope.get(props.value$);
	props.render('section:' + value);
	<section>
		<output>{value}</output>
		<AdoptedLeaf render={props.render} />
	</section>
}

// No boundary sits between the leaf and the root, so a leaf that suspends
// suspends the root, which keeps the server's screen.
export function AdoptedAboveLeaf(
	props: NativeHydrationState & AdoptedRenderProps & { Leaf: typeof AdoptedLeaf },
) @{
	const value = props.scope.get(props.value$);
	props.render('section:' + value);
	<section>
		<output>{value}</output>
		<props.Leaf render={props.render} />
	</section>
}

// Only a targeted binding reads the signal; the component body does not.
export function AdoptedBinding(props: NativeHydrationState & AdoptedRenderProps) @{
	props.render('binding');
	<output>{props.value$}</output>
}

function AdoptedResourceReader(props: { resource$: Resource<string> } & AdoptedRenderProps) @{
	const value = props.resource$.get();
	props.render('resource:' + value);
	<output>{value}</output>
}

export function AdoptedResource(props: { resource$: Resource<string> } & AdoptedRenderProps) @{
	<section>
		@try {
			<AdoptedResourceReader resource$={props.resource$} render={props.render} />
		} @pending {
			<i class="pending">{'waiting'}</i>
		}
	</section>
}
