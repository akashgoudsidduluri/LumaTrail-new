// Sync/backup check: encrypted backup export/import round-trip synthetic.
import { defineCheck } from './registry';
import { exportBackup, importBackup } from '@src/extension/sync-client';
import { listMemoryFacts, writeMemoryFacts, eraseAllMemoryFacts } from '@src/store/long-term-memory';
import { setSyncConfig } from '@src/store/sync';

defineCheck({
  name: 'stage8-sync',
  title: 'E2E sync backup export/import (synthetic)',
  description: 'Encrypted backup round-trip; wrong passphrase fails; plaintext absent.',
  async run() {
    const report: Record<string, boolean> = {};
    await setSyncConfig({ categories: { vault: false, memory: true, settings: false, history: false } });
    await writeMemoryFacts([
      {
        id: 'synthetic',
        text: 'Synthetic sync fact',
        scope: 'global',
        source: 'user-message',
        createdAt: Date.now(),
        approvedAt: Date.now(),
        expiresAt: Date.now() + 86400000,
      } as never,
    ]);
    const { text: backup } = await exportBackup('synthetic-passphrase');
    report.plaintextAbsent = !backup.includes('Synthetic sync fact');
    await eraseAllMemoryFacts();
    let wrongFailed = false;
    try {
      await importBackup(backup, 'wrong-passphrase');
    } catch {
      wrongFailed = true;
    }
    report.wrongPassphraseFails = wrongFailed;
    const done = await importBackup(backup, 'synthetic-passphrase');
    report.imported =
      done.some(d => d.startsWith('memory')) && (await listMemoryFacts()).some(f => f.text === 'Synthetic sync fact');
    await eraseAllMemoryFacts();
    const failed = Object.entries(report).filter(([, v]) => !v);
    if (failed.length) throw new Error(JSON.stringify(report));
    return report;
  },
});
