import { defineConfig, devices } from '@playwright/test';

const specDir = process.env.JT_SPEC_DIR;

if (!specDir) {
    throw new Error('JT_SPEC_DIR is not set; run through ~/.claude/jira-team/scripts/run-browser.sh');
}

const outDir = process.env.JT_OUT_DIR || specDir;
const baseURL = process.env.JT_BASE_URL;

export default defineConfig({
    testDir: specDir,
    testMatch: '**/*.spec.ts',
    outputDir: `${outDir}/test-results`,
    timeout: 90_000,
    expect: { timeout: 15_000 },
    workers: 2,
    retries: 1,
    reporter: [
        ['list'],
        ['json', { outputFile: `${outDir}/results.json` }],
        ['html', { outputFolder: `${outDir}/report`, open: 'never' }]
    ],
    globalSetup: './global-setup.ts',
    use: {
        baseURL,
        ignoreHTTPSErrors: true,
        screenshot: 'on',
        trace: process.env.JT_TRACE === 'on' ? 'on' : 'retain-on-failure',
        video: 'retain-on-failure',
        navigationTimeout: 60_000,
        launchOptions: { slowMo: Number(process.env.JT_SLOWMO || 0) }
    },
    projects: [
        { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 900 } } },
        { name: 'mobile', use: { ...devices['Pixel 7'] } }
    ]
});
