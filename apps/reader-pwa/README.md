# LumaTrail Reader (mobile PWA)

Zero-dependency, installable, offline-shell reader. Paste text/HTML, share a
page to it (Web Share Target, GET title/text/url), or fetch a URL you enter.

Honest limits:
- URL fetch is a plain cross-origin `fetch` with no credentials. Sites that
  do not send CORS headers (most news/commerce sites) or that block bots
  will fail; the app says so and falls back to paste/share. No proxy, no
  bypass, no cookies.
- Answers are extractive: sentences copied from extracted blocks, each with
  a `[B#]` citation. No model runs; nothing is invented; no match = said so.
- Pasted/shared text lives in page memory only, is never stored or cached,
  and Clear wipes it. The service worker caches only the app shell.
- Icon is 128px; some launchers want 192/512 for a crisp install icon
  (release-assets checklist).

Run: serve this folder over HTTPS (or localhost) and open it; "Add to Home
screen" installs it. Tests: `node --test apps/reader-pwa/extract.test.mjs`.
