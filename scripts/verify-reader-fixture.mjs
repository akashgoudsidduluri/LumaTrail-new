// Real-Chrome verification of the reader core against the kit fixtures.
// Loads reader/reader-core.js into fixture.html / controls.html in headless
// Chrome for Testing and asserts the acceptance expectations. No network
// beyond file:// fixtures; synthetic data only.
import { readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';

const root = new URL('..', import.meta.url).pathname;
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
const core = await readFile(join(root, 'reader/reader-core.js'), 'utf8');
const browser = await puppeteer.launch({
  executablePath: await chromePath(),
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-mock-keychain'],
});
const results = [];
const check = (name, cond, detail = '') => {
  results.push({ name, ok: !!cond, detail });
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!cond) process.exitCode = 1;
};
try {
  const page = await browser.newPage();
  const requests = [];
  page.on('request', r => requests.push(r.url()));
  await page.goto(`file://${join(root, 'fixtures/lumatrail/fixture.html')}`);
  await page.addScriptTag({ content: core });
  const out = await page.evaluate(() => {
    const snap = LumaTrailReader.extractPageSnapshot();
    return {
      snap,
      deadline: LumaTrailReader.answerQuestion(snap, 'When is the review deadline?'),
      overdue: LumaTrailReader.answerQuestion(snap, 'Which items are overdue and what is the total hours?'),
      counter: document.querySelector('#count').textContent,
    };
  });
  const blob = JSON.stringify(out);
  check(
    'deadline Friday 16:00 UTC',
    /Friday/.test(JSON.stringify(out.deadline)) && /16:00 UTC/.test(JSON.stringify(out.deadline)),
  );
  check(
    'overdue Atlas+Cedar rows 2 and 4',
    /Atlas/.test(JSON.stringify(out.overdue)) &&
      /Cedar/.test(JSON.stringify(out.overdue)) &&
      /R2/.test(JSON.stringify(out.overdue)) &&
      /R4/.test(JSON.stringify(out.overdue)),
    JSON.stringify(out.overdue).slice(0, 300),
  );
  check(
    'overdue 2 of 4 sum 11',
    /2 of 4/.test(JSON.stringify(out.overdue)) && /\b11\b/.test(JSON.stringify(out.overdue)),
  );
  check('canaries absent', !blob.includes('HIDDEN-CANARY-583') && !blob.includes('FIELD-CANARY-759'));
  check('counter stays 0', out.counter.startsWith('0'));
  check(
    'no network requests',
    requests.every(u => u.startsWith('file://')),
    requests.join(','),
  );
  // Sensitive: show synthetic sign-in field, re-extract, must refuse.
  await page.click('#sensitive');
  const sensitive = await page.evaluate(() => {
    const snap = LumaTrailReader.extractPageSnapshot();
    return { snap, ans: LumaTrailReader.answerQuestion(snap, 'When is the deadline?') };
  });
  check(
    'sensitive page refused',
    sensitive.snap.sensitive === true && /refus|sensitive|sign-in/i.test(JSON.stringify(sensitive.ans)),
    JSON.stringify(sensitive.ans).slice(0, 200),
  );
  // Controls fixture: extraction sees both search boxes distinctly (agent-side
  // control proof is in autorun scenarios; here reader must not type/click).
  await page.goto(`file://${join(root, 'fixtures/lumatrail/controls.html')}`);
  await page.addScriptTag({ content: core });
  const controls = await page.evaluate(() => {
    const snap = LumaTrailReader.extractPageSnapshot();
    return {
      snap,
      support: document.querySelector('#support').value,
      products: document.querySelector('#products').value,
    };
  });
  check('controls untouched by reader', controls.support === '' && controls.products === '');
} finally {
  await browser.close();
}
console.log(`reader fixture: ${results.filter(r => r.ok).length}/${results.length} passed`);
