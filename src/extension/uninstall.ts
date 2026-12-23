// LumaTrail sets no uninstall page and no uninstall tracking: the URL is explicitly cleared.
/** Clears any uninstall URL at worker start. */
export function setUninstallPage(): void {
  void chrome.runtime.setUninstallURL('').catch(() => undefined);
}
