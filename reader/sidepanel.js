// LumaTrail Reader side panel.
//
// Flow: "Read this page" asks the background worker for the live session
// (started by the toolbar click, which grants activeTab), then runs the
// extraction function in the tab's isolated world and keeps the snapshot
// in memory here only. Questions are answered locally from that snapshot.
// Tab switches, navigation, expiry and End all drop the snapshot.
// No network APIs are used anywhere in this file.
'use strict';

const statusEl = document.getElementById('status');
const expiryEl = document.getElementById('expiry');
const questionEl = document.getElementById('question');
const answerWrapEl = document.getElementById('answer-wrap');
const answerEl = document.getElementById('answer');
const citationsEl = document.getElementById('citations');

let snapshot = null;
let session = null;
let expiryTimer = null;
// Generation guard (.30.9): End/invalidated/drop bump it; async
// completions from an older generation are discarded.
let generation = 0;

function setStatus(text) {
  statusEl.textContent = text;
}

function showAnswer(answer) {
  answerWrapEl.hidden = false;
  answerEl.textContent = answer.text;
  citationsEl.textContent = answer.citations.length ? 'Citations: ' + answer.citations.join(' ') : '';
}

function dropSnapshot(reason) {
  generation += 1;
  snapshot = null;
  session = null;
  if (expiryTimer) {
    clearTimeout(expiryTimer);
    expiryTimer = null;
  }
  // The typed question is part of the session (.30.10): it must not
  // stay visible — or askable — after End, a tab switch, navigation
  // or expiry, including when there was no snapshot at all.
  questionEl.value = '';
  answerWrapEl.hidden = true;
  answerEl.textContent = '';
  citationsEl.textContent = '';
  expiryEl.textContent = '';
  setStatus(reason);
}

function armExpiry() {
  if (expiryTimer) clearTimeout(expiryTimer);
  if (!session) return;
  const remaining = session.expiresAt - Date.now();
  expiryEl.textContent =
    'Session expires at ' +
    new Date(session.expiresAt).toLocaleTimeString() +
    ' (15 minutes), or sooner if you switch tabs or navigate.';
  expiryTimer = setTimeout(
    () => {
      dropSnapshot('Session expired. Press “Read this page” to read again.');
    },
    Math.max(0, remaining),
  );
}

async function currentSession() {
  const reply = await chrome.runtime.sendMessage({ type: 'lumatrail-reader-get-session' }).catch(() => null);
  return reply && reply.session ? reply.session : null;
}

// Re-check the live session before acting on the snapshot/answer
// (.30.10): ask, summarize, copy and save all go through here, so a
// tab switch A->B (or navigation/expiry) whose invalidation message
// was missed still cannot summarize, copy or save page A. A bound
// nonce must still be the stored session's nonce; a fallback session
// with no nonce (no toolbar-click grant) must still be the active
// tab at the same URL. Any mismatch drops the whole session,
// question included. Returns false when the caller must not act —
// either the session was just dropped, or a newer generation
// (End/invalidated/re-read) superseded this check while it awaited.
async function recheckSession() {
  const gen = generation;
  const bound = session;
  if (!bound) return false;
  if (Date.now() > bound.expiresAt) {
    dropSnapshot('Session expired. Press “Read this page” to read again.');
    return false;
  }
  const live = await currentSession();
  if (gen !== generation) return false;
  if (bound.nonce) {
    if (!live || live.nonce !== bound.nonce) {
      dropSnapshot('Session ended (tab switch, navigation or expiry). Press “Read this page” to read again.');
      return false;
    }
  } else {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => [null]);
    if (gen !== generation) return false;
    if (!tab || tab.id !== bound.tabId || (bound.url && tab.url !== bound.url)) {
      dropSnapshot('Session ended (tab switch, navigation or expiry). Press “Read this page” to read again.');
      return false;
    }
  }
  if (Date.now() > bound.expiresAt) {
    dropSnapshot('Session expired. Press “Read this page” to read again.');
    return false;
  }
  return true;
}

