// @vitest-environment node
// Behavioral ports from react/react#38698, ReactServerRendering-test.js:31,43.
import { expect, it } from 'vitest';
import { cache, startTransition } from 'octane';
import { cache as serverCache } from 'octane/server';

it('can call a cached function in Node after loading the client renderer', async () => {
	const read = cache(() => 42);
	expect(read()).toBe(42);
	let value;
	startTransition(() => {
		value = read();
	});
	expect(value).toBe(42);
	await Promise.resolve();
});

it('keeps calls outside a render uncached in Node through both entry points', () => {
	const client = cache(() => ({}));
	const server = serverCache(() => ({}));
	expect(client()).not.toBe(client());
	expect(server()).not.toBe(server());
});
