// Full-agent reader page: same local reader core as the standalone
// extension (reader/), wired to the active tab. Plain DOM, no React.
// The snapshot lives in memory here only and is dropped — together
// with the typed question and any answer — on End, on tab
// switch/navigation, when this page is hidden, on a principal or
// source change, and after 15 minutes. Nothing typed or read under
// account/page A may stay visible or answerable under B.
import { answerQuestion, extractPageSnapshot, summarizeSnapshot } from '../../src/reader';
import type { ReaderSnapshot } from '../../src/reader';
import { installTestHook } from '../../src/side-panel/test-hook';
import { draftMatchesBinding, sourceBindingChanged } from '../../src/reader/source-binding';

installTestHook(0, 'options');

const SESSION_TTL_MS = 15 * 60 * 1000;

const statusEl = document.getElementById('status') as HTMLElement;
const sourceEl = document.getElementById('source') as HTMLSelectElement;
const questionEl = document.getElementById('question') as HTMLInputElement;
const answerWrapEl = document.getElementById('answer-wrap') as HTMLElement;
const answerEl = document.getElementById('answer') as HTMLElement;
const citationsEl = document.getElementById('citations') as HTMLElement;

let snapshot: ReaderSnapshot | null = null;
let readTabId: number | null = null;
let readUrl = '';
let expiresAt = 0;
let expiryTimer: ReturnType<typeof setTimeout> | null = null;
// Generation guard (.30.8 P0-22): every drop/source change bumps it;
// a readPage completion from an older generation is discarded, so a
// snapshot cannot resurrect after End/switch/hide.
let generation = 0;
let sourcePicked = false;
// Document binding for the unsent draft (.31 P2-04): the tab+URL the
// picker showed when the draft/session was bound. Captured BEFORE
// the source list is replaced, so same-tab navigation before the
// first capture still invalidates the draft.
let boundSource: { tabId: number; url: string } | null = null;
let refreshSequence = 0;
let pendingTabId: number | null = null;

function dropSnapshot(reason: string): void {
  generation += 1;
  snapshot = null;
  readTabId = null;
  readUrl = '';
  expiresAt = 0;
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = null;
  // The typed question is part of the session (.30.10): clearing only
  // the snapshot/answer left A's question visible — and askable —
  // after a principal or source switch to B, including when there
  // was no snapshot at all (typed before reading, or a refusal).
  questionEl.value = '';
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

// Source selection (.30.7 P1-01): opening Reader makes reader.html
// the active tab, so "the active tab" is never the page the user
// meant. The panel passes its bound tab as ?source=; otherwise the
// picker lists readable pages in this window, most recently used
// first, with their origin shown. The choice is revalidated at read
// time: a tab that closed or navigated since selection is not read
// silently.
interface SourceChoice {
  tabId: number;
  url: string;
  title: string;
}
let sources: SourceChoice[] = [];
const readable = (tab: chrome.tabs.Tab): boolean =>
  typeof tab.id === 'number' && /^(?:https?|file):/.test(tab.url ?? '');

function selectedSource(): SourceChoice | undefined {
  return sources.find(x => x.tabId === Number(sourceEl.value));
}

// A live session — a snapshot, or a refusal answer kept with no
// snapshot — is bound to the tab+URL it was read from (.30.10). It
// matches only while the picker still shows that exact page; any
// other selection means the UI is showing B while A is answerable.
function sessionMatchesSelection(): boolean {
  if (readTabId === null && !snapshot && !answerEl.textContent) {
    // Unsent draft before first capture (.31 P2-04) is bound too.
    return draftMatchesBinding(questionEl.value, boundSource, selectedSource());
  }
  const selected = selectedSource();
  return (
    !!selected && selected.tabId === readTabId && selected.url === readUrl && (!snapshot || snapshot.url === readUrl)
  );
}

// Fail-closed guard for ask/summarize/copy/save: a picker/source
// mismatch drops the whole session (question included) instead of
// answering, summarizing, copying or saving page A under page B.
function guardCurrentSource(): boolean {
  if (sessionMatchesSelection()) return true;
  dropSnapshot('Page changed. Press “Read this page” to read the newly chosen page.');
  return false;
}

function guardNotExpired(): boolean {
  if ((snapshot || answerEl.textContent) && expiresAt && Date.now() > expiresAt) {
    dropSnapshot('Session expired. Press “Read this page” to read again.');
    return false;
  }
  return true;
}

async function refreshSources(): Promise<void> {
  // Refresh sequence guard (.30.9): only the latest refresh applies.
  const sequence = ++refreshSequence;
  const wanted = Number(new URLSearchParams(location.search).get('source'));
  const tabs = await chrome.tabs.query({ currentWindow: true }).catch(() => [] as chrome.tabs.Tab[]);
  if (sequence !== refreshSequence) return;
  // Capture the previous document binding BEFORE replacing the list
  // (.31 P2-04): looking the previous tab up in the NEW list made a
  // same-tab navigation look unchanged (new URL on both sides), so
  // an unsent pre-capture draft survived onto the new page.
  const previousTabId = Number(sourceEl.value);
  const previousBound =
    boundSource ??
    (() => {
      const old = sources.find(x => x.tabId === previousTabId);
      return old ? { tabId: old.tabId, url: old.url } : null;
    })();
  sources = tabs
    .filter(readable)
    .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))
    .map(tab => ({ tabId: tab.id as number, url: tab.url ?? '', title: tab.title ?? '' }));
  const previous = previousTabId;
  sourceEl.textContent = '';
  for (const source of sources) {
    const option = document.createElement('option');
    option.value = String(source.tabId);
    let host = source.url;
    try {
      host = new URL(source.url).host || source.url;
    } catch {
      /* keep raw */
    }
    option.textContent = `${source.title || host} — ${host}`;
    sourceEl.append(option);
  }
  // ?source= is the FIRST pick only (.30.8 P0-22): afterwards the
  // user's picker choice wins — no snapback on refresh.
  const pick =
    (!sourcePicked ? sources.find(x => x.tabId === wanted) : undefined) ??
    sources.find(x => x.tabId === previous) ??
    sources[0];
  if (pick) sourcePicked = true;
  if (pick) sourceEl.value = String(pick.tabId);
  // Picker/source mismatch (.30.10): a refresh can move the picker
  // to B — A closed, navigated, became unreadable, or the reader
  // moved windows — while A's snapshot, answer or typed question is
  // still live. Drop the session before the UI shows B; the drop's
  // generation bump also discards any in-flight read of A. A refresh
  // that keeps the same page (tab + URL) clears nothing.
  const sourceChanged = sourceBindingChanged(previousBound, pick, previous);
  boundSource = pick ? { tabId: pick.tabId, url: pick.url } : null;
  let cleared = false;
  if (sourceChanged || !sessionMatchesSelection()) {
    dropSnapshot('Page changed. Press “Read this page” to read the newly chosen page.');
    cleared = true;
  }
  if (!sources.length)
    statusEl.textContent =
      (cleared ? 'Page changed — previous session cleared. ' : '') +
      'No readable page is open in this window. Open the page you want to read, then come back.';
  else if (!snapshot)
    statusEl.textContent =
      (cleared ? 'Page changed — previous session cleared. ' : '') +
      `Ready to read “${pick?.title || pick?.url}”. Press “Read this page”, then “Summarize on this device” — no model needed.`;
}

