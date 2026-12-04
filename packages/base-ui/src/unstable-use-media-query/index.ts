/** @jsxImportSource octane */
import * as React from 'octane';
import { addEventListener } from '@octanejs/base-ui-utils/addEventListener';
import { useSyncExternalStore } from 'octane';

export function useMediaQuery(query: string, options: useMediaQuery.Options = {}): boolean {
	query = query.replace(/^@media( ?)/m, '');

	const {
		defaultMatches = false,
		matchMedia: matchMediaOption,
		ssrMatchMedia = null,
		noSsr = false,
	} = options;

	// OCTANE DIVERGENCE[strong-components][ordinary:base-ui-strong-tabs-scroll-area]: the store's
	// snapshot and subscribe functions look up the browser's `matchMedia` when they first run, rather
	// than render reading `window`, and the media query list is created on first use.
	const getDefaultSnapshot = React.useCallback(() => defaultMatches, [defaultMatches]);

	const getServerSnapshot = React.useMemo(() => {
		let getSsrSnapshot = getDefaultSnapshot;
		if (ssrMatchMedia !== null) {
			const { matches } = ssrMatchMedia(query);
			getSsrSnapshot = () => matches;
		}

		if (!noSsr) {
			return getSsrSnapshot;
		}

		return () => {
			const matchMedia = resolveMatchMedia(matchMediaOption);
			return matchMedia ? matchMedia(query).matches : getSsrSnapshot();
		};
	}, [getDefaultSnapshot, query, ssrMatchMedia, noSsr, matchMediaOption]);

	const [getSnapshot, subscribe] = React.useMemo(() => {
		let mediaQueryList: MediaQueryList | null | undefined;
		function getMediaQueryList() {
			if (mediaQueryList === undefined) {
				const matchMedia = resolveMatchMedia(matchMediaOption);
				mediaQueryList = matchMedia ? matchMedia(query) : null;
			}
			return mediaQueryList;
		}

		return [
			() => getMediaQueryList()?.matches ?? defaultMatches,
			(notify: () => void) => {
				const mediaQueryList = getMediaQueryList();
				return mediaQueryList ? addEventListener(mediaQueryList, 'change', notify) : () => {};
			},
		];
	}, [defaultMatches, matchMediaOption, query]);

	const match = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

	if (process.env.NODE_ENV !== 'production') {
		// eslint-disable-next-line react-hooks/rules-of-hooks
		React.useDebugValue({ query, match });
	}

	return match;
}

// Wait for jsdom to support the match media feature.
// All the browsers Base UI support have this built-in.
// This defensive check is here for simplicity.
// Most of the time, the match media logic isn't central to people's tests.
function resolveMatchMedia(matchMedia: typeof window.matchMedia | undefined) {
	if (matchMedia !== undefined) {
		return matchMedia;
	}
	return typeof window !== 'undefined' && typeof window.matchMedia !== 'undefined'
		? window.matchMedia
		: null;
}

export interface UseMediaQueryOptions {
	/**
	 * As `window.matchMedia()` is unavailable on the server,
	 * it returns a default matches during the first mount.
	 * @default false
	 */
	defaultMatches?: boolean | undefined;
	/**
	 * You can provide your own implementation of matchMedia.
	 * This can be used for handling an iframe content window.
	 */
	matchMedia?: typeof window.matchMedia | undefined;
	/**
	 * To perform the server-side hydration, the hook needs to render twice.
	 * A first time with `defaultMatches`, the value of the server, and a second time with the resolved value.
	 * This double pass rendering cycle comes with a drawback: it's slower.
	 * You can set this option to `true` if you use the returned value **only** client-side.
	 * @default false
	 */
	noSsr?: boolean | undefined;
	/**
	 * You can provide your own implementation of `matchMedia`, it's used when rendering server-side.
	 */
	ssrMatchMedia?: ((query: string) => { matches: boolean }) | undefined;
}

export interface UseMediaQueryState {}

export namespace useMediaQuery {
	export type State = UseMediaQueryState;
	export type Options = UseMediaQueryOptions;
}

// Bundlers replace this expression; keep the build constant local to this module.
declare const process: { env: { NODE_ENV?: string } };
