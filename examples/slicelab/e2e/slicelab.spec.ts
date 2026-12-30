import { expect, test, type Page } from '@playwright/test';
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

test('compares blocking updates, preemptive time-slicing, and paused-work reuse side by side', async ({
	page,
}) => {
	await page.goto('/');
	await expect(page.getByTestId('slicelab-ready')).toBeVisible();
	await expect(page.getByTestId('catalog-rows').locator('li')).toHaveCount(100);

	// Use 40 rows x 2 ms (80 ms total work) for a fast, deterministic 3-mode comparison.
	await page.getByTestId('rows-40').click();
	await page.getByTestId('cost-2').click();
	await expect(page.getByTestId('catalog-rows').locator('li')).toHaveCount(40);

	await page.getByTestId('compare-all-btn').click();
	await expect(page.getByTestId('ledger-row-blocking')).toBeVisible({ timeout: 15_000 });
	await expect(page.getByTestId('ledger-row-preempt')).toBeVisible({ timeout: 15_000 });
	await expect(page.getByTestId('ledger-row-reuse')).toBeVisible({ timeout: 15_000 });
	await expect(page.getByTestId('compare-all-btn')).toBeEnabled({ timeout: 15_000 });

	const parseRow = async (mode: string) => {
		const row = page.getByTestId(`ledger-row-${mode}`);
		const complete = (await row.getAttribute('data-complete')) === 'true';
		const cells = await row.locator('td').allTextContents();
		return {
			complete,
			renders: Number(cells[3]),
			wasted: Number(cells[4]),
			maxFrameGapMs: Number.parseFloat(cells[5]!),
			maxKeyWaitMs: Number.parseFloat(cells[6]!),
		};
	};

	const blocking = await parseRow('blocking');
	const preempt = await parseRow('preempt');
	const reuse = await parseRow('reuse');

	// Blocking stalls the main thread for the full synchronous render (80 ms work),
	// delaying the pre-armed keystroke timer past 50 ms.
	expect(blocking.complete).toBe(true);
	expect(blocking.maxFrameGapMs).toBeGreaterThan(60);
	expect(blocking.maxKeyWaitMs).toBeGreaterThan(50);
	expect(blocking.renders).toBe(40);

	// Preempt-only keeps typing responsive with a complete 6-key run, but restarts paused rows.
	expect(preempt.complete).toBe(true);
	expect(preempt.wasted).toBeGreaterThan(0);
	expect(preempt.renders).toBeGreaterThan(40);

	// Octane time-slicing + work reuse renders every row once (0 wasted) with a complete 6-key run.
	expect(reuse.complete).toBe(true);
	expect(reuse.renders).toBe(40);
	expect(reuse.wasted).toBe(0);
	expect(reuse.maxFrameGapMs).toBeLessThan(blocking.maxFrameGapMs);
	expect(reuse.maxKeyWaitMs).toBeLessThan(blocking.maxKeyWaitMs);
	await expect(page.getByTestId('composer-echo')).toHaveText('octane');
});

test('reuses sliced Suspense hidden-reveal work across urgent typing in the sibling composer', async ({
	page,
}) => {
	await page.goto('/');
	await expect(page.getByTestId('slicelab-ready')).toBeVisible();

	await page.getByTestId('rows-40').click();
	await page.getByTestId('cost-2').click();
	await page.getByTestId('tab-suspense').click();
	await expect(page.getByTestId('suspense-empty')).toBeVisible();

	await page.getByTestId('mode-preempt').click();
	await page.getByTestId('suspense-burst-btn').click();
	const preemptRow = page.getByTestId('ledger-row-preempt');
	await expect(preemptRow).toBeVisible({ timeout: 15_000 });
	await expect(preemptRow).toHaveAttribute('data-complete', 'true');
	const preemptCells = await preemptRow.locator('td').allTextContents();
	expect(preemptCells[0]).toBe('suspense');
	expect(Number(preemptCells[3])).toBeGreaterThan(40);
	expect(Number(preemptCells[4])).toBeGreaterThan(0);

	// Typing once the reveal is idle must bail out MemoSuspenseReportRows (no row re-renders).
	const firstRow = page.getByTestId('suspense-rows').locator('li').first();
	const countBeforeIdleKey = await firstRow.getAttribute('data-render-count');
	expect(Number(countBeforeIdleKey)).toBeGreaterThanOrEqual(1);
	await page.getByTestId('composer-input').fill('octane!');
	await expect(page.getByTestId('composer-echo')).toHaveText('octane!');
	await expect(firstRow).toHaveAttribute('data-render-count', countBeforeIdleKey!);

	await page.getByTestId('mode-reuse').click();
	await page.getByTestId('suspense-burst-btn').click();
	const reuseRow = page.getByTestId('ledger-row-reuse');
	await expect(reuseRow).toBeVisible({ timeout: 15_000 });
	await expect(reuseRow).toHaveAttribute('data-complete', 'true');
	await expect(page.getByTestId('suspense-rows').locator('li')).toHaveCount(40);

	const cells = await reuseRow.locator('td').allTextContents();
	expect(cells[0]).toBe('suspense');
	expect(Number(cells[3])).toBe(40);
	expect(Number(cells[4])).toBe(0);
	await expect(page.getByTestId('composer-echo')).toHaveText('octane');
});

