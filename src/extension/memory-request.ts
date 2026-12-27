// Modified by LumaTrail (.30, 2026-12-26); see CHANGES.md, NOTICE and LICENSE (Apache-2.0).
// Worker-side long-term-memory commands (.28 A1, Codex .27 P0 B): the
// worker is the sole writer/exporter of approved facts. Options pages
// send per-operation commands bound to the view generation + workspace
// they listed under; stale views (wipe, account switch, worker restart)
// are rejected under the data lock and restore nothing.
import { checkMemoryProposal, newMemoryFact } from '@src/lumatrail/long-term-memory';
import type { MemoryScope } from '@src/lumatrail/long-term-memory';
import { BUILD_ID } from '@src/lumatrail/build-id';
import {
  memoryAdd,
  memoryEdit,
  memoryErase,
  memoryEraseAll,
  memoryClaimLegacyPartitions,
  memoryDiscardLegacy,
  memoryDiscardLegacyPartitions,
  memoryExport,
  memoryImportLegacy,
  memorySnapshot,
} from '@src/store/long-term-memory';
import { currentPrincipal } from '@src/store/principal';

export interface MemoryRequestMessage {
  op?: string;
  generation?: string;
  workspace?: string;
  id?: string;
  expectedVersion?: number;
  text?: string;
  scope?: string;
  legacyFingerprint?: string;
}

/** Workspace identity facts belong to: the current principal (.30.2). */
export async function memoryWorkspace(): Promise<string> {
  // Fail closed: if the sync config cannot be read, do not guess
  // local-only — that could show local facts under an account (or the
  // reverse). The caller surfaces the error and nothing is read/written.
  return currentPrincipal();
}

export async function handleMemoryRequest(message: MemoryRequestMessage): Promise<Record<string, unknown>> {
  const workspace = await memoryWorkspace();
  const binding = {
    generation: message.generation,
    workspace: message.workspace,
    legacyFingerprint: message.legacyFingerprint,
  };
  switch (message.op) {
    case 'list':
      return { ok: true, ...(await memorySnapshot(workspace)) };
    case 'add': {
      const check = checkMemoryProposal({
        fact: message.text ?? '',
        source: 'user-entered',
        scope: (message.scope ?? 'global') as MemoryScope,
      });
      if (!check.ok) throw new Error(check.reason);
      return { ok: true, ...(await memoryAdd(binding, workspace, newMemoryFact(check))) };
    }
    case 'edit': {
      const check = checkMemoryProposal({ fact: message.text ?? '', source: 'user-entered', scope: 'global' });
      if (!check.ok) throw new Error(check.reason);
      return {
        ok: true,
        ...(await memoryEdit(binding, workspace, message.id ?? '', message.expectedVersion ?? -1, check.text)),
      };
    }
    case 'erase':
      return {
        ok: true,
        ...(await memoryErase(binding, workspace, message.id ?? '', message.expectedVersion ?? -1)),
      };
    case 'erase-all':
      return { ok: true, ...(await memoryEraseAll(binding, workspace)) };
    case 'export':
      return { ok: true, ...(await memoryExport(binding, workspace, BUILD_ID)) };
    case 'import-legacy':
      return { ok: true, ...(await memoryImportLegacy(binding, workspace)) };
    case 'discard-legacy':
      return { ok: true, ...(await memoryDiscardLegacy(binding, workspace)) };
    // .30.2 leftover: email-keyed partitions, bound to this view's
    // generation + current principal; counts preview rides the snapshot.
    case 'claim-legacy-partitions':
      return { ok: true, ...(await memoryClaimLegacyPartitions(binding, workspace)) };
    case 'discard-legacy-partitions':
      return { ok: true, ...(await memoryDiscardLegacyPartitions(binding, workspace)) };
    default:
      throw new Error('unknown memory request');
  }
}
