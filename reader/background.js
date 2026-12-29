// LumaTrail Reader background service worker.
//
// Owns the read session: which tab was granted, a nonce, and a 15-minute
// expiry, kept in chrome.storage.session (memory only, cleared when the
// browser closes). The session is invalidated when the user switches to a
// different tab, when the granted tab navigates to a new URL, when it
// expires, or when the side panel sends End. No network APIs are used.
'use strict';

const SESSION_KEY = 'lumatrailReaderSession';
const SESSION_TTL_MS = 15 * 60 * 1000;

async function getSession() {
  const stored = await chrome.storage.session.get(SESSION_KEY);
  const session = stored[SESSION_KEY] || null;
  if (session && Date.now() > session.expiresAt) {
    // Nonce-conditional removal (.30.9): a newer session started
    // since this read must not be cleared by the stale observation.
    const fresh = (await chrome.storage.session.get(SESSION_KEY))[SESSION_KEY] || null;
    if (fresh && fresh.nonce === session.nonce) await chrome.storage.session.remove(SESSION_KEY);
    return null;
  }
  return session;
}

async function clearSession(reason, expectedNonce) {
  if (expectedNonce !== undefined) {
    const fresh = (await chrome.storage.session.get(SESSION_KEY))[SESSION_KEY] || null;
    if (!fresh || fresh.nonce !== expectedNonce) return;
  }
  await chrome.storage.session.remove(SESSION_KEY);
  // Tell an open side panel to drop its snapshot. It may not be listening;
  // that is fine, it re-checks the session before every answer.
  try {
    await chrome.runtime.sendMessage({ type: 'lumatrail-reader-invalidated', reason });
  } catch {
    // No receiver: nothing to notify.
  }
}

async function startSession(tab) {
  const session = {
    tabId: tab.id,
    url: tab.url || '',
    nonce: crypto.randomUUID(),
    expiresAt: Date.now() + SESSION_TTL_MS,
  };
  await chrome.storage.session.set({ [SESSION_KEY]: session });
  return session;
}

// Clicking the toolbar action starts the session for the tab the user
// clicked on (which is what grants activeTab access to that tab) and opens
// the side panel. openPanelOnActionClick must stay false: when it is true,
// Chrome suppresses action.onClicked, so the session would never start.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});

chrome.action.onClicked.addListener(async tab => {
  if (tab && typeof tab.id === 'number') {
    await startSession(tab);
    try {
      await chrome.sidePanel.open({ tabId: tab.id });
    } catch {
      // Panel behaviour above already opens it; a double open can reject.
    }
  }
});

// Switching to a different tab ends the grant for the old one.
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  const session = await getSession();
  if (session && session.tabId !== tabId) {
    await clearSession('tab-switch', session.nonce);
  }
});

// Navigating the granted tab to a new URL ends the session: the snapshot
// the panel holds no longer describes what is on screen.
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (!changeInfo.url) return;
  const session = await getSession();
  if (session && session.tabId === tabId && session.url !== changeInfo.url) {
    await clearSession('navigation', session.nonce);
  }
});

chrome.tabs.onRemoved.addListener(async tabId => {
  const session = await getSession();
  if (session && session.tabId === tabId) {
    await clearSession('tab-closed', session.nonce);
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;
  if (message.type === 'lumatrail-reader-get-session') {
    getSession().then(session => sendResponse({ session }));
    return true;
  }
  if (message.type === 'lumatrail-reader-end') {
    clearSession('ended').then(() => sendResponse({ ended: true }));
    return true;
  }
  return false;
});