async function readPage(): Promise<void> {
  const gen = ++generation;
  // No silent fallback (.30.9): a stale chosen source is never
  // replaced by a different page behind the user's back.
  const chosen = sources.find(x => x.tabId === Number(sourceEl.value));
  if (!chosen) {
    statusEl.textContent = 'That page is no longer available. Choose a page above, then press “Read this page”.';
    await refreshSources();
    return;
  }
  pendingTabId = chosen.tabId;
  const tab = await chrome.tabs.get(chosen.tabId).catch(() => null);
  // Pre-extraction generation guard (.30.9): End/hide/switch during
  // the tab lookup must stop extraction from ever running.
  if (gen !== generation) return;
  if (!tab || typeof tab.id !== 'number' || !readable(tab)) {
    dropSnapshot('That page closed or is no longer readable. Choose another page and press “Read this page”.');
    await refreshSources();
    return;
  }
  if ((tab.url ?? '') !== chosen.url) {
    await refreshSources();
    statusEl.textContent = `That tab moved to ${tab.url}. Check the page above, then press “Read this page” again.`;
    return;
  }
  let results: chrome.scripting.InjectionResult<ReaderSnapshot>[];
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractPageSnapshot,
    });
  } catch {
    if (gen !== generation) return;
    dropSnapshot('Could not read this tab. It may be a browser page the reader cannot access.');
    return;
  } finally {
    if (pendingTabId === chosen.tabId) pendingTabId = null;
  }
  if (gen !== generation) return; // superseded by End/switch/hide
  const result = results[0]?.result;
  if (result && result.url !== chosen.url) {
    dropSnapshot('That tab moved while reading. Check the page above, then press “Read this page” again.');
    await refreshSources();
    return;
  }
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
  // Source guard first (.30.10): never answer from A's snapshot
  // while the picker shows B, even if the question box is empty.
  if (!guardCurrentSource()) return;
  if (!snapshot) {
    statusEl.textContent = 'Nothing read yet. Press “Read this page” first.';
    return;
  }
  if (!guardNotExpired()) return;
  const question = questionEl.value.trim();
  if (!question) {
    statusEl.textContent = 'Type a question first.';
    return;
  }
  const answer = answerQuestion(snapshot, question);
  showAnswer(answer.text, answer.citations);
}

// Local actions that work with no model connected (.30.6): extractive
// summary, copy, save. All operate on the in-memory snapshot/answer;
// nothing is sent anywhere.
function summarize(): void {
  if (!guardCurrentSource()) return;
  if (!snapshot) {
    statusEl.textContent = 'Nothing read yet. Press “Read this page” first, then summarize.';
    return;
  }
  if (!guardNotExpired()) return;
  const answer = summarizeSnapshot(snapshot);
  showAnswer(answer.text, answer.citations);
}

