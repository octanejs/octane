module server {
	import type { ServerCallContext } from 'octane/server';

	export async function getThread(id: string) {
		return { id, title: 'Thread ' + id };
	}

	export async function rename(title: string, context: ServerCallContext) {
		return title + ' by ' + context.request.method;
	}
}

export function Thread() @{
	<h1>{'thread'}</h1>
}
