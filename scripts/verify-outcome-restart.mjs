// OutcomeJournal exactly-once with a REAL service-worker termination.
// Builds the autorun extension, runs phase 1 (approved sends, lost acks,
// uncertain), kills the extension service worker target via CDP, proves the
// target is gone, wakes a fresh worker (new boot id + new target id) and
// runs phase 2 (restore, duplicate refused, reconcile, effects stay 1).
// Disposable profile, local fixture only. Usage:
//   node scripts/verify-outcome-restart.mjs [screenshot.png]
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { findChrome } from '../fixtures/find-chrome.mjs';
import { autorunEvents, PORT, queueAutorunJob, startServer } from '../fixtures/server.mjs';

const root = resolve(import.meta.dirname, '..');
const outDir = join(root, '.output', 'autorun');
const base = `http://localhost:${PORT}`;
const screenshotPath = process.argv[2];

execFileSync('corepack', ['pnpm', 'exec', 'wxt', 'build'], {
  cwd: root,
  stdio: ['ignore', 'ignore', 'inherit'],
  env: { ...process.env, WXT_AUTORUN_URL: base },
});
const server = await startServer();
const profile = mkdtempSync(join(tmpdir(), 'lt-outcome-'));
const browser = await puppeteer.launch({
  executablePath: findChrome(),
  headless: true,
  userDataDir: profile,
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--use-mock-keychain',
    '--no-first-run',
    `--load-extension=${outDir}`,
    `--disable-extensions-except=${outDir}`,
  ],
});

const waitReport = name =>
  new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${name} report`)), 120_000);
    const onReport = body => {
      const report = body.reports?.find(r => r.name === name);
      if (!report) return;
      clearTimeout(timer);
      autorunEvents.off('report', onReport);
      resolvePromise(report);
    };
    autorunEvents.on('report', onReport);
  });

const swTargets = () =>
  browser.targets().filter(t => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'));

try {
  queueAutorunJob({ checks: [{ name: 'outcome-journal-begin', args: {} }] });
  const phase1 = await waitReport('outcome-journal-begin');
  console.log('phase1', JSON.stringify(phase1));
  if (!phase1.ok) throw new Error(`phase1 failed: ${phase1.error}`);

  const before = swTargets();
  if (!before.length) throw new Error('no service worker target before termination');
  const beforeId = before[0]._targetId;
  const cdp = await browser.target().createCDPSession();
  await cdp.send('Target.closeTarget', { targetId: beforeId });
  for (let i = 0; i < 50 && swTargets().some(t => t._targetId === beforeId); i++) {
    await new Promise(r => setTimeout(r, 200));
  }
  if (swTargets().some(t => t._targetId === beforeId)) throw new Error('service worker target did not terminate');
  console.log(`service worker terminated: target ${beforeId} gone`);

  queueAutorunJob({ checks: [{ name: 'outcome-journal-reconcile', args: {} }] });
  // Wake a fresh worker by opening an extension page.
  const extId = new URL(before[0].url()).host;
  const wake = await browser.newPage();
  await wake
    .goto(`chrome-extension://${extId}/sidepanel.html`, { waitUntil: 'domcontentloaded' })
    .catch(() => undefined);
  const phase2 = await waitReport('outcome-journal-reconcile');
  console.log('phase2', JSON.stringify(phase2));
  if (!phase2.ok) throw new Error(`phase2 failed: ${phase2.error}`);
  const after = swTargets();
  console.log(`service worker restarted: targets ${after.map(t => t._targetId).join(',')}`);
  if (phase1.result.bootId === phase2.result.bootId) throw new Error('boot id unchanged: worker did not restart');
  if (after.some(t => t._targetId === beforeId)) throw new Error('old worker target still present');
  if (screenshotPath) {
    const page = await browser.newPage();
    await page.goto(`${base}/lumatrail-outcome-journal.html`, { waitUntil: 'domcontentloaded' });
    await page.screenshot({ path: screenshotPath });
    console.log(`screenshot: ${screenshotPath}`);
  }
  console.log('OUTCOME-JOURNAL RESTART PROOF PASS');
} finally {
  await browser.close().catch(() => undefined);
  server.close();
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
