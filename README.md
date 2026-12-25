# LumaTrail

Privacy-first Chrome browser agent. Ask it to do a task in your browser; it
reads pages, clicks and types — with you deciding how much it may change on
its own. **Ask mode is the default**: detected writes (submit/send/delete/
upload, proceed-to-checkout/order) ask first; add-to-cart and cart
selection/quantity are reversible and need no card. Payments, sign-in, passwords and codes are always your step, never
the agent's.

Two builds:

1. **LumaTrail Agent** (this repo root) — full agent: one bounded loop,
   deterministic browser-control layer, provider/model choice with the
   recipient origin shown before a run, history, attachments, shortcuts,
   steering/stop, recovery. Includes an explicit **Local reader** page.
2. **LumaTrail Reader** (`reader/`) — the reader alone: permissions exactly
   `activeTab, scripting, sidePanel, storage`, no provider, **zero network**,
   answers from the page you opened it on with source citations, refuses
   sensitive (sign-in/payment) pages, forgets the page on tab switch,
   navigation, expiry or End.

Privacy defaults, enforced in code (not just settings):

- **No analytics, ever** — no destination exists in any build; no uninstall
  survey, no rating prompt, no tracking parameters.
- **No silent provider fallback** — if your chosen model is removed, the run
  refuses instead of quietly moving to another provider.
- **Screenshots to remote models off by default** (localhost models excepted;
  opt in under Settings → Data → Privacy).
- Page content is fenced as untrusted data; sensitive field values are masked
  before anything reaches a model.
- Keys/history live in the browser profile (`chrome.storage.local`/IndexedDB).
  That is **not** a device-protected vault — use a dedicated clean profile. An experimental, unaudited passphrase vault (Settings → Memory) can optionally hold provider API keys encrypted; it is not a password-manager replacement.

## Install (development build)

Use a **separate clean Chrome profile** (Chrome 125+). Download
`lumatrail-agent.zip` / `lumatrail-reader.zip`, unzip, then
`chrome://extensions` → Developer mode → **Load unpacked** → pick the folder
containing `manifest.json`. See [docs/INSTALL.md](docs/INSTALL.md).

## Build from source

Node 24.22.1+, pnpm 10.34.7 (pinned in `package.json`):

```sh
npx --yes pnpm@10.34.7 install --frozen-lockfile
npx --yes pnpm@10.34.7 type-check
npx --yes pnpm@10.34.7 lint
npx --yes pnpm@10.34.7 test
npx --yes pnpm@10.34.7 build          # agent -> dist/
npx --yes pnpm@10.34.7 build:reader   # reader -> dist-reader/
npx --yes pnpm@10.34.7 verify:release
```

(On this VM, prefix pnpm commands with
`SWC_NATIVE_BINDING_CACHE=/tmp/lumatrail-cache XDG_CACHE_HOME=/tmp/lumatrail-cache`.)

## Lineage

Fork of [Nanobrowser](https://github.com/nanobrowser/nanobrowser) snapshot
`09ffdf4` (Apache-2.0; see LICENSE, NOTICE, [CHANGES.md](CHANGES.md)).
Architecture patterns informed by other browser agents; no AGPL code included.
Harness design, inherited-vs-new inventory and honest gaps:
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Acceptance evidence:
[scorecard.csv](scorecard.csv).
