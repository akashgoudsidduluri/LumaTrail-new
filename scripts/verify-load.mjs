// Loads both production builds unpacked in headless Chrome for Testing and
// confirms each extension's service worker starts (manifest loads).
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';

const root = new URL('..', import.meta.url).pathname;
async function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const base = join(homedir(), '.cache/puppeteer/chrome');
  const dir = (await readdir(base)).find(d => d.startsWith('linux-'));
  return join(base, dir, 'chrome-linux64/chrome');
}
for (const name of ['dist', 'dist-reader']) {
  const ext = join(root, name);
  const browser = await puppeteer.launch({
    executablePath: await chromePath(),
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--use-mock-keychain',
      `--load-extension=${ext}`,
      `--disable-extensions-except=${ext}`,
    ],
  });
  await new Promise(r => setTimeout(r, 3000));
  const workers = browser
    .targets()
    .filter(t => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'));
  console.log(`${name}: service workers ${workers.length} ${workers.map(t => t.url()).join(' ')}`);
  if (!workers.length) process.exitCode = 1;
  await browser.close();
}