async function copyAnswer(): Promise<void> {
  // Copy/save are guarded too (.30.10): A's answer — including a
  // refusal answer held with no snapshot — must not be copied or
  // saved while the picker shows B, or after the session expires.
  if (!guardCurrentSource()) return;
  if (!guardNotExpired()) return;
  const text = answerEl.textContent ?? '';
  if (!text) {
    statusEl.textContent = 'Nothing to copy yet. Read the page and ask or summarize first.';
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    statusEl.textContent = 'Copied. The text stayed on this device.';
  } catch {
    statusEl.textContent = 'Copy was blocked by the browser. Select the answer text and copy it manually.';
  }
}

function saveAnswer(): void {
  if (!guardCurrentSource()) return;
  if (!guardNotExpired()) return;
  const text = answerEl.textContent ?? '';
  if (!text) {
    statusEl.textContent = 'Nothing to save yet. Read the page and ask or summarize first.';
    return;
  }
  const url = URL.createObjectURL(new Blob([text + '\n'], { type: 'text/markdown' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: 'lumatrail-reader.md' });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  statusEl.textContent = 'Saved as lumatrail-reader.md on this device.';
}

document.getElementById('read')?.addEventListener('click', () => void readPage());
document.getElementById('summarize')?.addEventListener('click', summarize);
document.getElementById('copy')?.addEventListener('click', () => void copyAnswer());
document.getElementById('save')?.addEventListener('click', saveAnswer);
document.getElementById('ask')?.addEventListener('click', ask);
document.getElementById('end')?.addEventListener('click', () => {
  dropSnapshot('Session ended. Nothing from the page is kept.');
});
questionEl.addEventListener('input', () => {
  const selected = selectedSource();
  if (selected) boundSource = { tabId: selected.tabId, url: selected.url };
});
questionEl.addEventListener('keydown', event => {
  if (event.key === 'Enter') ask();
});

// Invalidate when the read tab is no longer the one on screen, when it
// navigates, when it closes, or when this reader page itself is hidden.
chrome.tabs.onActivated.addListener(() => {
  void refreshSources();
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // Navigation of the pending/read tab bumps generation (.30.9),
  // including away-and-back to the same URL.
  if (changeInfo.url && (tabId === pendingTabId || tabId === readTabId)) generation += 1;
  // Drop even with no snapshot (.30.10): a refusal answer or typed
  // question bound to the old URL must not survive its navigation.
  if (tabId === readTabId && changeInfo.url && changeInfo.url !== readUrl) {
    dropSnapshot('Session ended (navigation). Press “Read this page” to read again.');
  }
  // Pre-capture draft (.31 P2-04): bound tab navigated before any
  // read — clear the unsent question at once, not only on refresh.
  if (
    boundSource &&
    tabId === boundSource.tabId &&
    changeInfo.url &&
    changeInfo.url !== boundSource.url &&
    questionEl.value
  ) {
    dropSnapshot('Page changed. Press “Read this page” to read the newly chosen page.');
  }
  // Refresh the picker on any navigation: if the chosen page moved,
  // refreshSources sees the URL change and clears the session; if
  // another tab moved, the pick is unchanged and nothing clears.
  if (changeInfo.url) void refreshSources();
});
chrome.tabs.onRemoved.addListener(tabId => {
  if (tabId === readTabId) {
    dropSnapshot('Session ended (tab closed). Press “Read this page” to read again.');
  }
  // Refresh so a closed chosen page is replaced in the picker at
  // once — and the refresh drops A's session/question if it picks B
  // (.30.10), instead of leaving A answerable under a stale picker.
  void refreshSources();
});
document.addEventListener('visibilitychange', () => {
  // Hidden ends the session (.30.10: question/answer included, even
  // with no snapshot); the drop's generation bump also discards any
  // in-flight read.
  if (document.hidden) {
    dropSnapshot('Session ended (reader hidden). Press “Read this page” to read again.');
  }
  if (!document.hidden) void refreshSources();
});
sourceEl.addEventListener('change', () => {
  // Manual picker change (.30.10): drop unconditionally — a typed
  // question or refusal answer for A must not carry over to B even
  // when no snapshot was ever read.
  dropSnapshot('Page changed. Press “Read this page” to read the newly chosen page.');
  void refreshSources();
});
// A principal switch drops the whole session (.30.7 P0-01 class;
// .30.10: unconditionally, so a question/answer typed under A with
// no snapshot cannot remain visible under B). Any lt.sync.v1 change
// counts, as before — sign-in, sign-out, A->B, or a config rewrite
// all fail closed. A local principal rotation or deletion counts
// too; first minting one (no old value) is not a switch.
chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area !== 'local') return;
  const localChange = changes['lt.localPrincipal.v1'];
  const localRotation =
    !!localChange && typeof localChange.oldValue === 'string' && localChange.oldValue !== localChange.newValue;
  if (changes['lt.sync.v1'] || localRotation)
    dropSnapshot('Session ended (account changed). Press “Read this page” to read again.');
});
void refreshSources();
