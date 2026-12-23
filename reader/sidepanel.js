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

function setStatus(text) {
  statusEl.textContent = text;
}

function showAnswer(answer) {
  answerWrapEl.hidden = false;
  answerEl.textContent = answer.text;
  citationsEl.textContent = answer.citations.length ? 'Citations: ' + answer.citations.join(' ') : '';
}

function dropSnapshot(reason) {
  snapshot = null;
  session = null;
  if (expiryTimer) {
    clearTimeout(expiryTimer);
    expiryTimer = null;
  }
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
  const reply = await chrome.runtime.sendMessage({ type: 'lumatrail-reader-get-session' });
  return reply && reply.session ? reply.session : null;
}

async function readPage() {
  session = await currentSession();
  if (!session) {
    // No toolbar-click grant yet: fall back to the active tab. activeTab
    // still gates executeScript, so this fails closed without a grant.
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || typeof tab.id !== 'number') {
      setStatus('No active tab to read.');
      return;
    }
    session = { tabId: tab.id, url: tab.url || '', nonce: '', expiresAt: Date.now() + 15 * 60 * 1000 };
  }
  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId: session.tabId },
      func: LumaTrailReader.extractPageSnapshot,
    });
  } catch (error) {
    dropSnapshot(
      'Could not read this tab. Click the LumaTrail Reader toolbar button on the page first, then try again.',
    );
    return;
  }
  const result = results && results[0] ? results[0].result : null;
  if (!result) {
    dropSnapshot('Reading returned nothing. Try again.');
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
  const question = questionEl.value.trim();
  if (!question) {
    setStatus('Type a question first.');
    return;
  }
  if (!snapshot) {
    setStatus('Nothing read yet. Press “Read this page” first.');
    return;
  }
  // Re-check the session before answering: a tab switch or navigation
  // since the read invalidates the snapshot.
  const live = await currentSession();
  if (session && session.nonce && (!live || live.nonce !== session.nonce)) {
    dropSnapshot('Session ended (tab switch, navigation or expiry). Press “Read this page” to read again.');
    return;
  }
  if (session && Date.now() > session.expiresAt) {
    dropSnapshot('Session expired. Press “Read this page” to read again.');
    return;
  }
  showAnswer(LumaTrailReader.answerQuestion(snapshot, question));
}

async function endSession() {
  try {
    await chrome.runtime.sendMessage({ type: 'lumatrail-reader-end' });
  } catch {
    // Background may be asleep; local state is dropped regardless.
  }
  dropSnapshot('Session ended. Nothing from the page is kept.');
}

document.getElementById('read').addEventListener('click', readPage);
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
