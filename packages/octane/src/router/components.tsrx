'use strong';
// octane/router's components and hooks. This file ships as source, so the
// application's toolchain compiles it like its own components: Strong, with
// native signal reads, and retargeted to octane/server for SSR. Import the
// runtime as 'octane' (never relatively) so that retargeting applies.
import {
	createContext,
	use,
	useContext,
	useEffect,
	useEffectEvent,
	useId,
	useLayoutEffect,
	useRef,
} from 'octane';
import type { ComponentBody, OctaneNode } from 'octane';
// Marks this module as a signal consumer, so its signal reads are compiled as
// tracked native reads rather than cached by the props alone.
import 'octane/signals';
import type { Resource } from 'octane/signals';
import type {
	FetcherState,
	Href,
	Match,
	MatchFrame,
	NavigateOptions,
	NavigationEvent,
	NavigationState,
	Route,
	Router,
	RouterLocation,
	SubmitOptions,
} from './index.ts';

const RouterContext = createContext<Router | null>(null);

const MatchContext = createContext<MatchFrame | null>(null);

/**
 * Renders a match's component, or throws the error its `beforeLoad` or search
 * validation threw. Exported for octane/router/boundary.
 */
export function MatchBody(props: { match: Match }) @{
	if (props.match.error !== undefined) throw props.match.error;
	const Component = (props.match.route.options.component ?? Outlet) as ComponentBody<{
		data?: unknown;
	}>;
	const data = props.match.deps['data'];
	// The guard proves the tag is a component, never a host string, so the
	// compiler emits the function-only slot and the app ships no host-tag renderer.
	@if (typeof Component === 'function') {
		<Component data={data} />
	}
}

/**
 * One match. A route that declares `pending`, `catch` or `notFound` renders
 * through the router's `boundary` (octane/router/boundary), which wraps it in
 * its own `@try`; otherwise suspension and errors reach the parent's (RFC
 * section 3.3), no boundary markers are emitted, and an app without route
 * boundaries ships no boundary runtime.
 */
function MatchView(props: { frame: MatchFrame }) @{
	const match = props.frame.matches[props.frame.index];
	const options = match.route.options;
	const Boundary =
		options.pending !== undefined || options.catch !== undefined || options.notFound !== undefined
			? props.frame.router.options.boundary
			: undefined;
	<MatchContext value={props.frame}>
		@if (typeof Boundary === 'function') {
			<Boundary match={match} />
		} @else {
			<MatchBody match={match} />
		}
	</MatchContext>
}

/**
 * Tells the router a navigation committed. It renders after the matches, so
 * its layout effect runs once their subtree's have, and it is the only part of
 * the provider that reads the location: a search-only navigation renders it
 * and the location's readers, and no match.
 */
function Committed(props: { router: Router }) @{
	const router = props.router;
	const location = router.location$.get();
	useLayoutEffect(() => {
		router.committed(location);
	});
	<></>
}

/** Renders the matched route tree. */
export function RouterProvider(props: { router: Router }) @{
	const router = props.router;
	const matches = router.matchesOf(router.matchKeys$.get());
	// An async beforeLoad on entry: suspend, rather than paint nothing.
	if (matches.length === 0 && router.entering) use(router.entering);
	<RouterContext value={router}>
		@if (matches.length > 0) {
			<MatchView frame={router.frameOf(matches, 0)} />
		}
		<Committed router={router} />
	</RouterContext>
}

/** Renders the next match below the current route. */
export function Outlet() @{
	const frame = useContext(MatchContext);
	@if (frame !== null && frame.index + 1 < frame.matches.length) {
		<MatchView frame={frame.router.frameOf(frame.matches, frame.index + 1)} />
	}
}

