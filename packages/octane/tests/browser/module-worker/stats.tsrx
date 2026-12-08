module worker {
	import { transfer } from 'octane/worker';
	import { describe } from './shared.ts';

	let calls = 0;
	export function total(values: number[]) {
		calls += 1;
		return describe(
			values.reduce((sum, value) => sum + value, 0),
			calls,
		);
	}
	export async function lazy() {
		return (await import('./lazy.ts')).where();
	}
	export function fill(buffer: ArrayBuffer) {
		new Uint8Array(buffer).fill(7);
		return transfer(buffer, [buffer]);
	}
	export function version() {
		return 'first';
	}
}

import { total } from 'worker';
import { api } from './api.ts';
import { label } from './label.ts';

// The same block, called from its own file.
api.localTotal = total;

export function Stats() @{
	<p>{label('stats') as string}</p>
}
