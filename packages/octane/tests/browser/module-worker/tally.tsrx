module sharedWorker {
	import type { WorkerCallContext } from 'octane/worker';

	let count = 0;
	const held = new Map<string, (value: string) => void>();
	const aborted: string[] = [];

	export function next() {
		return ++count;
	}
	export function hold(key: string, context: WorkerCallContext) {
		return new Promise<string>((resolve, reject) => {
			held.set(key, resolve);
			context.signal.addEventListener('abort', () => {
				aborted.push(key);
				reject(context.signal.reason);
			});
		});
	}
	export function release(key: string, value: string) {
		held.get(key)?.(value);
	}
	export function seen() {
		return { held: [...held.keys()].sort(), aborted };
	}
	// Where the worker was started from, and whether the browser shares it.
	export function where() {
		return { path: self.location.pathname, shared: 'onconnect' in self };
	}
}

import { sharedWorkerScope } from 'octane/worker';
import { hold, next, release, seen, where } from 'sharedWorker';
import { api } from './api.ts';

Object.assign(api, { next, hold, release, seen, where, scope: sharedWorkerScope });

// A component makes the file take its own hot updates, as the other blocks' do.
export function Tally() @{
	<p>tally</p>
}
