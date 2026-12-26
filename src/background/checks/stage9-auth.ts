// Auth check (synthetic): recovery-key wrap round-trip, Google sign-in
// URL scope/PKCE, saved-login password never in options DOM (dots only,
// masked username, no reveal/copy). Server-side Google/magic/session
// behaviour is covered by server/test.mjs with a fake Google.
import { defineCheck } from './registry';
import { sleep, waitForLoad } from './helpers';
import {
  buildGoogleSignInUrl,
  generateRecoveryKey,
  unwrapSyncPassphrase,
  wrapSyncPassphrase,
} from '@src/lumatrail/auth';
import { createVault, eraseVault } from '@src/store/vault';
import { addLogin } from '@src/store/vault-logins';

const CANARY = 'stage9-login-canary-7c1';

defineCheck({
  name: 'stage9-auth',
  title: 'Auth: recovery wrap, Google URL, login password absent from options DOM',
  description:
    'Recovery key wraps/unwraps sync passphrase, wrong key fails; Google URL is openid+PKCE; ' +
    'options page shows masked username + dots and never the saved password text.',
  async run() {
    const report: Record<string, boolean> = {};
    const key = generateRecoveryKey();
    const wrap = await wrapSyncPassphrase('synthetic-sync-passphrase', key);
    report.wrapHidesPassphrase = !JSON.stringify(wrap).includes('synthetic-sync-passphrase');
    report.unwrapRoundTrip = (await unwrapSyncPassphrase(wrap, key)) === 'synthetic-sync-passphrase';
    let wrongFailed = false;
    try {
      await unwrapSyncPassphrase(wrap, generateRecoveryKey());
    } catch {
      wrongFailed = true;
    }
    report.wrongKeyFails = wrongFailed;
    const url = new URL(
      buildGoogleSignInUrl({
        clientId: '123-abc.apps.googleusercontent.com',
        redirectUri: 'https://ext.chromiumapp.org/',
        state: 'st',
        codeChallenge: 'ch',
      }),
    );
    report.googleUrl =
      url.searchParams.get('scope') === 'openid email profile' &&
      url.searchParams.get('code_challenge_method') === 'S256';

    await eraseVault().catch(() => undefined);
    await createVault('stage9-vault-passphrase');
    await addLogin({
      origin: 'https://example.test',
      username: 'synthetic-user@example.test',
      password: CANARY,
      permission: 'ask',
    });
    const tab = await chrome.tabs.create({ url: chrome.runtime.getURL('/options.html#memory'), active: true });
    try {
      await waitForLoad(tab.id!);
      await sleep(1500);
      // Own extension pages cannot be scripted; read the DOM via debugger.
      await chrome.debugger.attach({ tabId: tab.id! }, '1.3');
      let dom = '';
      let r: { result?: { value?: string } } = {};
      try {
        r = (await chrome.debugger.sendCommand({ tabId: tab.id! }, 'Runtime.evaluate', {
          expression:
            'document.body.innerText + String.fromCharCode(10) + document.body.innerHTML + String.fromCharCode(10) + "CONTROLS:" + [...document.querySelectorAll("button,a,[role=button]")].map(e => e.innerText || e.getAttribute("aria-label") || "").join("|")',
          returnByValue: true,
        })) as { result?: { value?: string } };
        dom = String(r.result?.value ?? '');
      } finally {
        await chrome.debugger.detach({ tabId: tab.id! }).catch(() => undefined);
      }
      report.optionsDomRead = dom.length > 0;
      report.passwordAbsentFromOptionsDom = !dom.includes(CANARY);
      report.usernameAbsentFromOptionsDom = !dom.includes('synthetic-user@example.test');
      // Interactive controls only (.28 D): explanatory copy may say
      // "no reveal"; a reveal/copy/show-password control must not exist.
      const controls = dom.split('CONTROLS:')[1] ?? '';
      report.noRevealOrCopy = controls.length > 0 && !/reveal|copy password|show password/i.test(controls);
    } finally {
      await chrome.tabs.remove(tab.id!).catch(() => undefined);
      await eraseVault().catch(() => undefined);
    }
    const failed = Object.entries(report).filter(([, v]) => !v);
    if (failed.length) throw new Error(JSON.stringify(report));
    return report;
  },
});
