// Active-tab resolution for watches: never blind tabs[0]. Pure picker so it
// is unit-testable without Chrome; bindings.ts feeds it live tab data.
export interface WatchTabCandidate {
  tabId: number;
  url: string;
  title: string;
  active: boolean;
  lastAccessed?: number;
}

export function isWatchPageUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/**
 * Prefer the panel-bound tab, else the active tab (highest lastAccessed
 * across windows), else the only page tab. Multiple inactive page tabs with
 * no active/panel signal → null (ask, don't guess).
 */
export function pickActivePageTab(
  tabs: readonly WatchTabCandidate[],
  panelTabId?: number | null,
): WatchTabCandidate | null {
  const pages = tabs.filter(t => isWatchPageUrl(t.url));
  if (!pages.length) return null;
  if (panelTabId !== undefined && panelTabId !== null) {
    const bound = pages.find(t => t.tabId === panelTabId);
    if (bound) return bound;
  }
  const active = pages.filter(t => t.active);
  if (active.length) return [...active].sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
  if (pages.length === 1) return pages[0];
  return null;
}