export interface LinkProps {
	to: Href;
	replace?: boolean;
	state?: unknown;
	resetScroll?: boolean;
	viewTransition?: NavigateOptions['viewTransition'];
	/**
	 * When to start the target's loaders before the click. `intent` (default)
	 * waits `preloadDelay` ms after pointer or focus arrives; `viewport` when
	 * the link scrolls into view; `render` on mount.
	 */
	preload?: 'intent' | 'viewport' | 'render' | false;
	preloadDelay?: number;
	id?: string;
	class?: string;
	rel?: string;
	target?: string;
	onClick?: (event: MouseEvent) => void;
	children?: OctaneNode;
}

/** A preload a Link starts on its own: its failure is the navigation's to report. */
const ignore = (): void => {};

function followsInPlace(event: MouseEvent, target: string | undefined): boolean {
	return (
		!event.defaultPrevented &&
		event.button === 0 &&
		!event.metaKey &&
		!event.ctrlKey &&
		!event.shiftKey &&
		!event.altKey &&
		(target === undefined || target === '_self')
	);
}

/**
 * A plain `<a href>` that navigates in place on an unmodified primary click.
 * Its attributes are listed rather than spread: a spread host element compiles
 * to the generic attribute path, which every Link would then pay for.
 */
export function Link(props: LinkProps) @{
	const router = useRouter();
	const element = useRef<HTMLAnchorElement | null>(null);
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const mode = props.preload ?? 'intent';
	const to = props.to;
	useEffect(() => {
		if (mode === 'render') router.preloadRoute(to).catch(ignore);
		else if (mode === 'viewport' && element.current)
			return router.preloadWhenVisible(element.current, to);
		return undefined;
	});
	const intent = () => {
		if (mode !== 'intent' || timer.current !== undefined) return;
		const delay = props.preloadDelay ?? router.options.defaultPreloadDelay ?? 50;
		timer.current = setTimeout(() => {
			timer.current = undefined;
			router.preloadRoute(to).catch(ignore);
		}, delay);
	};
	const leave = () => {
		clearTimeout(timer.current);
		timer.current = undefined;
	};
	<a
		ref={element}
		id={props.id}
		class={props.class}
		rel={props.rel}
		target={props.target}
		href={to}
		onPointerEnter={intent}
		onFocus={intent}
		onTouchStart={intent}
		onPointerLeave={leave}
		onBlur={leave}
		onClick={(event: MouseEvent) => {
			props.onClick?.(event);
			if (!followsInPlace(event, props.target)) return;
			event.preventDefault();
			leave();
			void router.navigate(to, {
				replace: props.replace === true,
				state: props.state,
				resetScroll: props.resetScroll,
				viewTransition: props.viewTransition,
			});
		}}
	>
		{props.children}
	</a>
}

export interface FetcherHandle<T = unknown> extends FetcherState<T> {
	readonly key: string;
	submit(formData: FormData, options?: Omit<SubmitOptions, 'fetcherKey'>): Promise<unknown>;
}

export interface FormProps {
	/** The route URL to post to. Default: the current location. */
	action?: string;
	/** Submit through this fetcher instead of navigating. */
	fetcher?: FetcherHandle;
	revalidate?: SubmitOptions['revalidate'];
	id?: string;
	class?: string;
	onSubmit?: (event: SubmitEvent) => void;
	children?: OctaneNode;
}

/**
 * A real `<form method="post">`: before hydration, or without JS, it posts
 * natively and the server answers with a 303 (PRG). After hydration the
 * router intercepts the native `submit` and runs the route action itself.
 */
export function Form(props: FormProps) @{
	const router = useRouter();
	const location = useLocation();
	const action = props.action ?? location.href;
	<form
		method="post"
		action={action as string}
		id={props.id}
		class={props.class}
		onSubmit={(event: SubmitEvent) => {
			props.onSubmit?.(event);
			if (event.defaultPrevented) return;
			event.preventDefault();
			const form = event.currentTarget as HTMLFormElement;
			const formData = new FormData(form, event.submitter);
			const options: SubmitOptions = { to: action, revalidate: props.revalidate };
			if (props.fetcher) void props.fetcher.submit(formData, options);
			else void router.submit(formData, options);
		}}
	>
		{props.children}
	</form>
}

