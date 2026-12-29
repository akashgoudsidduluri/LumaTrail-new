// Reader source-document binding (.31 P2-04): an unsent draft typed
// before the first capture is bound to the tab+URL shown when it was
// typed. The previous binding must be captured BEFORE the source
// list is replaced — looking the tab up in the new list makes a
// same-tab navigation look unchanged and the draft survives.
export interface SourceBinding {
  tabId: number;
  url: string;
}

export function sourceBindingChanged(
  previous: SourceBinding | null,
  pick: SourceBinding | null | undefined,
  previousTabId: number,
): boolean {
  if (!pick) return previousTabId !== 0;
  if (previous) return pick.tabId !== previous.tabId || pick.url !== previous.url;
  return previousTabId !== 0 && pick.tabId !== previousTabId;
}

export function draftMatchesBinding(
  draft: string,
  bound: SourceBinding | null,
  selected: SourceBinding | undefined,
): boolean {
  if (!draft || !bound) return true;
  return !!selected && selected.tabId === bound.tabId && selected.url === bound.url;
}
