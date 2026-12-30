import { nextPaint } from '../../octane/tests/_helpers';

export { mount, nextPaint, flushEffects, createLog } from '../../octane/tests/_helpers';

export async function settle(ms = 60): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
	for (let index = 0; index < 4; index++) {
		await Promise.resolve();
		await nextPaint();
	}
}

/**
 * Call from `afterAll` in a file that runs RTK queries. RTK Query copies its
 * subscriptions to the store 500 ms after they change, then requests a frame.
 * Unmounting does not cancel that timer, and a frame that runs after jsdom
 * closes fails the whole run.
 */
export async function outliveSubscriptionSync(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 510));
	await new Promise((resolve) => requestAnimationFrame(resolve));
}
