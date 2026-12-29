// Installed standalone reader (dist-reader) session invalidation in real
// Chrome for Testing (B10): read + answer on page A, then tab-switch,
// navigation and End must each drop/refuse the answer and clear the
// typed question (.30.10). Summarize/copy/save must also re-check the
// live session nonce like ask: with the stored session removed but no
// invalidation message delivered, each must drop page A instead of
// summarizing, copying or saving it.
//
// Staging disclosure (headless): the toolbar action is triggered for real
// (puppeteer triggerExtensionAction, the real activeTab grant + session
// start), but headless Chrome does not count it as the user gesture
// sidePanel.open needs, so the same sidepanel.html document is opened in a
// background tab (active:false, so opening it does not itself switch tabs)
// and driven over CDP. Tab switch, navigation, End, session storage and the
// panel's own invalidation logic are the installed extension's real code.
// The final screenshot brings the panel document to front only after the
// session has already ended. Synthetic local fixtures only.
import { createServer } from 'node:http';
import { readFile, readdir, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';

const root = new URL('..', import.meta.url).pathname;
const shotPath =
  process.argv[2] ?? join(homedir(), 'workspace/your_files/lumatrail-separate/screenshots/reader-invalidation.png');
await mkdir(join(shotPath, '..'), { recursive: true });

const fixture = await readFile(join(root, 'fixtures/lumatrail/fixture.html'), 'utf8');
const other = '<!doctype html><title>Other page</title><h1>Other page</h1><p>Nothing to read here.</p>';
const server = createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  if (req.url === '/fixture.html') res.end(fixture);
  else if (req.url === '/other.html') res.end(other);
  else {
    res.statusCode = 404;
    res.end();
  }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const pageA = `http://127.0.0.1:${port}/fixture.html`;
const pageB = `http://127.0.0.1:${port}/other.html`;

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
  throw new Error('Chrome for Testing not found; run pnpm install-chrome or set CHROME_PATH');
}

