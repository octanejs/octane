import { expect, test, type Locator, type Page } from '@playwright/test';
import {
	collectBrowserDiagnostics,
	settleBrowserFrames,
	type BrowserDiagnostics,
} from '../../_shared/e2e/browser.ts';

const runtimeDiagnostics = new WeakMap<Page, BrowserDiagnostics>();

test.beforeEach(async ({ page }) => {
	runtimeDiagnostics.set(page, collectBrowserDiagnostics(page));
});

test.afterEach(async ({ page }, testInfo) => {
	const diagnostics = runtimeDiagnostics.get(page);
	if (diagnostics === undefined) return;
	try {
		await settleBrowserFrames(page);
		diagnostics.assertClean(testInfo.title);
	} finally {
		diagnostics.stop();
	}
});

async function openReadyHome(page: Page): Promise<void> {
	await page.goto('/');
	await expect(page.getByRole('heading', { name: 'Home timeline' })).toBeVisible();
	await expect(page.getByRole('article', { name: 'Post by Maya Chen' }).first()).toBeVisible();
}

function reaction(page: Page, author: string): Locator {
	return page.getByRole('button', { name: `Reaction to post by ${author}` }).first();
}

test('deep links through profiles, saved posts, and an intentional empty state', async ({
	page,
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto('/profile/maya');
	await expect(page).toHaveURL(/\/profile\/maya$/);
	await expect(page.getByRole('heading', { name: 'Maya Chen' })).toBeVisible();
	await expect(page.getByRole('article', { name: 'Post by Maya Chen' })).toHaveCount(2);
	const follow = page.getByRole('button', { name: 'Follow Maya Chen' });
	await follow.click();
	await expect(page.getByRole('button', { name: 'Unfollow Maya Chen' })).toHaveAttribute(
		'aria-pressed',
		'true',
	);

	const mobileNetwork = page.getByRole('button', { name: 'Work offline' });
	await expect(mobileNetwork).toBeVisible();
	await mobileNetwork.click();
	await expect(page.getByRole('button', { name: 'Reconnect' })).toBeVisible();
	await page.getByRole('button', { name: 'Reconnect' }).click();

	const mobileNavigation = page.getByRole('navigation', { name: 'Mobile navigation' });
	await mobileNavigation.getByRole('link', { name: 'Saved' }).click();
	await expect(page).toHaveURL(/\/saved$/);
	await expect(mobileNavigation.getByRole('link', { name: 'Saved' })).toHaveAttribute(
		'aria-current',
		'page',
	);
	await expect(page.getByRole('region', { name: 'Saved posts' }).getByRole('article')).toHaveCount(
		2,
	);

	await page.goto('/profile/rowan');
	await expect(page.getByRole('heading', { name: 'Rowan Ellis' })).toBeVisible();
	await expect(page.getByRole('heading', { name: 'Rowan Ellis has not posted yet' })).toBeVisible();
	await expect(
		page.getByText('This quiet timeline is ready for their first update.'),
	).toBeVisible();
});

test('keyed prepends preserve a survivor and the live composer state', async ({ page }) => {
	await openReadyHome(page);
	const composer = page.getByRole('textbox', { name: 'What would you like to share?' });
	const mayaPost = page.getByRole('article', { name: 'Post by Maya Chen' }).first();
	const survivorBefore = await mayaPost.elementHandle();
	if (survivorBefore === null) throw new Error('expected the seeded Maya post');

	await composer.fill('A draft that must survive a live prepend');
	await expect(composer).toBeFocused();
	await composer.press('Alt+R');

	await expect(page.getByRole('article', { name: 'Post by Lena Ortiz' })).toBeVisible();
	await expect(composer).toHaveValue('A draft that must survive a live prepend');
	await expect(composer).toBeFocused();
	const survivorAfter = await mayaPost.elementHandle();
	if (survivorAfter === null) throw new Error('expected the Maya post after prepend');
	const sameNode = await page.evaluate(
		([before, after]) => before === after,
		[survivorBefore, survivorAfter],
	);
	expect(sameNode).toBe(true);

	await composer.press('ControlOrMeta+Enter');
	const published = page.getByRole('article', { name: 'Post by Avery Stone' }).first();
	await expect(published).toContainText('A draft that must survive a live prepend');
	await expect(published).toContainText('Sending…');
	await expect(composer).toHaveValue('');
	await expect(composer).toBeFocused();
	await expect(published).toContainText('Published');
});

test('offline posts and concurrent likes all remain retryable after reconnecting', async ({
	page,
}) => {
	await page.clock.install();
	await openReadyHome(page);
	const network = page.getByRole('button', { name: 'Work offline' });
	const composer = page.getByRole('textbox', { name: 'What would you like to share?' });
	const firstDraft = 'Keep this retryable when the network drops';
	const secondDraft = 'Preserve this second failed draft independently';
	const optimisticPosts = page.getByRole('article', { name: 'Post by Avery Stone' });
	const firstPost = optimisticPosts.filter({ hasText: firstDraft });
	const secondPost = optimisticPosts.filter({ hasText: secondDraft });
	const firstFailure = page
		.getByRole('alert')
		.filter({ hasText: `Post rolled back: “${firstDraft}”` });
	const secondFailure = page
		.getByRole('alert')
		.filter({ hasText: `Post rolled back: “${secondDraft}”` });
	const mayaReaction = reaction(page, 'Maya Chen');
	const kaiReaction = reaction(page, 'Kai Bell');
	const mayaFailure = page.getByRole('alert').filter({ hasText: 'Maya Chen reaction rolled back' });
	const kaiFailure = page.getByRole('alert').filter({ hasText: 'Kai Bell reaction rolled back' });

	// The demo service answers a post after 360 ms, a Kai reaction after 170 ms,
	// and a Maya reaction after 440 ms: a rollback while offline, otherwise an
	// acknowledgement. The paused clock delivers each answer only when the test
	// advances it, so a slow runner cannot skip a pending state.
	const browserNow = await page.evaluate(() => Date.now());
	await page.clock.pauseAt(browserNow + 1_000);
	try {
		await network.click();
		await expect(page.getByText('You’re offline.')).toBeVisible();
		// t=0: the first post, rolled back at t=360.
		await composer.fill(firstDraft);
		await composer.press('ControlOrMeta+Enter');
		// t=100: the second post, rolled back at t=460.
		await page.clock.runFor(100);
		await composer.fill(secondDraft);
		await composer.press('ControlOrMeta+Enter');
		await expect(firstPost).toContainText('Sending…');
		await expect(secondPost).toContainText('Sending…');

		// The first rollback leaves the second post pending.
		await page.clock.runFor(260);
		await expect(firstFailure).toBeVisible();
		await expect(firstPost).toHaveCount(0);
		await expect(secondPost).toContainText('Sending…');

		await page.clock.runFor(100);
		await expect(firstFailure).toBeVisible();
		await expect(secondFailure).toBeVisible();
		await expect(firstPost).toHaveCount(0);
		await expect(secondPost).toHaveCount(0);
		const firstRetry = firstFailure.getByRole('button', {
			name: `Retry Post rolled back: “${firstDraft}”`,
		});
		const secondRetry = secondFailure.getByRole('button', {
			name: `Retry Post rolled back: “${secondDraft}”`,
		});
		await expect(firstRetry).toBeVisible();
		await expect(secondRetry).toBeVisible();
		await page.getByRole('button', { name: 'Reconnect' }).click();
		await firstRetry.click();
		await secondRetry.click();
		await expect(firstPost).toContainText('Sending…');
		await expect(secondPost).toContainText('Sending…');
		await page.clock.runFor(360);
		await expect(firstPost).toContainText('Published');
		await expect(secondPost).toContainText('Published');

		await page.getByRole('button', { name: 'Work offline' }).click();
		await expect(mayaReaction).toContainText('84');
		await mayaReaction.click();
		await kaiReaction.click();
		await expect(mayaReaction).toHaveAttribute('aria-pressed', 'true');
		await expect(kaiReaction).toHaveAttribute('aria-pressed', 'true');
		await expect(mayaReaction).toContainText('85');
		await expect(kaiReaction).toContainText('62');

		// Kai's rollback leaves Maya's earlier reaction pending.
		await page.clock.runFor(170);
		await expect(kaiFailure).toBeVisible();
		await expect(kaiReaction).toHaveAttribute('aria-pressed', 'false');
		await expect(mayaReaction).toHaveAttribute('aria-busy', 'true');
		await expect(mayaReaction).toContainText('85');

		await page.clock.runFor(270);
		await expect(mayaFailure).toBeVisible();
		await expect(kaiFailure).toBeVisible();
		await expect(mayaReaction).toHaveAttribute('aria-pressed', 'false');
		await expect(kaiReaction).toHaveAttribute('aria-pressed', 'false');
		await expect(mayaReaction).toContainText('84');
		await expect(kaiReaction).toContainText('61');
		await page.getByRole('button', { name: 'Reconnect' }).click();
		await mayaFailure.getByRole('button', { name: 'Retry Maya Chen reaction rolled back' }).click();
		await kaiFailure.getByRole('button', { name: 'Retry Kai Bell reaction rolled back' }).click();
		await expect(mayaReaction).toHaveAttribute('aria-busy', 'true');
		await expect(kaiReaction).toHaveAttribute('aria-busy', 'true');
		await page.clock.runFor(440);
		await expect(mayaReaction).toHaveAttribute('aria-busy', 'false');
		await expect(kaiReaction).toHaveAttribute('aria-busy', 'false');
		await expect(mayaReaction).toHaveAttribute('aria-pressed', 'true');
		await expect(kaiReaction).toHaveAttribute('aria-pressed', 'true');
		await expect(mayaReaction).toContainText('85');
		await expect(kaiReaction).toContainText('62');

		// A newer explicit reaction supersedes its old failure. The stale Retry must
		// disappear rather than toggling a later successful result back again.
		await page.getByRole('button', { name: 'Work offline' }).click();
		await mayaReaction.click();
		await expect(mayaReaction).toHaveAttribute('aria-busy', 'true');
		await expect(mayaReaction).toHaveAttribute('aria-pressed', 'false');
		await page.clock.runFor(440);
		const staleMayaFailure = page
			.getByRole('alert')
			.filter({ hasText: 'Maya Chen reaction rolled back' });
		await expect(staleMayaFailure).toBeVisible();
		await expect(mayaReaction).toHaveAttribute('aria-pressed', 'true');
		await page.getByRole('button', { name: 'Reconnect' }).click();
		await mayaReaction.click();
		// The new reaction removes the stale Retry before its own acknowledgement.
		await expect(staleMayaFailure).toBeHidden();
		await expect(mayaReaction).toHaveAttribute('aria-busy', 'true');
		await page.clock.runFor(440);
		await expect(mayaReaction).toHaveAttribute('aria-busy', 'false');
	} finally {
		await page.clock.resume();
	}
	await expect(mayaReaction).toHaveAttribute('aria-pressed', 'false');
	await expect(mayaReaction).toContainText('84');
});

test('rapid optimistic likes settle when acknowledgements arrive out of order', async ({
	page,
}) => {
	await page.clock.install();
	await page.setViewportSize({ width: 800, height: 900 });
	await openReadyHome(page);
	const primary = page.getByRole('navigation', { name: 'Primary navigation' });
	await expect(primary.getByRole('link', { name: 'Home' })).toBeVisible();
	await expect(primary.getByRole('link', { name: 'Saved' })).toBeVisible();
	await expect(primary.getByRole('link', { name: 'Profile' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Work offline' })).toBeVisible();
	const mayaReaction = reaction(page, 'Maya Chen');
	const kaiReaction = reaction(page, 'Kai Bell');

	// The demo service acknowledges a Kai reaction after 170 ms and a Maya
	// reaction after 440 ms. The paused clock delivers each acknowledgement only
	// when the test advances it, so a slow runner cannot skip a pending state.
	const browserNow = await page.evaluate(() => Date.now());
	await page.clock.pauseAt(browserNow + 1_000);
	try {
		// t=0: like Maya, acknowledged at t=440.
		await mayaReaction.click();
		// t=50: like Kai, acknowledged at t=220.
		await page.clock.runFor(50);
		await kaiReaction.click();
		// t=100: unlike Maya, superseding the like; acknowledged at t=540.
		await page.clock.runFor(50);
		await mayaReaction.click();
		await expect(mayaReaction).toHaveAttribute('aria-busy', 'true');
		await expect(kaiReaction).toHaveAttribute('aria-busy', 'true');
		await expect(mayaReaction).toHaveAttribute('aria-pressed', 'false');
		await expect(kaiReaction).toHaveAttribute('aria-pressed', 'true');
		await expect(mayaReaction).toContainText('84');
		await expect(kaiReaction).toContainText('62');

		// Kai's acknowledgement overtakes Maya's earlier, still pending request.
		await page.clock.runFor(120);
		await expect(kaiReaction).toHaveAttribute('aria-busy', 'false');
		await expect(mayaReaction).toHaveAttribute('aria-busy', 'true');

		// The acknowledgement of Maya's superseded like must not settle her unlike.
		await page.clock.runFor(220);
		await expect(mayaReaction).toHaveAttribute('aria-busy', 'true');

		await page.clock.runFor(100);
		await expect(mayaReaction).toHaveAttribute('aria-busy', 'false');
	} finally {
		await page.clock.resume();
	}
	await expect(mayaReaction).toHaveAttribute('aria-pressed', 'false');
	await expect(mayaReaction).toContainText('84');
	await expect(kaiReaction).toHaveAttribute('aria-pressed', 'true');
	await expect(kaiReaction).toContainText('62');
});

test('retains an optimistic publish across initial load failure and seed recovery', async ({
	page,
}) => {
	const composer = page.getByRole('textbox', { name: 'What would you like to share?' });
	const earlyPost = page.getByRole('article', { name: 'Post by Avery Stone' }).first();
	// The post body itself contains "Published", so match the status label exactly.
	const earlyPostPublished = earlyPost.getByText('Published', { exact: true });
	const failure = page.getByRole('alert').filter({ hasText: 'We couldn’t load the timeline' });
	const seededPost = page.getByRole('article', { name: 'Post by Maya Chen' }).first();

	// The demo service fails the first load 600 ms after the app mounts, answers a
	// retried load after another 600 ms, and acknowledges a publish after 360 ms.
	// Pausing the clock before navigation keeps the first load pending, and with
	// it the composer, until the test advances past each answer.
	await page.clock.install();
	const browserNow = await page.evaluate(() => Date.now());
	await page.clock.pauseAt(browserNow + 1_000);
	try {
		await page.goto('/?fault=initial-load');
		await expect(page.getByRole('status', { name: 'Loading timeline' })).toBeVisible();
		await composer.fill('Published before the seed arrived');
		await composer.press('ControlOrMeta+Enter');
		await expect(earlyPost).toContainText('Published before the seed arrived');
		await expect(earlyPost).toContainText('Sending…');

		// The publish is acknowledged while the first load is still pending.
		await page.clock.runFor(360);
		await expect(earlyPostPublished).toBeVisible();
		await expect(failure).toHaveCount(0);

		await page.clock.runFor(240);
		await expect(failure).toBeVisible();
		await expect(page).toHaveURL(/\?fault=initial-load$/);

		await failure.getByRole('button', { name: 'Try again' }).click();
		// The retried load is pending, and the early post is already back.
		await expect(earlyPost).toContainText('Published before the seed arrived');
		await expect(earlyPostPublished).toBeVisible();
		await expect(seededPost).toHaveCount(0);

		await page.clock.runFor(600);
		await expect(seededPost).toBeVisible();
	} finally {
		await page.clock.resume();
	}
	// The seed lands behind the post published before it arrived.
	await expect(
		page.getByRole('region', { name: 'Timeline posts' }).getByRole('article').first(),
	).toContainText('Published before the seed arrived');
	await expect(earlyPost).toContainText('Published before the seed arrived');
	await expect(page).toHaveURL(/\?fault=initial-load$/);
});
