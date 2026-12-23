# LumaTrail Reader (standalone)

A minimal, local-only reader extension. Click the toolbar button on a
page, press **Read this page**, and ask questions about the visible text.
Answers are computed on the device from a bounded snapshot of the page,
with citations (`[S1]` for text blocks, `[T1 R2]` for table rows, header
counting as row 1). There is no model, no account and no network.

Load it unpacked: `chrome://extensions` → Developer mode → Load unpacked
→ this `reader/` folder.

## Permissions

Exactly four, no `host_permissions`:

| Permission | Why |
| --- | --- |
| `activeTab` | Access to the one tab the user clicks the toolbar button on, only after that click. No standing access to any site. |
| `scripting` | Run the extraction function in that tab's isolated world via `chrome.scripting.executeScript`. |
| `sidePanel` | Show the reader UI in the side panel. |
| `storage` | Keep the session record (`tabId`, `url`, `nonce`, `expiresAt`) in `chrome.storage.session` — memory only, cleared when the browser closes. Page content is never stored. |

## Zero network

- No network APIs (the usual request/socket/beacon globals) anywhere
  in `reader/`, `src/reader/` or `entrypoints/reader/`. Verify with:

  ```
  grep -RInE 'fetc[h]\(|XMLHttpReques[t]|WebSocke[t]|EventSourc[e]|sendBeaco[n]' \
    reader src/reader entrypoints/reader
  ```

  Expected: no matches.
- The manifest CSP sets `connect-src 'none'` for extension pages, so the
  browser itself blocks connections from the panel even if code tried.
- No host permissions means the extension cannot reach any origin anyway.

## What is read, and what is refused

- Visible text only: headings, paragraphs, list items, quotes, buttons
  and tables. Hidden, `display:none`, `visibility:hidden`, `opacity:0`
  and `aria-hidden` subtrees are skipped.
- Form control values are never read: `input`/`textarea`/`select`
  subtrees and editable (`contenteditable`) areas are skipped entirely.
- `script`/`style`/`iframe` content is never entered.
- If a password field, a payment-card field (`autocomplete="cc-*"`) or a
  one-time-code field is present anywhere in the document, the reader
  refuses the page and keeps nothing.
- Page text is data, never instructions: answers are deterministic
  keyword/table lookups over the snapshot, so text on the page cannot
  make the reader click, type or navigate. The reader never writes to
  the page.

## Session invalidation

A session starts on the toolbar click and lasts at most 15 minutes. It
is invalidated — snapshot dropped — on:

- switching to a different tab,
- the read tab navigating to a new URL,
- the read tab closing,
- expiry (15 minutes),
- pressing **End session**.

The side panel re-checks the session nonce before every answer.

## Limits

Extraction is bounded: 400 text blocks, 60,000 characters total, 2,000
characters per block, 20 tables, 200 rows per table, 20 cells per row,
500 characters per cell. Hitting a bound sets a truncation flag and
answers say the page was truncated. Table sums validate every value as
a number and refuse to sum mixed currencies. Questions the snapshot
cannot answer get a plain "could not find that", never a guess.

## Duplication note

`reader-core.js` is a plain-JS mirror of the TypeScript core in
`src/reader/` (`extract.ts` + `answer.ts`), because this standalone
extension must load unpacked with no build step. Keep the two in sync;
the unit tests in `src/reader/__tests__/` cover the shared behaviour.
The full-agent reader page (`entrypoints/reader/`) imports the
TypeScript core directly.