const results = [];
const check = (name, cond, detail = '') => {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!cond) process.exitCode = 1;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: await chromePath(),
  headless: true,
  enableExtensions: [join(root, 'dist-reader')],
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-mock-keychain', '--window-size=1280,900'],
});
try {
  const page = await browser.newPage();
  await page.goto(pageA, { waitUntil: 'load' });
  const ext = [...(await browser.extensions()).values()][0];
  if (!ext) throw new Error('reader extension not loaded');

  const swTarget = () => browser.targets().find(t => t.type() === 'service_worker');
  const swEval = async expression => {
    const cdp = await swTarget().createCDPSession();
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (exceptionDetails) throw new Error(JSON.stringify(exceptionDetails).slice(0, 400));
    return result.value;
  };
  const sessionStored = () => swEval(`chrome.storage.session.get(null).then(s => JSON.stringify(s))`);

  // Real toolbar-action trigger on page A: starts the session + activeTab grant.
  await page.bringToFront();
  await page.triggerExtensionAction(ext);
  await sleep(800);
  check('session started by toolbar action', /lumatrailReaderSession/.test(await sessionStored()));

  // Open the sidepanel document in a background tab (see staging disclosure).
  let panelTarget = browser.targets().find(t => t.url().includes('sidepanel.html')) ?? null;
  if (!panelTarget) {
    await swEval(
      `chrome.tabs.create({ url: chrome.runtime.getURL('/sidepanel.html'), active: false }).then(t => t.id)`,
    );
    for (let i = 0; i < 20 && !panelTarget; i++) {
      panelTarget = browser.targets().find(t => t.url().includes('sidepanel.html')) ?? null;
      if (!panelTarget) await sleep(300);
    }
  }
  if (!panelTarget) throw new Error('side panel target did not appear');
  console.log('staging: sidepanel.html driven in a background tab (headless gesture limit); session/grant are real');
  const panelCdp = await panelTarget.createCDPSession();
  await panelCdp.send('Page.enable');
  await panelCdp.send('Runtime.enable');
  const panelEval = async expression => {
    const { result, exceptionDetails } = await panelCdp.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (exceptionDetails) throw new Error(JSON.stringify(exceptionDetails).slice(0, 400));
    return result.value;
  };
  const panelState = () =>
    panelEval(`({
      status: document.querySelector('#status')?.textContent ?? '',
      answer: document.querySelector('#answer')?.textContent ?? '',
      answerHidden: document.querySelector('#answer-wrap')?.hidden ?? true,
      question: document.querySelector('#question')?.value ?? '',
    })`);
  const waitPanel = async (pred, what) => {
    for (let i = 0; i < 40; i++) {
      const state = await panelState();
      if (pred(state)) return state;
      await sleep(200);
    }
    throw new Error(`timed out: ${what}; state=${JSON.stringify(await panelState())}`);
  };
  // Wait for the panel document's script to be live before first use.
  for (let i = 0; i < 40; i++) {
    if (await panelEval(`!!document.querySelector('#read') && typeof LumaTrailReader !== 'undefined'`)) break;
    await sleep(200);
  }
  await sleep(500);
  const readAndAsk = async () => {
    await panelEval(`document.querySelector('#read').click()`);
    await waitPanel(s => s.status.includes('Ask a question'), 'page read');
    await panelEval(
      `(() => { const q = document.querySelector('#question');
         q.value = 'Which items are overdue and what is the total hours?';
         q.dispatchEvent(new Event('input', { bubbles: true }));
         document.querySelector('#ask').click(); })()`,
    );
    return waitPanel(s => !s.answerHidden && /Atlas/.test(s.answer), 'answer shown');
  };
  const askAgain = async () => {
    await panelEval(`document.querySelector('#ask').click()`);
    await sleep(500);
    return panelState();
  };
  const regrant = async () => {
    await page.bringToFront();
    await page.triggerExtensionAction(ext);
    await sleep(800);
  };

  // 1. Answer on page A, then switch to another tab: dropped/refused.
  const answered = await readAndAsk();
  check(
    'answers on page A',
    /Atlas/.test(answered.answer) && /Cedar/.test(answered.answer),
    answered.answer.slice(0, 120),
  );
  check('canaries absent from answer', !/CANARY/.test(JSON.stringify(answered)));
  const tabB = await browser.newPage();
  await tabB.goto(pageB, { waitUntil: 'load' });
  await tabB.bringToFront();
  await sleep(800);
  let state = await askAgain();
  check(
    'tab switch drops the answer and clears the question',
    state.answerHidden &&
      state.answer === '' &&
      state.question === '' &&
      /Session ended|Nothing read/.test(state.status),
    state.status,
  );
  check('tab switch clears stored session', !/lumatrailReaderSession/.test(await sessionStored()));

  // 2. Re-grant + read again, then navigate the granted tab: dropped/refused.
  await regrant();
  await readAndAsk();
  await page.goto(pageB, { waitUntil: 'load' });
  await sleep(800);
  state = await askAgain();
  check(
    'navigation drops the answer',
    state.answerHidden && state.answer === '' && /Session ended|Nothing read/.test(state.status),
    state.status,
  );
  check('navigation clears stored session', !/lumatrailReaderSession/.test(await sessionStored()));

  // 3. Back on page A, re-grant + read, then End: dropped/refused.
  await page.goto(pageA, { waitUntil: 'load' });
  await regrant();
  await readAndAsk();
  await panelEval(`document.querySelector('#end').click()`);
  await sleep(500);
  // Screenshot the ended state before asking again overwrites the status line.
  const panelPage = (await browser.pages()).find(p => p.url().includes('sidepanel.html'));
  if (!panelPage) throw new Error('panel page not found for screenshot');
  await panelPage.setViewport({ width: 560, height: 900 });
  await panelPage.bringToFront();
  await sleep(400);
  await panelPage.screenshot({ path: shotPath });
  console.log('screenshot:', shotPath);
  state = await askAgain();
  check(
    'End drops the answer and clears the question',
    state.answerHidden &&
      state.answer === '' &&
      state.question === '' &&
      /Session ended|Nothing read/.test(state.status),
    state.status,
  );
  check('End clears stored session', !/lumatrailReaderSession/.test(await sessionStored()));

  // 4-6. Missed-invalidation recheck (.30.10): remove the stored
  // session directly, so no 'lumatrail-reader-invalidated' message
  // reaches the panel and it still holds A's snapshot, answer and
  // question. Summarize, copy and save must each re-check the live
  // session nonce (like ask) and drop A instead of acting on it.
  const dropStoredSessionOnly = async () => {
    await swEval(`chrome.storage.session.remove('lumatrailReaderSession')`);
    const held = await panelState();
    if (held.answerHidden || held.question === '')
      throw new Error(`panel did not hold A before recheck: ${JSON.stringify(held)}`);
  };
  for (const [label, selector] of [
    ['summarize', '#summarize'],
    ['copy', '#copy'],
    ['save', '#save'],
  ]) {
    await page.goto(pageA, { waitUntil: 'load' });
    await regrant();
    await readAndAsk();
    await dropStoredSessionOnly();
    await panelEval(`document.querySelector('${selector}').click()`);
    state = await waitPanel(s => s.answerHidden && s.answer === '' && s.question === '', `${label} recheck drops A`);
    check(`${label} rechecks the session nonce and drops A`, /Session ended/.test(state.status), state.status);
  }
} finally {
  await browser.close().catch(() => undefined);
  server.close();
}
console.log(`reader invalidation: ${results.filter(r => r.ok).length}/${results.length} passed`);
