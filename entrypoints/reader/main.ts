// Full-agent reader page: same local reader core as the standalone
// extension (reader/), wired to the active tab. Plain DOM, no React.
// The snapshot lives in memory here only and is dropped on End, on tab
// switch/navigation, when this page is hidden, and after 15 minutes.
import { answerQuestion, extractPageSnapshot } from '../../src/reader';
import type { ReaderSnapshot } from '../../src/reader';

const SESSION_TTL_MS = 15 * 60 * 1000;

const statusEl = document.getElementById('status') as HTMLElement;
const questionEl = document.getElementById('question') as HTMLInputElement;
const answerWrapEl = document.getElementById('answer-wrap') as HTMLElement;
const answerEl = document.getElementById('answer') as HTMLElement;
const citationsEl = document.getElementById('citations') as HTMLElement;

let snapshot: ReaderSnapshot | null = null;
let readTabId: number | null = null;
let readUrl = '';
let expiresAt = 0;
let expiryTimer: ReturnType<typeof setTimeout> | null = null;

function dropSnapshot(reason: string): void {
  snapshot = null;
  readTabId = null;
  readUrl = '';
  expiresAt = 0;
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = null;
  answerWrapEl.hidden = true;
  answerEl.textContent = '';
  citationsEl.textContent = '';
  statusEl.textContent = reason;
}

function showAnswer(text: string, citations: string[]): void {
  answerWrapEl.hidden = false;
  answerEl.textContent = text;
  citationsEl.textContent = citations.length ? 'Citations: ' + citations.join(' ') : '';
}

async function readPage(): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || typeof tab.id !== 'number') {
    statusEl.textContent = 'No active tab to read.';
    return;
  }
  let results: chrome.scripting.InjectionResult<ReaderSnapshot>[];
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractPageSnapshot,
    });
  } catch {
    dropSnapshot('Could not read this tab. It may be a browser page the reader cannot access.');
    return;
  }
  const result = results[0]?.result;
  if (!result) {
    dropSnapshot('Reading returned nothing. Try again.');
    return;
  }
  readTabId = tab.id;
  readUrl = result.url;
  expiresAt = Date.now() + SESSION_TTL_MS;
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = setTimeout(() => {
    dropSnapshot('Session expired after 15 minutes. Press “Read this page” to read again.');
  }, SESSION_TTL_MS);

  if (result.sensitive) {
    const answer = answerQuestion(result, 'read');
    snapshot = null;
    statusEl.textContent =
      'Refused: ' + (result.sensitiveReason ?? 'a sensitive field is present') + '. Nothing was kept.';
    showAnswer(answer.text, answer.citations);
    return;
  }
  snapshot = result;
  statusEl.textContent =
    'Read “' +
    (snapshot.title || snapshot.url) +
    '”: ' +
    snapshot.blocks.length +
    ' text blocks, ' +
    snapshot.tables.length +
    ' tables' +
    (snapshot.truncated ? ' (truncated to reader limits)' : '') +
    '. Session ends in 15 minutes, on tab switch, navigation, or End.';
}

function ask(): void {
  const question = questionEl.value.trim();
  if (!question) {
    statusEl.textContent = 'Type a question first.';
    return;
  }
  if (!snapshot) {
    statusEl.textContent = 'Nothing read yet. Press “Read this page” first.';
    return;
  }
  if (Date.now() > expiresAt) {
    dropSnapshot('Session expired. Press “Read this page” to read again.');
    return;
  }
  const answer = answerQuestion(snapshot, question);
  showAnswer(answer.text, answer.citations);
}

document.getElementById('read')?.addEventListener('click', () => void readPage());
document.getElementById('ask')?.addEventListener('click', ask);
document.getElementById('end')?.addEventListener('click', () => {
  dropSnapshot('Session ended. Nothing from the page is kept.');
});
questionEl.addEventListener('keydown', event => {
  if (event.key === 'Enter') ask();
});

// Invalidate when the read tab is no longer the one on screen, when it
// navigates, when it closes, or when this reader page itself is hidden.
chrome.tabs.onActivated.addListener(({ tabId }) => {
  if (snapshot && readTabId !== null && tabId !== readTabId) {
    dropSnapshot('Session ended (tab switch). Press “Read this page” to read again.');
  }
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (snapshot && tabId === readTabId && changeInfo.url && changeInfo.url !== readUrl) {
    dropSnapshot('Session ended (navigation). Press “Read this page” to read again.');
  }
});
chrome.tabs.onRemoved.addListener(tabId => {
  if (snapshot && tabId === readTabId) {
    dropSnapshot('Session ended (tab closed). Press “Read this page” to read again.');
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden && snapshot) {
    dropSnapshot('Session ended (reader hidden). Press “Read this page” to read again.');
  }
});