/** Restores window scroll per history entry, and resets it on new navigations. */
export function ScrollRestoration(props: { storageKey?: string }): null {
	const router = useRouter();
	const storageKey = props.storageKey ?? 'octane-router-scroll';
	useLayoutEffect(() => {
		if (typeof window === 'undefined') return undefined;
		const saved = readStore(storageKey);
		if ('scrollRestoration' in window.history) window.history.scrollRestoration = 'manual';
		const save = (key: string) => {
			saved[key] = [window.scrollX, window.scrollY];
			writeStore(storageKey, saved);
		};
		const stopBefore = router.beforeNavigate((event) => save(event.from.key));
		const onHide = () => save(router.location$.get().key);
		window.addEventListener('pagehide', onHide);
		const stopAfter = router.afterNavigate((event) => {
			if (event.shallow) return;
			const position = event.type === 'pop' ? saved[event.to.key] : undefined;
			if (position) window.scrollTo(position[0], position[1]);
			else if (router.lastNavigation?.resetScroll !== false) {
				const target = event.to.hash ? document.getElementById(event.to.hash.slice(1)) : null;
				if (target) target.scrollIntoView();
				else window.scrollTo(0, 0);
			}
		});
		return () => {
			stopBefore();
			stopAfter();
			window.removeEventListener('pagehide', onHide);
		};
	});
	return null;
}

function readStore(key: string): Record<string, [number, number]> {
	try {
		return JSON.parse(sessionStorage.getItem(key) ?? '{}');
	} catch {
		return {};
	}
}
function writeStore(key: string, value: Record<string, [number, number]>): void {
	try {
		sessionStorage.setItem(key, JSON.stringify(value));
	} catch {}
}

/** Saves and restores an element's scroll per history entry, such as a sidebar's. */
export function useScrollRestoration(ref: { readonly current: Element | null }, id: string): void {
	const router = useRouter();
	useLayoutEffect(() => {
		const storageKey = 'octane-router-scroll:' + id;
		const saved = readStore(storageKey);
		const stopBefore = router.beforeNavigate((event) => {
			const element = ref.current;
			if (!element) return;
			saved[event.from.key] = [element.scrollLeft, element.scrollTop];
			writeStore(storageKey, saved);
		});
		const stopAfter = router.afterNavigate((event) => {
			const element = ref.current;
			const position = event.type === 'pop' ? saved[event.to.key] : undefined;
			if (element && position) element.scrollTo(position[0], position[1]);
		});
		return () => {
			stopBefore();
			stopAfter();
		};
	});
}

export function useRouter(): Router {
	const router = useContext(RouterContext);
	if (!router) throw new Error('octane/router: no <RouterProvider> above this component');
	return router;
}

function useFrame(): MatchFrame {
	const frame = useContext(MatchContext);
	if (!frame) throw new Error('octane/router: this component is not inside a route');
	return frame;
}

export function useLocation(): RouterLocation {
	return useRouter().location$.get();
}

/** The committed matches, root first. */
export function useMatches(): readonly Match[] {
	const router = useRouter();
	return router.matchesOf(router.matchKeys$.get());
}

/** The navigation in flight: `loading` or `submitting`, with its target, or `idle`. */
export function useNavigation(): NavigationState {
	return useRouter().navigation$.get();
}

export function useNavigate(): Router['navigate'] {
	return useRouter().navigate;
}

/** The match of the route this component renders. */
export function useMatch(): Match {
	const frame = useFrame();
	return frame.matches[frame.index];
}

/** The params of the route this component renders. */
export function useParams(): Readonly<Record<string, string>> {
	return useMatch().params;
}

