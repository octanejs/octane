import { useEffect } from 'octane';

// Main-thread time for the long-task warning tests, as the development clock
// (`Date.now()`, which the tests mock to read `clock`) sees it.
export let clock = 0;

export function work(ms: number): void {
	clock += ms;
}

export function resetClock(): void {
	clock = 0;
}

// Where fixtures put a result so the work that computed it stays.
export function record(_value: unknown): void {}

// A custom hook whose own effect is slow.
export function useSlowEffect(ms: number): void {
	useEffect(() => work(ms));
}