async function readPage() {
  const gen = ++generation;
  session = await currentSession();
  if (gen !== generation) return;
  if (!session) {
    // No toolbar-click grant yet: fall back to the active tab. activeTab
    // still gates executeScript, so this fails closed without a grant.
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (gen !== generation) return;
    if (!tab || typeof tab.id !== 'number') {
      setStatus('No active tab to read.');
      return;
    }
    session = { tabId: tab.id, url: tab.url || '', nonce: '', expiresAt: Date.now() + 15 * 60 * 1000 };
  }
  // Expiry + URL guard before extraction (.30.9).
  if (Date.now() > session.expiresAt) {
    dropSnapshot('Session expired. Press “Read this page” to read again.');
    return;
  }
  const tab = await chrome.tabs.get(session.tabId).catch(() => null);
  if (gen !== generation) return;
  if (!tab || (session.url && tab.url !== session.url)) {
    dropSnapshot('That tab moved or closed. Click the LumaTrail Reader toolbar button on the page, then read again.');
    return;
  }
  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId: session.tabId },
      func: LumaTrailReader.extractPageSnapshot,
    });
  } catch (error) {
    if (gen !== generation) return;
    dropSnapshot(
      'Could not read this tab. Click the LumaTrail Reader toolbar button on the page first, then try again.',
    );
    return;
  }
  if (gen !== generation) return; // End/invalidated during extraction
  if (Date.now() > session.expiresAt) {
    dropSnapshot('Session expired. Press “Read this page” to read again.');
    return;
  }
  const result = results && results[0] ? results[0].result : null;
  if (!result) {
    dropSnapshot('Reading returned nothing. Try again.');
    return;
  }
  if (session.url && result.url !== session.url) {
    dropSnapshot('That tab moved while reading. Press “Read this page” to read again.');
    return;
  }
  snapshot = result;
  armExpiry();
  if (snapshot.sensitive) {
    const answer = LumaTrailReader.answerQuestion(snapshot, 'read');
    snapshot = null;
    setStatus('Refused: ' + (result.sensitiveReason || 'a sensitive field is present') + '. Nothing was kept.');
    showAnswer(answer);
    return;
  }
  setStatus(
    'Read “' +
      (snapshot.title || snapshot.url) +
      '”: ' +
      snapshot.blocks.length +
      ' text blocks, ' +
      snapshot.tables.length +
      ' tables' +
      (snapshot.truncated ? ' (truncated to reader limits)' : '') +
      '. Ask a question below.',
  );
}

async function ask() {
  // Re-check the session before answering: a tab switch or navigation
  // since the read invalidates the snapshot. Checked first so an
  // invalid session drops (question included) even with an empty
  // question box or a refusal answer held with no snapshot.
  if (session && !(await recheckSession())) return;
  if (!snapshot) {
    setStatus('Nothing read yet. Press “Read this page” first.');
    return;
  }
  const question = questionEl.value.trim();
  if (!question) {
    setStatus('Type a question first.');
    return;
  }
  showAnswer(LumaTrailReader.answerQuestion(snapshot, question));
}

async function endSession() {
  generation += 1;
  try {
    await chrome.runtime.sendMessage({ type: 'lumatrail-reader-end' });
  } catch {
    // Background may be asleep; local state is dropped regardless.
  }
  dropSnapshot('Session ended. Nothing from the page is kept.');
}

// Local actions that work with no model connected (.30.6): extractive
// summary, copy, save. All on the in-memory snapshot/answer only,
// and all re-check the live session nonce first (.30.10), exactly
// like ask: a tab switch A->B must not summarize, copy or save A.
async function summarize() {
  if (session && !(await recheckSession())) return;
  if (!snapshot) {
    setStatus('Nothing read yet. Press “Read this page” first, then summarize.');
    return;
  }
  showAnswer(LumaTrailReader.summarizeSnapshot(snapshot));
}

async function copyAnswer() {
  if (session && !(await recheckSession())) return;
  const text = answerEl.textContent || '';
  if (!text) {
    setStatus('Nothing to copy yet. Read the page and ask or summarize first.');
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    setStatus('Copied. The text stayed on this device.');
  } catch {
    setStatus('Copy was blocked by the browser. Select the answer text and copy it manually.');
  }
}

async function saveAnswer() {
  if (session && !(await recheckSession())) return;
  const text = answerEl.textContent || '';
  if (!text) {
    setStatus('Nothing to save yet. Read the page and ask or summarize first.');
    return;
  }
  const url = URL.createObjectURL(new Blob([text + '\n'], { type: 'text/markdown' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: 'lumatrail-reader.md' });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setStatus('Saved as lumatrail-reader.md on this device.');
}

document.getElementById('read').addEventListener('click', readPage);
document.getElementById('summarize').addEventListener('click', summarize);
document.getElementById('copy').addEventListener('click', copyAnswer);
document.getElementById('save').addEventListener('click', saveAnswer);
document.getElementById('ask').addEventListener('click', ask);
document.getElementById('end').addEventListener('click', endSession);
questionEl.addEventListener('keydown', event => {
  if (event.key === 'Enter') ask();
});

chrome.runtime.onMessage.addListener(message => {
  if (message && message.type === 'lumatrail-reader-invalidated') {
    dropSnapshot('Session ended (' + message.reason + '). Press “Read this page” to read again.');
  }
});
