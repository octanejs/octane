// Reached only from the worker block in `stats.tsrx`, through `?server`: the
// page never imports this file.
module server {
	import type { ServerCallContext } from 'octane/server';

	export async function greet(name: string) {
		return `hello ${name}`;
	}
	// It takes the call's context, so its result streams back.
	export async function requestMethod(context: ServerCallContext) {
		return context.request.method;
	}
}
