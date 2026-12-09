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

	export function* digits(count: number): Iterable<number> {
		for (let digit = 0; digit < count; digit++) yield digit;
	}

	export function* opaque(): object {
		yield 1;
	}

	export async function label(value: number, name: (value: number) => Promise<string>) {
		return name(value);
	}

	export function loose(): any {
		return 1;
	}

	export function fails(): never {
		throw new Error('fails');
	}
}

export function Stats() @{
	<p>{'stats'}</p>
}
