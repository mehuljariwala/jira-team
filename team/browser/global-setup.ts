import fs from 'node:fs';
import path from 'node:path';
import { chromium, type FullConfig } from '@playwright/test';

const ACCOUNTS_FILE = path.join(__dirname, 'accounts.json');
const AUTH_DIR = path.join(__dirname, '.auth');
const AUTH_PATH = /\/(login|signin)(\/|\?|$)/;

type Account = { email: string; password: string };

// Adapt these steps to your site's sign-in page.
async function signIn(baseURL: string, name: string, account: Account) {
    const browser = await chromium.launch();
    const context = await browser.newContext({ baseURL, ignoreHTTPSErrors: true });
    const page = await context.newPage();

    try {
        await page.goto('/login', { waitUntil: 'domcontentloaded' });
        await page.getByRole('textbox', { name: /email/i }).first().fill(account.email);
        await page.getByRole('button', { name: /^continue$/i }).first().click();
        await page.locator('input[name="password"]').fill(account.password);
        await page.getByRole('button', { name: /^sign in$/i }).first().click();
        await page.waitForURL(url => !AUTH_PATH.test(url.pathname), { timeout: 30_000 });
        await context.storageState({ path: path.join(AUTH_DIR, `${name}.json`) });
        fs.chmodSync(path.join(AUTH_DIR, `${name}.json`), 0o600);

        return { ok: true };
    } catch (error) {
        await page.screenshot({ path: path.join(AUTH_DIR, `${name}-failed.png`) }).catch(() => {});

        return { ok: false, reason: (error as Error).message.split('\n')[0] };
    } finally {
        await browser.close();
    }
}

export default async function globalSetup(config: FullConfig) {
    fs.mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 });

    const accounts: Record<string, Account> = fs.existsSync(ACCOUNTS_FILE) ? JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8')) : {};
    const baseURL = config.projects[0].use.baseURL as string;
    const status: Record<string, { ok: boolean; reason?: string }> = {};

    for (const [name, account] of Object.entries(accounts)) {
        status[name] = await signIn(baseURL, name, account);
    }

    fs.writeFileSync(path.join(AUTH_DIR, 'status.json'), JSON.stringify(status, null, 2));
}
