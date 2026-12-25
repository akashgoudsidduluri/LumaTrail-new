// Vault login check (synthetic fixture, scripted model): deny = zero fill,
// approve = extension fills+submits, logout approval = signed out, canary
// password absent from model payload/panel/storage, wrong origin refused,
// locked vault refused. No real credential anywhere.
import { defineCheck } from './registry';
import { sleep, waitForLoad } from './helpers';
import { approveConsentIfShown, panel, scriptReplies, seedFixtureModel, waitForText } from './panel-chat';
import { FIXTURE_ORIGIN } from '../fixtures-config';
import { createVault, eraseVault, lockVault, readVaultRecord, scrubForModel, unlockVault } from '@src/store/vault';
import { addLogin, listLogins, listMaskedLogins } from '@src/store/vault-logins';
import { fillVaultLogin } from '@src/extension/vault-login';

const CANARY = 'vault-login-canary-9f2';
const USER = 'synthetic-user@example.test';

async function fixtureState(tabId: number) {
  const r = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: () => (window as unknown as { __vaultFixture: unknown }).__vaultFixture,
  });
  return r[0]?.result as { submits: number; logouts: number; filledUser: string; filledPassLength: number };
}

async function clickCard(pageId: number, label: string, timeoutMs = 60_000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    await approveConsentIfShown(pageId).catch(() => false);
    const read = await panel(pageId, 'read').catch(() => undefined);
    if (read?.body.split('\n').some(line => line.trim() === label)) {
      await panel(pageId, 'click', { label });
      return true;
    }
    await sleep(200);
  }
  return false;
}

defineCheck({
  name: 'vault-login',
  title: 'Vault logins: deny zero-fill, approve fill+submit, logout, canary absent (fixture)',
  description:
    'Synthetic login in encrypted vault; approval card masked; deny fills nothing; approve submits once; ' +
    'logout verifies signed-out; canary absent from model payload, panel and storage; wrong origin and locked refused.',
  async run() {
    const report: Record<string, boolean> = {};
    await seedFixtureModel();
    await eraseVault().catch(() => undefined);
    await createVault('vault-login-passphrase');
    const masked = await addLogin({ origin: FIXTURE_ORIGIN, username: USER, password: CANARY, permission: 'ask' });
    report.maskedOnly = masked.maskedUsername === 's***@example.test' && !JSON.stringify(masked).includes(CANARY);
    const record = await readVaultRecord();
    report.ciphertextClean =
      !!record && !JSON.stringify(record).includes(CANARY) && !JSON.stringify(record).includes(USER);
    report.scrubbed = !scrubForModel(`x ${CANARY} ${USER} y`).includes(CANARY);

    const page = await chrome.tabs.create({ url: `${FIXTURE_ORIGIN}/lumatrail-vault-login.html`, active: false });
    await waitForLoad(page.id!);
    const view = await chrome.tabs.create({
      url: chrome.runtime.getURL(`/sidepanel.html#tab=${page.id}`),
      active: true,
    });
    await waitForLoad(view.id!);
    await sleep(600);
    const pageId = page.id!;
    try {
      // 1) Deny: card shows masked user, nothing filled.
      await scriptReplies([
        { toolCalls: [{ name: 'vault_login', input: {} }] },
        { toolCalls: [{ name: 'done', input: { outcome: 'partial', summary: 'Login declined, nothing filled.' } }] },
      ]);
      await panel(pageId, 'type-send', { text: 'Sign in with my saved login' });
      report.denyCardClicked = await clickCard(pageId, "Don't sign in");
      await waitForText(pageId, 'Login declined, nothing filled.', 60_000);
      report.denyZeroFill = (await fixtureState(pageId)).submits === 0;

      // 2) Approve: extension fills + submits exactly once.
      await scriptReplies([
        { toolCalls: [{ name: 'vault_login', input: {} }] },
        { toolCalls: [{ name: 'done', input: { outcome: 'success', summary: 'Signed in with saved login.' } }] },
      ]);
      await panel(pageId, 'type-send', { text: 'Sign in now please' });
      report.approveCardClicked = await clickCard(pageId, 'Sign in as s***@example.test');
      await waitForText(pageId, 'Signed in with saved login.', 60_000);
      const afterLogin = await fixtureState(pageId);
      report.filledAndSubmitted =
        afterLogin.submits === 1 && afterLogin.filledUser === USER && afterLogin.filledPassLength === CANARY.length;

      // 3) Logout with approval, verified signed-out.
      await scriptReplies([
        { toolCalls: [{ name: 'vault_logout', input: {} }] },
        { toolCalls: [{ name: 'done', input: { outcome: 'success', summary: 'Signed out again.' } }] },
      ]);
      await panel(pageId, 'type-send', { text: 'Log me out' });
      report.logoutCardClicked = await clickCard(pageId, 'Sign out');
      await waitForText(pageId, 'Signed out again.', 60_000);
      report.loggedOut = (await fixtureState(pageId)).logouts === 1;

      // Canary absent from model payload + panel transcript.
      const requests = JSON.stringify(await (await fetch('http://localhost:8787/__llm/requests')).json());
      report.canaryAbsentFromModel = !requests.includes(CANARY) && !requests.includes(USER);
      const body = (await panel(pageId, 'read')).body;
      report.canaryAbsentFromPanel = !body.includes(CANARY);

      // 4) Wrong origin refused before any fill.
      const login = listLogins()[0];
      const wrong = await fillVaultLogin(pageId, { ...login, origin: 'https://example.com' }, true);
      report.wrongOriginRefused = !wrong.ok && wrong.status === 'origin-mismatch';
      report.noExtraSubmit = (await fixtureState(pageId)).submits === 1;

      // 5) Locked vault: masked list refuses.
      lockVault();
      let lockedRefused = false;
      try {
        listMaskedLogins();
      } catch {
        lockedRefused = true;
      }
      report.lockedRefuses = lockedRefused;
      await unlockVault('vault-login-passphrase');
      report.reunlockLists = listMaskedLogins().length === 1;
    } finally {
      await chrome.tabs.remove(view.id!).catch(() => undefined);
      await chrome.tabs.remove(pageId).catch(() => undefined);
      await eraseVault().catch(() => undefined);
    }
    const failed = Object.entries(report).filter(([, v]) => !v);
    if (failed.length) throw new Error(JSON.stringify(report));
    return report;
  },
});
