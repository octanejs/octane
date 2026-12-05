// Reached by the browser only through `thread.route.ts`'s `?server` import,
// which a click loads lazily, so dev SSR never evaluates this module first.
module server {
	export async function lazyThread(id: string) {
		return 'lazy-thread:' + id;
	}
}

export function Thread() @{
	<p>{'lazy-thread-component'}</p>
}
