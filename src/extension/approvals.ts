// The host side of the one-use approval ledger: adapts the pure ApprovalLedger (src/lumatrail) to the
// browser-control ApprovalPort the confirmation gate consumes, plus run-scope origin tracking.
import type { ApprovalBinding, ApprovalPort } from '@src/browser-control';
import { ApprovalLedger, digestContent } from '@src/lumatrail/approvals';
import type { ApprovalToken } from '@src/lumatrail/approvals';
import { OriginScope } from '@src/lumatrail/run-scope';

export interface RunApprovals {
  port: ApprovalPort;
  ledger: ApprovalLedger;
  origins: OriginScope;
}

/**
 * A fresh ledger + origin scope for one run. Tokens are held by id here; the gate never sees the nonce.
 * `initialOrigins` are the site origins of the conversation's tabs at run start.
 */
export function createRunApprovals(
  initialOrigins: readonly string[] = [],
  options: { trackOrigins?: boolean } = {},
): RunApprovals {
  const trackOrigins = options.trackOrigins ?? true;
  const ledger = new ApprovalLedger();
  const origins = new OriginScope(initialOrigins);
  const tokens = new Map<string, ApprovalToken>();
  const port: ApprovalPort = {
    digest: (content: string) => digestContent(content),
    issue(binding: ApprovalBinding, expiresAt: number): string {
      const token = ledger.issue({ ...binding, expiresAt });
      tokens.set(token.id, token);
      return token.id;
    },
    consume(tokenId: string, presented: ApprovalBinding) {
      const token = tokens.get(tokenId);
      if (!token) return { ok: false as const, reason: 'unknown-token' };
      const result = ledger.consume(token, presented);
      return result.ok ? { ok: true as const } : { ok: false as const, reason: result.reason };
    },
    deny(tokenId: string): void {
      const token = tokens.get(tokenId);
      if (token) ledger.deny(token);
    },
    invalidate(tokenId: string): void {
      const token = tokens.get(tokenId);
      if (!token) return;
      ledger.invalidate(token);
    },
    // Without a run scope (utility sessions), origins are not tracked: the ledger still enforces one-use tokens.
    ...(trackOrigins
      ? {
          originStatus: (origin: string) => origins.status(origin),
          markOriginApproved: (origin: string) => origins.markApproved(origin),
        }
      : {}),
  };
  return { port, ledger, origins };
}
