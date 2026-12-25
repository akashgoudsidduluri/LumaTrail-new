# Permission justifications — DRAFT for Web Store review

Agent manifest (product build): required `debugger, tabs, sidePanel,
storage, webNavigation, unlimitedStorage, alarms, offscreen, contextMenus,
scripting`; optional `tabGroups, notifications, downloads, downloads.open, identity`;
host `<all_urls>`. Reader: `activeTab, scripting, sidePanel, storage`, no
host permissions, CSP `connect-src 'none'`.

| Permission | Why (single purpose: user-directed browser agent) |
|---|---|
| `debugger` | CDP access to observe/act in tabs the user assigns (accessibility tree, input, screenshots when consented). Only way to reach CDP from an extension. |
| `<all_urls>` host | User can assign any site; agent must read/act there. Data leaves only to the consented model destination. |
| `tabs` | List/open/close/switch the tabs in a conversation; show titles/URLs in panel. |
| `sidePanel` | The chat UI lives in the side panel, per tab. |
| `scripting` | Inject the read-only perception probe / reader extraction into assigned tabs. |
| `webNavigation` | Detect navigation/frame changes to invalidate stale refs and reader sessions. |
| `storage` + `unlimitedStorage` | Settings, consent grants, history, memory facts, watches, vault ciphertext in the local profile. |
| `alarms` | Bounded user-created watch recipes (≥15 min interval, expiry, max runs). |
| `offscreen` | Blob URLs for saved files/reports without a visible page. |
| `contextMenus` | "Ask LumaTrail" on selection/page. |
| `tabGroups` (optional) | Group a conversation's tabs; feature degrades without it. |
| `notifications` (optional) | Watch-trigger alerts; panel history is the fallback. |
| `downloads` / `downloads.open` (optional) | Save briefs/PDFs the user approved; open a saved file on request. |
| `identity` (optional) | OAuth sign-in flows the user starts (Google account chooser for sync/connectors, PKCE, own client ID). Requested only when a connector/sync sign-in is used. |

Review risks to prepare for: `debugger` + `<all_urls>` is the broadest
combination and will draw manual review; the listing/privacy text must
state the consent gate, masking, sign-in handover and no-analytics plainly.
Remote code: none — all code ships in the package; model endpoints are
user-configured data destinations, not code sources.
