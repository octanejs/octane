/** The same-build worker host: imports each file's chunk by URL on its first call. */
import { serve } from './serve.ts';

const loaded = new Map<string, ReturnType<Parameters<typeof serve>[0]>>();
serve((url) => {
	let module = loaded.get(url);
	if (module === undefined) loaded.set(url, (module = import(/* @vite-ignore */ url)));
	return module;
});
