// Declarations for components.tsrx, so plain `tsc` (the package build) and
// `.ts` consumers see its real types without parsing the source. Keep these in
// sync with components.tsrx's exports.
import type { OctaneNode } from 'octane';
import type { Resource } from 'octane/signals';
import type {
	FetcherState,
	Href,
	Match,
	NavigateOptions,
	NavigationEvent,
	NavigationState,
	Route,
	Router,
	RouterLocation,
	SubmitOptions,
} from './index.ts';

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

/** Renders one match's component; used by octane/router/boundary. */
export declare function MatchBody(props: { match: Match }): OctaneNode;
/** Renders the matched route tree. */
export declare function RouterProvider(props: { router: Router }): OctaneNode;
/** Renders the next match below the current route. */
export declare function Outlet(): OctaneNode;
/** A plain `<a href>` that navigates in place on an unmodified primary click. */
export declare function Link(props: LinkProps): OctaneNode;
/** A real `<form method="post">` the router intercepts after hydration. */
export declare function Form(props: FormProps): OctaneNode;
/** Restores window scroll per history entry, and resets it on new navigations. */
export declare function ScrollRestoration(props: { storageKey?: string }): null;
/** Saves and restores an element's scroll per history entry. */
export declare function useScrollRestoration(
	ref: { readonly current: Element | null },
	id: string,
): void;
export declare function useRouter(): Router;
export declare function useLocation(): RouterLocation;
/** The committed matches, root first. */
export declare function useMatches(): readonly Match[];
/** The navigation in flight: `loading` or `submitting`, with its target, or `idle`. */
export declare function useNavigation(): NavigationState;
export declare function useNavigate(): Router['navigate'];
/** The match of the route this component renders. */
export declare function useMatch(): Match;
/** The params of the route this component renders. */
export declare function useParams(): Readonly<Record<string, string>>;
/** The validated search of the route this component renders. */
export declare function useSearch<T = Readonly<Record<string, unknown>>>(): T;
/** The loader data of the route this component renders. Suspends while it loads. */
export declare function useLoaderData<TData = unknown>(): TData;
/** The last action result of the route this component renders. */
export declare function useActionData<T = unknown>(): T | undefined;
/** The resource of one of this route's `defer` keys: read it with `.get()` inside a `@try`. */
export declare function useDeferred$<T = unknown>(key: string): Resource<T>;
/** A keyed submission with no navigation: its own state and data. */
export declare function useFetcher<T = unknown>(options?: { key?: string }): FetcherHandle<T>;
/** Blocks navigation, and document unload, while `blocked` is true or returns true. */
export declare function useBlocker(blocked: boolean | ((event: NavigationEvent) => boolean)): void;
/** Whether a view-transition navigation to or from `to` is in flight. */
export declare function useViewTransitionState(to: string): boolean;

export declare function useRouteMatch(route: Route<string, any, any, any>): Match;
export declare function useRouteLoaderData(route: Route<string, any, any, any>): unknown;
export declare function useRouteSearch(route: Route<string, any, any, any>): unknown;
export declare function useRouteActionData(route: Route<string, any, any, any>): unknown;
export declare function useRouteDeferred$(
	route: Route<string, any, any, any>,
	key: string,
): Resource<unknown>;
