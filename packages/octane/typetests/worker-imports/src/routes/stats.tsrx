module worker {
	import type { WorkerCallContext } from 'octane/worker';

	export function total(values: number[]) {
		return values.reduce((sum, value) => sum + value, 0);
	}

	export async function measure(buffer: ArrayBuffer, context: WorkerCallContext) {
		return context.aborted ? 0 : buffer.byteLength;
	}

	export async function* batches(values: number[]) {
		yield values.slice(0, 1);
		return values.length;
	}
}

export function Stats() @{
	<p>{'stats'}</p>
}
