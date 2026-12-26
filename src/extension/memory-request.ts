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
  memoryDiscardLegacy,
  memoryExport,
  memoryImportLegacy,
  memorySnapshot,
} from '@src/store/long-term-memory';
import { getSyncConfig, memoryWorkspaceFor } from '@src/store/sync';

export interface MemoryRequestMessage {
  op?: string;
  generation?: string;
  workspace?: string;
  id?: string;
  expectedVersion?: number;
  text?: string;
  scope?: string;
}

/** Workspace identity facts belong to: sync owner, or local-only. */
export async function memoryWorkspace(): Promise<string> {
  // Fail closed: if the sync config cannot be read, do not guess
  // local-only — that could show local facts under an account (or the
  // reverse). The caller surfaces the error and nothing is read/written.
  return memoryWorkspaceFor(await getSyncConfig());
}

export async function handleMemoryRequest(message: MemoryRequestMessage): Promise<Record<string, unknown>> {
  const workspace = await memoryWorkspace();
  const binding = { generation: message.generation, workspace: message.workspace };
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
    default:
      throw new Error('unknown memory request');
  }
}
