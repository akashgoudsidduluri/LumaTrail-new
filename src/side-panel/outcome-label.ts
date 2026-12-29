// Outcome-derived status label (.31 P2-01): a partial/unconfirmed
// run must never announce "Done". The label comes from the recorded
// outcome, not from processing state: Answer / Needs you /
// Unconfirmed / Stopped / Verified (plus Working/Ready while live).
import type { RunOutcome, RunStatus } from '@src/store/types';
import type { MessageKey } from '@src/ui/i18n';

export function outcomeLabelKey(status: RunStatus, outcome?: RunOutcome): MessageKey {
  switch (status) {
    case 'running':
      return 'status.running';
    case 'awaiting_user':
      return 'status.awaiting_user';
    case 'stopped':
    case 'capped':
      return 'status.stopped';
    case 'interrupted':
    case 'failed':
      return 'status.unconfirmed';
    case 'done':
      if (outcome === 'success') return 'status.verified';
      if (outcome === 'answered') return 'status.answer';
      // partial, failed, or a legacy done with no recorded outcome:
      // never Done/Verified without proof.
      return 'status.unconfirmed';
    case 'idle':
    default:
      return 'status.idle';
  }
}
