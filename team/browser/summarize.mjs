import fs from 'node:fs';

const [resultsFile, outFile] = process.argv.slice(2);
const results = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
const cases = [];

const walk = (suite, parents = []) => {
    const titles = suite.title ? [...parents, suite.title] : parents;

    for (const spec of suite.specs || []) {
        for (const test of spec.tests || []) {
            const last = test.results[test.results.length - 1] || {};
            const attachment = name => (last.attachments || []).find(a => a.name === name)?.path || null;

            cases.push({
                title: spec.title,
                describe: titles.slice(1).join(' > '),
                tags: spec.tags || [],
                project: test.projectName,
                status: test.status,
                outcome: last.status || 'skipped',
                retries: test.results.length - 1,
                skipReason: (test.annotations || []).filter(a => a.type === 'skip').map(a => a.description).join('; ') || null,
                error: last.error ? String(last.error.message || '').replace(/\u001b\[[0-9;]*m/g, '').split('\n').slice(0, 4).join(' ') : null,
                screenshot: attachment('screenshot'),
                trace: attachment('trace'),
                consoleErrors: (last.attachments || []).some(a => a.name === 'console-errors')
            });
        }
    }

    for (const child of suite.suites || []) {
        walk(child, titles);
    }
};

for (const suite of results.suites || []) {
    walk(suite);
}

const count = status => cases.filter(c => c.status === status).length;
const errors = (results.errors || []).map(e => String(e.message || '').split('\n')[0]);
const summary = {
    errors,
    stats: { total: cases.length, passed: count('expected'), failed: count('unexpected'), flaky: count('flaky'), skipped: count('skipped') },
    cases
};

fs.writeFileSync(outFile, JSON.stringify(summary, null, 2));
if (errors.length) {
    console.log(`browser: load errors: ${errors.join(' | ')}`);
}
console.log(`browser: ${summary.stats.passed} passed, ${summary.stats.failed} failed, ${summary.stats.flaky} flaky, ${summary.stats.skipped} skipped of ${summary.stats.total}`);
