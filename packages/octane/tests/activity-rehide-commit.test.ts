import { describe, expect, it } from 'vitest';
import { mount, flushEffects } from './_helpers';
import { flushSync } from '../src/index.js';
import { SCHEDULED_VISIBILITY_DRIVER } from '../src/runtime/drivers.js';
import type { ActivitySlot } from '../src/runtime/types.js';
import { TwoHiddenReplacingActivities } from './_fixtures/activity.tsrx';

// White-box: a commit runs only the last queued re-hide of a hidden Activity.
// The `rehideAt` hint can name another transaction's queue (a yielded transition
// and an urgent commit on one root) or an index a dropped render truncated. The
// public API cannot pin that interleaving reliably, so this test makes the hint
// stale by hand and asserts the commit still hides the replaced root.
describe('<Activity> — queued re-hide', () => {
	it('re-hides when the latest-entry hint names another Activity’s entry', () => {
		let setA!: (value: boolean) => void;
		let setB!: (value: boolean) => void;
		const r = mount(TwoHiddenReplacingActivities, {
			exposeA: (setter: typeof setA) => (setA = setter),
			exposeB: (setter: typeof setB) => (setB = setter),
		});
		flushEffects();
		const driver = SCHEDULED_VISIBILITY_DRIVER!;
		const rehide = driver.rehide!;
		const queued: ActivitySlot[] = [];
		driver.rehide = (state) => {
			rehide(state);
			if (!queued.includes(state)) queued.push(state);
			// Point the first Activity's hint at the second one's later entry.
			if (queued.length === 2) queued[0].rehideAt = queued[1].rehideAt;
		};
		try {
			flushSync(() => {
				setA(false);
				setB(false);
			});
		} finally {
			driver.rehide = rehide;
		}
		flushEffects();
		expect(queued).toHaveLength(2);
		expect((r.find('#a-after') as HTMLElement).style.display).toBe('none');
		expect((r.find('#b-after') as HTMLElement).style.display).toBe('none');
		r.unmount();
	});
});
