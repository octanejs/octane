module sharedWorker {
	import type { WorkerCallContext } from 'octane/worker';

	let count = 0;

	export function next() {
		return ++count;
	}

	export async function wait(ms: number, context: WorkerCallContext) {
		return context.aborted ? 0 : ms;
	}

	export async function* ticks(to: number) {
		for (let tick = 1; tick <= to; tick++) yield tick;
	}
}

export function Counter() @{
	<p>{'counter'}</p>
}
