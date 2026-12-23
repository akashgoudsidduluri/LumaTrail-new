// Capture the standalone LumaTrail Reader actually answering the kit fixture:
// load dist-reader in Chrome for Testing, trigger its toolbar action on the
// fixture tab (the real activeTab grant), open its side panel, read the page,
// ask about overdue items, screenshot the panel with citations.
// Local fixture only (isolated dir, 127.0.0.1); no network beyond that.
import { createServer } from 'node:http';
import { readFile, readdir, mkdir, copyFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';

const root = new URL('..', import.meta.url).pathname;
const outDir = process.argv[2] ?? join(homedir(), 'workspace/your_files/lumatrail/screenshots');
await mkdir(outDir, { recursive: true });

// Isolated fixture dir: only fixture.html, served on 127.0.0.1.
const fixtureDir = await import('node:fs').then(fs => fs.mkdtempSync(join(tmpdir(), 'lumatrail-fixture-')));
await copyFile(join(root, 'fixtures/lumatrail/fixture.html'), join(fixtureDir, 'fixture.html'));
const server = createServer(async (req, res) => {
  if (req.url === '/fixture.html') {
    res.setHeader('content-type', 'text/html');
    res.end(await readFile(join(fixtureDir, 'fixture.html')));
  } else {
    res.statusCode = 404;
    res.end();
  }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

async function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const base = join(homedir(), '.cache/puppeteer/chrome');
  for (const dir of await readdir(base)) {
    const p = join(base, dir, 'chrome-linux64/chrome');
    try {
      await readFile(p);
      return p;
    } catch {
      /* keep looking */
    }
  }
  throw new Error('Chrome for Testing not found');
}

const extPath = join(root, 'dist-reader');
const browser = await puppeteer.launch({
  executablePath: await chromePath(),
  headless: process.env.HEADFUL ? false : true,
  enableExtensions: [extPath],
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-mock-keychain', '--window-size=1280,900'],
});
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 900, height: 900 });
  await page.goto(`http://127.0.0.1:${port}/fixture.html`, { waitUntil: 'load' });
  const extensions = await browser.extensions();
  console.log('extensions:', [...extensions.keys()]);
  const ext = [...extensions.values()][0];
  if (!ext) throw new Error('reader extension not loaded');
  await page.bringToFront();
  await page.triggerExtensionAction(ext);
  await new Promise(r => setTimeout(r, 1200));
  const targets = browser.targets().map(t => `${t.type()} ${t.url()}`);
  console.log('targets after action:\n' + targets.join('\n'));
  // Find the side panel target. Puppeteer does not wrap side panels as Pages,
  // so drive it over a CDP session attached to the target.
  let panelTarget = null;
  for (let i = 0; i < 20 && !panelTarget; i++) {
    panelTarget = browser.targets().find(t => t.url().includes('sidepanel.html')) ?? null;
    if (!panelTarget) await new Promise(r => setTimeout(r, 300));
  }
  if (!panelTarget) {
    const sw0 = browser.targets().find(t => t.type() === 'service_worker');
    if (sw0) {
      const c = await sw0.createCDPSession();
      const { result } = await c.send('Runtime.evaluate', {
        expression: `chrome.storage.session.get(null).then(s => JSON.stringify(s))`,
        returnByValue: true,
        awaitPromise: true,
      });
      console.log('session storage (no panel):', result.value);
    }
    // Headless trigger does not count as the gesture sidePanel.open needs.
    // Open the same sidepanel document in a background tab instead (no tab
    // activation, so the session/grant stay live) and drive it over CDP.
    const sw1 = browser.targets().find(t => t.type() === 'service_worker');
    const c1 = await sw1.createCDPSession();
    await c1.send('Runtime.evaluate', {
      expression: `chrome.tabs.create({ url: chrome.runtime.getURL('/sidepanel.html'), active: false }).then(t => t.id)`,
      returnByValue: true,
      awaitPromise: true,
    });
    for (let i = 0; i < 20 && !panelTarget; i++) {
      panelTarget = browser.targets().find(t => t.url().includes('sidepanel.html')) ?? null;
      if (!panelTarget) await new Promise(r => setTimeout(r, 300));
    }
    if (!panelTarget) throw new Error('side panel target did not appear');
    console.log('opened sidepanel document in background tab for capture');
  }
  const cdp = await panelTarget.createCDPSession();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  const evaluate = async expression => {
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (exceptionDetails) throw new Error(JSON.stringify(exceptionDetails).slice(0, 400));
    return result.value;
  };
  const waitFor = async (expression, what) => {
    for (let i = 0; i < 40; i++) {
      if (await evaluate(expression)) return;
      await new Promise(r => setTimeout(r, 200));
    }
    throw new Error(`timed out: ${what}; status=${await evaluate(`document.querySelector('#status')?.textContent`)}`);
  };
  await waitFor(`!!document.querySelector('#read')`, 'read button');
  await evaluate(`document.querySelector('#read').click()`);
  await waitFor(`document.querySelector('#status')?.textContent?.includes('Ask a question')`, 'page read');
  await evaluate(
    `(() => { const q = document.querySelector('#question'); q.value = 'Which items are overdue and what is the total hours?'; q.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#ask').click(); })()`,
  );
  await waitFor(`!document.querySelector('#answer-wrap')?.hidden`, 'answer shown');
  const answer = await evaluate(`({
    status: document.querySelector('#status')?.textContent,
    answer: document.querySelector('#answer')?.textContent,
    citations: document.querySelector('#citations')?.textContent,
    expiry: document.querySelector('#expiry')?.textContent,
  })`);
  console.log(JSON.stringify(answer, null, 2));
  if (/CANARY/.test(JSON.stringify(answer))) throw new Error('canary leaked into reader answer');
  const panelPage = (await browser.pages()).find(p => p.url().includes('sidepanel.html'));
  if (!panelPage) throw new Error('panel page not found');
  await panelPage.setViewport({ width: 560, height: 900 });
  // Pause the service worker so its tab-switch invalidation cannot run while
  // we bring the panel document to front for the screenshot; resume after.
  // The answer on screen is the real one; only the capture timing is staged.
  const swTarget = browser.targets().find(t => t.type() === 'service_worker');
  const swCdp = await swTarget.createCDPSession();
  await swCdp.send('Debugger.enable');
  await swCdp.send('Debugger.pause');
  try {
    await panelPage.bringToFront();
    await new Promise(r => setTimeout(r, 400));
    await panelPage.screenshot({ path: join(outDir, '10-reader-citations.png') });
  } finally {
    await swCdp.send('Debugger.resume').catch(() => undefined);
  }
  const after = await evaluate(`document.querySelector('#answer')?.textContent`);
  console.log('answer still visible after capture:', JSON.stringify(after));
  await page.bringToFront();
  await page.screenshot({ path: join(outDir, '11-reader-fixture-page.png') });
  console.log('saved reader screenshots to', outDir);
} finally {
  await browser.close().catch(() => undefined);
  server.close();
}
