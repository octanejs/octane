import {
	type LinkedStateOptions,
	type LinkedStatePrevious,
	useDebouncedValue,
	useEffect,
	useImperativeHandle,
	useLinkedState,
} from 'octane';
import {
	useClientSize,
	useDocumentVisibility,
	useElementSize,
	useHorizontalOverflow,
	useHorizontalScrollEdges,
	useIntersectionRatio,
	useIsIntersecting,
	useMediaQuery,
	useReducedMotion,
	useWindowScrolledPast,
} from 'octane/dom';
import { useLinkedState as useServerLinkedState } from 'octane/server';
import { useLinkedState as useUniversalLinkedState } from 'octane/universal';
import type { Octane } from 'octane/jsx-runtime';

declare const nativeRefArray: Octane.Ref<HTMLDivElement>;
useImperativeHandle(nativeRefArray, () => document.createElement('div'));
useImperativeHandle([null, [{ current: null as number | null }, undefined]], () => 42);
useImperativeHandle(
	[
		[
			(value: number | null) => {
				value?.toFixed();
			},
		],
	],
	() => 42,
);
// @ts-expect-error — each nested ref must accept the handle returned by the factory.
useImperativeHandle([{ current: null as HTMLDivElement | null }], () => 42);
// @ts-expect-error — a callback ref cannot receive an incompatible primitive handle.
useImperativeHandle([[(value: string | null) => {}]], () => 42);

declare const query: string | null;
const delayed: string | null = useDebouncedValue(query, 250);
// @ts-expect-error A debounced value is data, not a delayed callback.
useDebouncedValue(() => query, 250);
// @ts-expect-error Do not observe mutable objects by reference.
useDebouncedValue({ query }, 250);
// @ts-expect-error No leading edge or imperative controls.
useDebouncedValue(query, 250, { leading: true });
// @ts-expect-error Numeric compiler slots are not an authored key.
useDebouncedValue(query, 250, 1);

const desktop: boolean | null = useMediaQuery('(min-width: 60rem)');
useMediaQuery(null);
// @ts-expect-error A disabled or unavailable query has no boolean reading.
const knownMatch: boolean = useMediaQuery('print');
// @ts-expect-error A query cannot be a function.
useMediaQuery(() => 'print');
// @ts-expect-error There is no listener argument.
useMediaQuery('print', () => {});

const past: boolean | null = useWindowScrolledPast(300);
useWindowScrolledPast(null);
// @ts-expect-error — the server position is unknown.
const knownPast: boolean = useWindowScrolledPast(0);
// @ts-expect-error — a threshold is required.
useWindowScrolledPast();
// @ts-expect-error — no callback on crossing.
useWindowScrolledPast(0, () => {});

const reduced: boolean | null = useReducedMotion();
// @ts-expect-error Server rendering and initial hydration have no preference reading.
const knownPreference: boolean = useReducedMotion();
// @ts-expect-error This hook cannot observe an authored query.
useReducedMotion('(min-width: 800px)');
// @ts-expect-error Preference changes cannot trigger an authored callback.
useReducedMotion(() => {});

const [measure, size] = useElementSize('border-box');
const target: Octane.Ref<HTMLDivElement> = measure;
const height: number | undefined = size?.blockSize;
// @ts-expect-error The first sample is not available during render on mount.
size.inlineSize;
// @ts-expect-error Measurements are read-only.
if (size) size.blockSize = 1;
// @ts-expect-error Only logical border and content boxes are supported.
useElementSize('device-pixel-content-box');
// @ts-expect-error Observation cannot trigger an authored callback.
useElementSize('content-box', () => {});

const [measureClient, client] = useClientSize();
const clientRef: Octane.Ref<HTMLDivElement> = measureClient;
const clientWidth: number | undefined = client?.width;
// @ts-expect-error The first reading can be null.
client.height;
// @ts-expect-error Measurements are read-only.
if (client) client.width = 1;
// @ts-expect-error There is no resize callback or configuration.
useClientSize(() => {});

const [scroller, content, overflowing] = useHorizontalOverflow();
const viewportRef: Octane.Ref<HTMLDivElement> = scroller;
const tableRef: Octane.Ref<HTMLTableElement> = content;
const overflows: boolean | null = overflowing;
// @ts-expect-error The initial tolerance is numeric.
useHorizontalOverflow(() => 1);
// @ts-expect-error There is no resize callback.
useHorizontalOverflow(1, () => {});

const [rail, railContent, edges] = useHorizontalScrollEdges();
const railRef: Octane.Ref<HTMLUListElement> = rail;
const itemRef: Octane.Ref<HTMLLIElement> = railContent;
const next: boolean | undefined = edges?.canScrollEnd;
// @ts-expect-error Edge readings are read-only.
if (edges) edges.canScrollStart = true;
// @ts-expect-error There is no scroll callback.
useHorizontalScrollEdges(() => {});
// @ts-expect-error A reading does not carry scroll commands.
edges?.scrollEnd();

