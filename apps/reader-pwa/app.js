import { extractBlocks, answerQuestion, summarize, isFetchableUrl } from './extract.mjs';

const $ = id => document.getElementById(id);
let doc = null;
const esc = s =>
  s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const cited = s => esc(s).replace(/\[(B\d+)\]/g, '<span class="cite">[$1]</span>');

function render(input, sourceLabel) {
  doc = extractBlocks(input);
  $('title').textContent = doc.title || 'Untitled text';
  $('summary').innerHTML = `<p>${cited(summarize(doc.blocks))}</p>`;
  $('blocks').innerHTML = doc.blocks
    .map(b => `<div class="block" id="${b.id}"><span class="cite">[${b.id}]</span> ${esc(b.text)}</div>`)
    .join('');
  $('docCard').hidden = $('askCard').hidden = !doc.blocks.length;
  $('status').textContent =
    `${sourceLabel}: ${doc.blockCount} citable blocks extracted on this device.` +
    (doc.truncated ? ' Input was truncated; coverage is partial.' : '') +
    ' Nothing was sent anywhere.';
}

$('read').addEventListener('click', () => {
  const v = $('input').value.trim();
  if (!v) {
    $('status').textContent = 'Paste text first, or enter a URL and tap Fetch.';
    return;
  }
  render(v, 'Pasted input');
});
$('clear').addEventListener('click', () => {
  doc = null;
  $('input').value = $('url').value = $('q').value = '';
  $('docCard').hidden = $('askCard').hidden = true;
  $('status').textContent = 'Cleared. Nothing was stored.';
});
$('fetch').addEventListener('click', async () => {
  const url = $('url').value.trim();
  if (!isFetchableUrl(url)) {
    $('status').textContent = 'Enter a plain http(s) URL without embedded credentials.';
    return;
  }
  $('status').textContent = `Fetching ${new URL(url).origin} … (only this URL, only now)`;
  try {
    const r = await fetch(url, { credentials: 'omit', redirect: 'follow' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    render(await r.text(), `Fetched ${new URL(url).origin}`);
  } catch (e) {
    $('status').textContent =
      `Fetch failed (${e.message}). Most sites block cross-origin reads (CORS) or bot traffic — that is expected, not bypassed. Paste the text or share the page to this app instead.`;
  }
});
$('ask').addEventListener('click', () => {
  if (!doc) return;
  const a = answerQuestion(doc.blocks, $('q').value);
  $('answer').innerHTML = a.found
    ? `<p>${cited(a.answer)}</p><p class="muted">Extractive only — sentences copied from the blocks above. Coverage of your question terms: ${Math.round(a.coverage * 100)}%.</p>`
    : '<p>No matching sentence in the extracted text. I will not invent one — try different words or read the blocks below.</p>';
});

// Share target + deep link: ?title=&text=&url=
const params = new URLSearchParams(location.search);
const shared = [params.get('title'), params.get('text')].filter(Boolean).join('\n\n');
if (params.get('url')) $('url').value = params.get('url');
if (shared) {
  $('input').value = shared;
  render(shared, 'Shared text');
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