test('catches a mid-slice render fault cleanly via @try/@catch and recovers on reset', async ({
	page,
}) => {
	await page.goto('/');
	await expect(page.getByTestId('slicelab-ready')).toBeVisible();

	await page.getByTestId('rows-40').click();
	await page.getByTestId('cost-2').click();
	await page.getByTestId('mode-reuse').click();
	await page.getByTestId('toggle-fault-btn').click();
	await page.getByTestId('preset-compute').click();

	await expect(page.getByTestId('slice-error-boundary')).toBeVisible({ timeout: 10_000 });
	await expect(page.getByTestId('slice-error-boundary')).toContainText('Telemetry shard fault');
	await expect(page.getByTestId('catalog-rows')).toHaveCount(0);

	await page.getByTestId('recover-fault-btn').click();
	await expect(page.getByTestId('slice-error-boundary')).toHaveCount(0);
	await expect(page.getByTestId('catalog-rows').locator('li')).toHaveCount(40);
});

test('reuses paused work inside the same @for list and slices prepend and reorder transitions', async ({
	page,
}) => {
	await page.goto('/');
	await expect(page.getByTestId('slicelab-ready')).toBeVisible();

	await page.getByTestId('rows-40').click();
	await page.getByTestId('cost-2').click();
	await page.getByTestId('tab-mixed').click();
	await expect(page.getByTestId('mixed-panel')).toBeVisible();
	await expect(page.getByTestId('mixed-rows').locator('li')).toHaveCount(41);

	await page.getByTestId('mixed-compare-all-btn').click();
	await expect(page.getByTestId('ledger-row-blocking')).toBeVisible({ timeout: 15_000 });
	await expect(page.getByTestId('ledger-row-preempt')).toBeVisible({ timeout: 15_000 });
	await expect(page.getByTestId('ledger-row-reuse')).toBeVisible({ timeout: 15_000 });
	await expect(page.getByTestId('mixed-compare-all-btn')).toBeEnabled({ timeout: 15_000 });

	const parseRow = async (mode: string) => {
		const row = page.getByTestId(`ledger-row-${mode}`);
		const complete = (await row.getAttribute('data-complete')) === 'true';
		const cells = await row.locator('td').allTextContents();
		return {
			scenario: cells[0],
			complete,
			renders: Number(cells[3]),
			wasted: Number(cells[4]),
			maxFrameGapMs: Number.parseFloat(cells[5]!),
			maxKeyWaitMs: Number.parseFloat(cells[6]!),
		};
	};

	const blocking = await parseRow('blocking');
	const preempt = await parseRow('preempt');
	const reuse = await parseRow('reuse');

	expect(blocking.scenario).toBe('mixed');
	expect(blocking.complete).toBe(true);
	expect(blocking.maxFrameGapMs).toBeGreaterThan(60);
	expect(blocking.maxKeyWaitMs).toBeGreaterThan(50);
	expect(blocking.renders).toBe(40);

	expect(preempt.scenario).toBe('mixed');
	expect(preempt.complete).toBe(true);
	expect(preempt.wasted).toBeGreaterThan(0);
	expect(preempt.renders).toBeGreaterThan(40);

	expect(reuse.scenario).toBe('mixed');
	expect(reuse.complete).toBe(true);
	expect(reuse.renders).toBe(40);
	expect(reuse.wasted).toBe(0);
	expect(reuse.maxFrameGapMs).toBeLessThan(blocking.maxFrameGapMs);
	expect(reuse.maxKeyWaitMs).toBeLessThan(blocking.maxKeyWaitMs);
	await expect(page.getByTestId('composer-echo')).toHaveText('octane');

	// Exercise O(1) suffix + pure-insert slicing (prepend 6 rows) and O(1) middle-walk + LIS reorder.
	await page.getByTestId('mixed-action-prepend').click();
	await expect(page.getByTestId('mixed-status')).toContainText('idle · prepend', {
		timeout: 10_000,
	});
	await expect(page.getByTestId('mixed-rows').locator('li')).toHaveCount(47);
	await expect(page.getByTestId('mixed-rows').locator('li').first()).toContainText('NEW-006');

	await page.getByTestId('mixed-action-reorder').click();
	await expect(page.getByTestId('mixed-status')).toContainText('idle · reorder', {
		timeout: 10_000,
	});
	await expect(page.getByTestId('mixed-rows').locator('li')).toHaveCount(41);
	await expect(page.getByTestId('mixed-rows').locator('li').nth(1)).toHaveAttribute(
		'data-row-id',
		'39',
	);
	await expect(page.getByTestId('mixed-rows').locator('li').last()).toHaveAttribute(
		'data-row-id',
		'0',
	);
});