/** The validated search of the route this component renders. */
export function useSearch<T = Readonly<Record<string, unknown>>>(): T {
	const frame = useFrame();
	return frame.router.searchFor(
		frame.matches[frame.index].route,
		frame.router.location$.get(),
	) as T;
}

/** The loader data of the route this component renders. Suspends while it loads. */
export function useLoaderData<TData = unknown>(): TData {
	const frame = useFrame();
	return loaderData(frame, frame.matches[frame.index]) as TData;
}

function loaderData(frame: MatchFrame, match: Match): unknown {
	const data$ = frame.router.loader$(match);
	if (!data$) throw new Error(`octane/router: route ${match.id} has no loader`);
	return data$.get();
}

/** The last action result of the route this component renders. */
export function useActionData<T = unknown>(): T | undefined {
	const frame = useFrame();
	return frame.router.actionData$.get()[frame.matches[frame.index].id] as T | undefined;
}

/** The resource of one of this route's `defer` keys: read it with `.get()` inside a `@try`. */
export function useDeferred$<T = unknown>(key: string): Resource<T> {
	const frame = useFrame();
	return deferred$(frame, frame.matches[frame.index], key) as Resource<T>;
}

function deferred$(frame: MatchFrame, match: Match, key: string): Resource<unknown> {
	const data$ = frame.router.deferred$(match, key);
	if (!data$) throw new Error(`octane/router: route ${match.id} defers no "${key}"`);
	return data$;
}

const IDLE_FETCHER: FetcherState = { state: 'idle', data: undefined, formData: null };

/** A keyed submission with no navigation: its own state and data (React Router's useFetcher). */
export function useFetcher<T = unknown>(options?: { key?: string }): FetcherHandle<T> {
	const router = useRouter();
	const id = useId();
	const key = options?.key ?? id;
	const state = (router.fetchers$.get()[key] ?? IDLE_FETCHER) as FetcherState<T>;
	return {
		...state,
		key,
		submit: (formData, submitOptions) =>
			router.submit(formData, { ...submitOptions, fetcherKey: key }),
	};
}

/** Blocks navigation, and document unload, while `blocked` is true or returns true. */
export function useBlocker(blocked: boolean | ((event: NavigationEvent) => boolean)): void {
	const router = useRouter();
	const check = useEffectEvent((event: NavigationEvent) =>
		typeof blocked === 'function' ? blocked(event) : blocked,
	);
	useEffect(() => router.block(check));
}

/** Whether a view-transition navigation to or from `to` is in flight. */
export function useViewTransitionState(to: string): boolean {
	const router = useRouter();
	const navigation = router.navigation$.get();
	if (navigation.viewTransition === null) return false;
	const path = to.split(/[?#]/)[0];
	return navigation.location?.pathname === path || router.location$.get().pathname === path;
}

// The accessors behind `route.useLoaderData()` and friends: they find the
// route's match among the current one and its ancestors.

export function useRouteMatch(route: Route<string, any, any, any>): Match {
	const frame = useFrame();
	for (let i = frame.index; i >= 0; i--)
		if (frame.matches[i].route === route) return frame.matches[i];
	throw new Error(`octane/router: ${route.path} is not rendered above this component`);
}

export function useRouteLoaderData(route: Route<string, any, any, any>): unknown {
	const frame = useFrame();
	return loaderData(frame, useRouteMatch(route));
}

export function useRouteSearch(route: Route<string, any, any, any>): unknown {
	const frame = useFrame();
	return frame.router.searchFor(route, frame.router.location$.get());
}

export function useRouteActionData(route: Route<string, any, any, any>): unknown {
	const frame = useFrame();
	return frame.router.actionData$.get()[useRouteMatch(route).id];
}

export function useRouteDeferred$(
	route: Route<string, any, any, any>,
	key: string,
): Resource<unknown> {
	const frame = useFrame();
	return deferred$(frame, useRouteMatch(route), key);
}
