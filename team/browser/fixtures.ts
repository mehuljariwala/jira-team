import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect } from '@playwright/test';

export type AnalyticsEvent = { name: string; [key: string]: unknown };

type Options = {
    flags: Record<string, unknown>;
    account: string | null;
};

type Fixtures = {
    analytics: {
        events: () => Promise<AnalyticsEvent[]>;
        named: (name: string) => Promise<AnalyticsEvent[]>;
    };
    consoleErrors: string[];
};

const AUTH_DIR = path.join(__dirname, '.auth');

const authStatus = (): Record<string, { ok: boolean; reason?: string }> => {
    const file = path.join(AUTH_DIR, 'status.json');

    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
};

export const test = base.extend<Options & Fixtures>({
    flags: [{}, { option: true }],
    account: [null, { option: true }],

    storageState: async ({ account, storageState }, use, testInfo) => {
        if (!account) {
            await use(storageState);

            return;
        }

        const status = authStatus()[account];

        testInfo.skip(!status?.ok, `sign-in for account "${account}" is not available: ${status?.reason || 'not in accounts.json'}`);
        await use(path.join(AUTH_DIR, `${account}.json`));
    },

    page: async ({ page, flags }, use) => {
        const hooks = fs.readFileSync(path.join(__dirname, 'mcp-init.js'), 'utf8');

        await page.addInitScript(`try { localStorage.setItem('jtFlags', ${JSON.stringify(JSON.stringify(flags))}); } catch {}\n${hooks}`);
        await use(page);
    },

    analytics: async ({ page }, use) => {
        const events = () => page.evaluate(() => (window as unknown as { __jtEvents?: AnalyticsEvent[] }).__jtEvents ?? []);

        await use({
            events,
            named: async name => (await events()).filter(event => event.name === name)
        });
    },

    consoleErrors: [
        async ({ page }, use, testInfo) => {
            const errors: string[] = [];

            page.on('pageerror', error => errors.push(`pageerror: ${error.message}`));
            page.on('console', message => {
                if (message.type() === 'error') {
                    errors.push(`console: ${message.text()}`);
                }
            });
            await use(errors);

            if (errors.length) {
                await testInfo.attach('console-errors', { body: errors.join('\n'), contentType: 'text/plain' });
            }
        },
        { auto: true }
    ]
});

export { expect };
