# Install & build

## Use the packaged builds
1. Create a **separate clean Chrome profile** (Chrome 125+). Do not use your
   personal profile for the agent build.
2. Unzip `lumatrail-agent.zip` (and/or `lumatrail-reader.zip`).
3. `chrome://extensions` → enable **Developer mode** → **Load unpacked** →
   select the unzipped folder (the one containing `manifest.json`).
4. Agent: open the side panel (toolbar icon or Alt+Shift+N), add a provider
   in Settings → Providers, check the recipient origin in the model picker,
   keep **Ask** mode. Local reader: side-panel **Local reader** button, or
   install the standalone reader and click its toolbar icon on a page.

## Build from source
Node 24.22.1+, pnpm 10.34.7:
```sh
npx --yes pnpm@10.34.7 install --frozen-lockfile
npx --yes pnpm@10.34.7 type-check && npx --yes pnpm@10.34.7 lint && npx --yes pnpm@10.34.7 test
npx --yes pnpm@10.34.7 build          # dist/        (agent)
npx --yes pnpm@10.34.7 build:reader   # dist-reader/ (reader)
npx --yes pnpm@10.34.7 verify:release
```
Load `dist/` or `dist-reader/` unpacked as above. Never ship an autorun
build (`fixtures/` checks); package only production `dist/` contents.

## Fixture check (synthetic only)
Serve only the two kit fixtures, never the project directory:
```sh
cd fixtures/lumatrail && python3 -m http.server 8765 --bind 127.0.0.1
# visit http://127.0.0.1:8765/fixture.html and /controls.html in the clean profile
```

## Upgrading to 0.30.2
Chats, watches, notices and memory facts are separated per account
(immutable account id, never email). Data from earlier email-keyed
partitions is held aside, not shown to any account: sign in as that
same account, then claim or discard it in Settings → Memory / Settings
→ Data → Watches, where exact counts are previewed first. Only that
account's own partition can be claimed; other accounts' held data
stays held until they sign in. A sync server too old to return an
account id is refused at sign-in — update the server first. Active
runs stop when the signed-in account changes.
