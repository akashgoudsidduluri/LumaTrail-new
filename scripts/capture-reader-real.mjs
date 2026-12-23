// Capture the standalone LumaTrail Reader answering on a REAL page
// (Wikipedia Alan Turing): load dist-reader in disposable Chrome for Testing,
// trigger its toolbar action on the article tab (real activeTab grant), read
// the page locally, ask when Turing was born/died, screenshot panel + page.
// Reader has no provider and connect-src 'none'; we also observe network
// requests from the panel/service-worker targets and the page after load.
// Optional egress proxy via LT_CHROME_PROXY / LT_CHROME_SPKI (VM egress).
import { readdir, mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';

const root = new URL('..', import.meta.url).pathname;
const outDir = process.argv[2] ?? join(homedir(), 'workspace/your_files/lumatrail/screenshots-real');
await mkdir(outDir, { recursive: true });
const URL_TO_READ = 'https://en.wikipedia.org/wiki/Alan_Turing';
const QUESTION = process.env.LT_READER_QUESTION ?? 'When did Alan Turing die?';
const started = Date.now();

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
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--use-mock-keychain',
    '--window-size=1280,900',
    ...(process.env.LT_CHROME_PROXY
      ? [`--proxy-server=${process.env.LT_CHROME_PROXY}`, '--proxy-bypass-list=localhost;127.0.0.1']
      : []),
    ...(process.env.LT_CHROME_SPKI ? [`--ignore-certificate-errors-spki-list=${process.env.LT_CHROME_SPKI}`] : []),
  ],
});
const extRequests = [];
const pageRequestsAfterLoad = [];
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1100, height: 900 });
  await page.goto(URL_TO_READ, { waitUntil: 'load', timeout: 60000 });
  await new Promise(r => setTimeout(r, 2000));
  const pageCheck = await page.evaluate(() => {
    const text = document.body.innerText.replace(/\s+/g, ' ');
    return {
      title: document.title,
      url: location.href,
      hasBorn: text.includes('23 June 1912'),
      hasDied: text.includes('7 June 1954'),
      passwordInputs: document.querySelectorAll('input[type="password"]').length,
    };
  });
  console.log('page check:', JSON.stringify(pageCheck));
  // Observe page requests only from now on (after initial load settled).
  page.on('request', req => pageRequestsAfterLoad.push(`${req.method()} ${req.url().slice(0, 140)}`));

  const extensions = await browser.extensions();
  const ext = [...extensions.values()][0];
  if (!ext) throw new Error('reader extension not loaded');
  await page.bringToFront();
  await page.triggerExtensionAction(ext);
  await new Promise(r => setTimeout(r, 1200));

  let panelTarget = null;
  for (let i = 0; i < 20 && !panelTarget; i++) {
    panelTarget = browser.targets().find(t => t.url().includes('sidepanel.html')) ?? null;
    if (!panelTarget) await new Promise(r => setTimeout(r, 300));
  }
  let stagedBackgroundTab = false;
  if (!panelTarget) {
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
    stagedBackgroundTab = true;
    console.log('opened sidepanel document in background tab for capture (headless staging)');
  }
  // Network observation on extension contexts (panel + service worker).
  for (const t of browser.targets().filter(t => t.url().startsWith('chrome-extension://'))) {
    try {
      const s = await t.createCDPSession();
      await s.send('Network.enable');
      s.on('Network.requestWillBeSent', e => extRequests.push(`${t.type()} ${e.request.method} ${e.request.url}`));
    } catch {
      /* target may not support Network; noted in report */
    }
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
    for (let i = 0; i < 60; i++) {
      if (await evaluate(expression)) return;
      await new Promise(r => setTimeout(r, 250));
    }
    throw new Error(`timed out: ${what}; status=${await evaluate(`document.querySelector('#status')?.textContent`)}`);
  };
  await waitFor(`!!document.querySelector('#read')`, 'read button');
  await evaluate(`document.querySelector('#read').click()`);
  await waitFor(
    `document.querySelector('#status')?.textContent?.includes('Ask a question') || document.querySelector('#status')?.textContent?.toLowerCase().includes('refus')`,
    'page read or refusal',
  );
  const statusAfterRead = await evaluate(`document.querySelector('#status')?.textContent`);
  console.log('status after read:', statusAfterRead);
  await evaluate(
    `(() => { const q = document.querySelector('#question'); q.value = ${JSON.stringify(QUESTION)}; q.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#ask').click(); })()`,
  );
  await waitFor(`!document.querySelector('#answer-wrap')?.hidden`, 'answer shown');
  const answer = await evaluate(`({
    status: document.querySelector('#status')?.textContent,
    answer: document.querySelector('#answer')?.textContent,
    citations: document.querySelector('#citations')?.textContent,
    expiry: document.querySelector('#expiry')?.textContent,
  })`);
  console.log(JSON.stringify(answer, null, 2));
  const panelPage = (await browser.pages()).find(p => p.url().includes('sidepanel.html'));
  if (!panelPage) throw new Error('panel page not found');
  await panelPage.setViewport({ width: 560, height: 900 });
  const swTarget = browser.targets().find(t => t.type() === 'service_worker');
  const swCdp = await swTarget.createCDPSession();
  await swCdp.send('Debugger.enable');
  await swCdp.send('Debugger.pause');
  try {
    await panelPage.bringToFront();
    await new Promise(r => setTimeout(r, 400));
    await panelPage.screenshot({ path: join(outDir, '04-reader-real-panel.png') });
  } finally {
    await swCdp.send('Debugger.resume').catch(() => undefined);
  }
  await page.bringToFront();
  await new Promise(r => setTimeout(r, 500));
  await page.screenshot({ path: join(outDir, '04-reader-real-page.png') });
  console.log(
    JSON.stringify(
      {
        stagedBackgroundTab,
        extensionContextRequests: extRequests,
        pageRequestsAfterLoad,
        durationMs: Date.now() - started,
      },
      null,
      2,
    ),
  );
  console.log('saved reader real screenshots to', outDir);
} finally {
  await browser.close().catch(() => undefined);
}
