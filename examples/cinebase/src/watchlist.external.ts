import type { ReactiveVar } from '@octanejs/apollo-client';
import { defineResource } from '../../_shared/scoped-effects/index.tsrx';

/**
 * Restores this device's saved watchlist into the Apollo reactive variable once
 * the client runs. The server and hydration render the empty list, and
 * `WatchlistButton` writes each change back.
 */
export const storedWatchlist = defineResource<{ watchlist: ReactiveVar<string[]> }, void>({
	timing: 'passive',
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
