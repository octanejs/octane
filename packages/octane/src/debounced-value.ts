export type DebouncedScalar = string | number | boolean | bigint | null | undefined;

// Reject a third authored argument before it can displace the compiler slot.
// A delay must not run user code through coercion at commit.
export function validDebounce(
	value: unknown,
	delayMs: number,
	slot: unknown,
	arity: number,
): boolean {
	return (
		arity <= 3 &&
		(slot === undefined || typeof slot === 'symbol' || typeof slot === 'number') &&
		(value === null ||
			(typeof value !== 'object' && typeof value !== 'function' && typeof value !== 'symbol')) &&
		Number.isFinite(delayMs) &&
		delayMs >= 0 &&
		delayMs <= 2_147_483_647
	);
}
