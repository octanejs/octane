import type { ReactiveVar } from '@octanejs/apollo-client';
import { defineResource } from '../../_shared/scoped-effects/index.tsrx';

/**
 * Restores this device's saved watchlist into the Apollo reactive variable once
 * the client runs. The server and hydration render the empty list, and
 * `WatchlistButton` writes each change back. It restores at layout time, before
 * the hydration commit syncs `useHydrated`, so `data-app-ready` turns true in
 * the same update that shows the saved titles.
 */
export const storedWatchlist = defineResource<{ watchlist: ReactiveVar<string[]> }, void>({
	timing: 'layout',
	create({ watchlist }) {
		try {
			const stored: unknown = JSON.parse(localStorage.getItem('cinebase:watchlist') ?? '[]');
			if (Array.isArray(stored) && stored.every((id) => typeof id === 'string')) {
				watchlist(stored);
			}
		} catch {
			// A blocked or malformed store starts as an empty watchlist.
		}
	},
});
