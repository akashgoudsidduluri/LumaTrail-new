// Modified by LumaTrail (.30, 2026-12-26); see CHANGES.md, NOTICE and LICENSE (Apache-2.0).
// What's new in a release: at most three short highlights per version, shown once in the side panel after the
// extension updates to that version. A release that wants the card adds its entry here.
import type { MessageKey } from './i18n';

export const WHATS_NEW: Record<string, MessageKey[]> = {
  '0.3': ['whatsNew.v03.layer', 'whatsNew.v03.agent', 'whatsNew.v03.shortcuts'],
  '0.29': ['whatsNew.v029.data', 'whatsNew.v029.consent', 'whatsNew.v029.csv'],
  '0.30': ['whatsNew.v030.memory', 'whatsNew.v030.receipts', 'whatsNew.v030.consent'],
  // Patch releases with user-visible changes get their own card
  // (.30.2 eval: upgrading .30.1 -> .30.2 showed the .30 card again /
  // nothing about account separation or legacy claim).
  '0.30.2': ['whatsNew.v0302.accounts', 'whatsNew.v0302.legacy', 'whatsNew.v0302.truth'],
};

/** A version as the card names it: `0.3.0` is `0.3`. */
export function releaseOf(version: string): string {
  return version.split('.').slice(0, 2).join('.');
}

/** The What's-new entry for a build: exact patch entry wins. */
export function whatsNewRelease(version: string): string {
  return WHATS_NEW[version] ? version : releaseOf(version);
}
