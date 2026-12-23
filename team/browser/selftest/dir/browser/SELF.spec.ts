import { test, expect } from '../../../fixtures.ts';

test.describe('flag on', () => {
    test.use({ flags: { myFlag: { isEnabled: true } } });

    test('BC-1 shows the flagged button and tracks the click', { tag: ['@positive', '@REQ-1'] }, async ({ page, analytics }) => {
        await page.goto('/index.html');
        await page.getByRole('button', { name: 'Flag on' }).click();
        await expect.poll(async () => (await analytics.named('selftest click')).length).toBe(1);
    });
});

test('BC-2 keeps the old button with the flag off and tracks nothing', { tag: ['@negative', '@REQ-1'] }, async ({ page, analytics }) => {
    await page.goto('/index.html');
    await expect(page.getByRole('button', { name: 'Flag off' })).toBeVisible();
    expect(await analytics.events()).toHaveLength(0);
});

test.describe('signed in', () => {
    test.use({ account: 'member' });

    test('BC-3 needs an account', { tag: ['@positive', '@REQ-2'] }, async ({ page }) => {
        await page.goto('/index.html');
    });
});

test('BC-4 deliberate failure to check the report', { tag: ['@negative', '@REQ-2'] }, async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop', 'desktop only');
    await page.goto('/index.html');
    await expect(page.getByRole('button', { name: 'Does not exist' })).toBeVisible({ timeout: 2000 });
});