const [observe, ratio] = useIntersectionRatio([0, 0.5, 1] as const);
const link: Octane.Ref<HTMLAnchorElement> = observe;
const opacity: number = ratio ?? 1;
// @ts-expect-error The first sample is asynchronous.
const measuredRatio: number = ratio;
// @ts-expect-error Observer options are not supported.
useIntersectionRatio({ rootMargin: '10px' });
// @ts-expect-error Observation cannot trigger an authored callback.
useIntersectionRatio([0], () => {});

const [track, intersects] = useIsIntersecting();
const host: Octane.Ref<HTMLDivElement> = track;
const inside: boolean | null = intersects;
// @ts-expect-error The first reading is asynchronous.
const knownIntersection: boolean = intersects;
// @ts-expect-error Only viewport intersection at threshold zero is supported.
useIsIntersecting({ threshold: 0.5 });
// @ts-expect-error The hook does not take a change handler.
useIsIntersecting(() => {});

const visibility: 'visible' | 'hidden' | null = useDocumentVisibility();
// @ts-expect-error Server rendering and initial hydration have no document reading.
const knownVisibility: 'visible' | 'hidden' = useDocumentVisibility();
// @ts-expect-error Visibility changes cannot trigger an authored callback.
useDocumentVisibility(() => {});

useEffect(() => {});
useEffect(() => () => {});

// Effects must start synchronously so the returned value can be interpreted as
// an optional cleanup. Start async work inside the body instead.
// @ts-expect-error — an async effect returns a Promise, not an optional cleanup.
useEffect(async () => {});

// @ts-expect-error — an effect may return only undefined or a cleanup function.
useEffect(() => 42);

// Async cleanups cannot participate in synchronous teardown ordering and their
// rejected promises would otherwise escape the lifecycle error boundary.
// @ts-expect-error — a cleanup must finish synchronously.
useEffect(() => async () => {});

type LinkedUser = { id: string; name: string };
const linkedOptions: LinkedStateOptions<LinkedUser, string> = {
	sourceEqual: (previous, next) => previous.id === next.id,
	valueEqual: (previous, next) => previous === next,
};
const linkedUser: LinkedUser = { id: 'user-1', name: 'Sam' };
const [linkedDraft, setLinkedDraft, getLinkedDraft] = useLinkedState(
	linkedUser,
	(source, previous) => {
		const previousDraft: LinkedStatePrevious<LinkedUser, string> | undefined = previous;
		return previousDraft?.value ?? source.name;
	},
	linkedOptions,
);

const currentLinkedDraft: string = linkedDraft;
const latestLinkedDraft: string = getLinkedDraft();
setLinkedDraft('Updated');
setLinkedDraft((previous) => previous.toUpperCase());

// @ts-expect-error — updates must match the value returned by the reconciler.
setLinkedDraft(123);

useLinkedState(linkedUser, (source) => source.name, {
	// @ts-expect-error — equality functions return a boolean.
	sourceEqual: () => 'equal',
});

// Declaring `previous` must not hide the reconciler's return type when nothing
// else names the value type.
type LinkedKey = { key: string };
const [linkedChanged, setLinkedChanged] = useLinkedState(
	{ key: 'sample' } as LinkedKey,
	(source, previous) => previous !== undefined && source.key !== previous.source.key,
	{ sourceEqual: (previous, next) => previous.key === next.key },
);
setLinkedChanged(false);
// @ts-expect-error — the linked value is the reconciler's boolean.
setLinkedChanged('changed');
const [serverChanged] = useServerLinkedState(
	{ key: 'sample' } as LinkedKey,
	(source, previous) => previous !== undefined && source.key !== previous.source.key,
);
const [universalChanged] = useUniversalLinkedState(
	{ key: 'sample' } as LinkedKey,
	(source, previous) => previous !== undefined && source.key !== previous.source.key,
);
const linkedChangedFlags: boolean[] = [linkedChanged, serverChanged, universalChanged];

// An annotated return type types `previous.value` before the body is checked.
const [linkedCount] = useLinkedState(linkedUser, (_source, previous): number =>
	previous === undefined ? 0 : previous.value + 1,
);
const linkedCountValue: number = linkedCount;

// An annotated `previous` declares the linked value, even when the reconciler
// returns a narrower type.
type LinkedItem = { id: string };
const [linkedSelection, setLinkedSelection] = useLinkedState(
	linkedUser.id,
	(_id, _previous: LinkedStatePrevious<string, LinkedItem | null> | undefined) => null,
);
setLinkedSelection({ id: 'item-1' });
const linkedSelectionValue: LinkedItem | null = linkedSelection;

useLinkedState(
	linkedUser,
	// @ts-expect-error — the reconciler's return must fit `previous.value`.
	(source, previous: LinkedStatePrevious<LinkedUser, string> | undefined) =>
		previous === undefined ? source.name.length : 0,
);
// @ts-expect-error — the reconciler's return must fit `previous.value`.
useLinkedState<LinkedUser, string, number>(linkedUser, (source) => source.name);

const [serverDraft] = useServerLinkedState(linkedUser, (source) => source.name);
const [universalDraft] = useUniversalLinkedState(linkedUser, (source) => source.name);
const compatibleDrafts: string[] = [
	serverDraft,
	universalDraft,
	currentLinkedDraft,
	latestLinkedDraft,
];
