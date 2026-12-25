// Stage 3 trust layer check (synthetic secrets only, scripted/local proof):
// vault create/unlock/wrong-pass/lock/erase, provider key move + resolve,
// memory export redaction. Runs in the worker of a disposable profile.
import { defineCheck } from './registry';
import {
  createVault,
  eraseVault,
  lockVault,
  moveProviderKeyToVault,
  readVaultRecord,
  resolveProviderKey,
  scrubForModel,
  unlockVault,
  vaultSession,
} from '@src/store/vault';
import { keysStorage } from '@src/store/settings';
import { exportMemoryRedacted, summarizeConversation } from '@src/lumatrail/memory-controls';
import { BUILD_ID } from '@src/lumatrail/build-id';

defineCheck({
  name: 'stage3-vault-memory',
  title: 'Stage 3: experimental vault + memory controls (synthetic)',
  description: 'Vault lifecycle, provider-key move/resolve, scrub, redacted export, erase.',
  async run() {
    const report: Record<string, boolean> = {};
    const synthetic = 'synthetic-stage3-key-canary';
    await eraseVault().catch(() => undefined);
    await keysStorage.set({ 'stage3-provider': synthetic });
    await createVault('stage3-passphrase');
    report.createdUnlocked = vaultSession.unlocked;
    await moveProviderKeyToVault('stage3-provider');
    report.plainKeyDeleted = !(await keysStorage.get())['stage3-provider'];
    const record = await readVaultRecord();
    report.ciphertextClean = !!record && !JSON.stringify(record).includes(synthetic);
    report.namesMetadataOnly = !!record && record.entryNames.includes('provider:stage3-provider:apiKey');
    const resolved = await resolveProviderKey('stage3-provider');
    report.keyResolvedFromVault = resolved.key === synthetic;
    report.scrubbed = !scrubForModel(`x ${synthetic} y`).includes(synthetic);
    lockVault();
    const locked = await resolveProviderKey('stage3-provider');
    report.lockedRefuses = locked.vaultLocked === true && !locked.key;
    let wrongFailed = false;
    try {
      await unlockVault('wrong-passphrase');
    } catch {
      wrongFailed = true;
    }
    report.wrongPassphraseFails = wrongFailed && !vaultSession.unlocked;
    await unlockVault('stage3-passphrase');
    report.reunlockWorks = vaultSession.unlocked;
    const md = exportMemoryRedacted({
      profileName: 'Synthetic User',
      customInstructions: `secret ${synthetic}`,
      conversations: [
        summarizeConversation({ id: 's3', title: 'Stage3', updatedAt: '2026-12-25' }, [
          { type: 'message', message: { role: 'user', parts: [{ type: 'text', text: 'mail s@example.com' }] } },
        ]),
      ],
      vaultEntries: vaultSession.entriesSnapshot(),
      buildId: BUILD_ID,
    });
    report.exportRedacted = !md.includes(synthetic) && !md.includes('s@example.com') && md.includes(BUILD_ID);
    await eraseVault();
    report.erased = (await readVaultRecord()) === null && !vaultSession.unlocked;
    const failed = Object.entries(report).filter(([, v]) => !v);
    if (failed.length) throw new Error(JSON.stringify(report));
    return report;
  },
});
