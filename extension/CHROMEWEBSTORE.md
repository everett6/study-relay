# Chrome Web Store Submission & Privacy Reference

This document records the permission justifications, host-access rationale, and data-handling disclosures for **Study Flow Focus** (Manifest V3) for Chrome Web Store review.

## Single Purpose Description

Study Flow Focus has a single purpose: helping users measure time spent on study versus distraction websites by domain and enforce focus-mode site blocking synchronized with their Study Flow schedule.

## Permission Justifications (`manifests/chrome.json`)

| Permission | Justification |
| --- | --- |
| `storage` | Persists user settings (Relay server URL, focus mode, custom blocklist/allowlist, ignored domains), temporary bypass grants, and local per-domain daily usage totals across ephemeral MV3 service worker restarts via `chrome.storage.local`. |
| `tabs` | Reads the active tab's hostname (`extractDomain`) to classify active study vs. distraction dwell time and redirect blocked navigations during active focus sessions to the extension's local `blocked/blocked.html` page. Incognito tabs are skipped. |
| `alarms` | Drives periodic 1-minute foreground dwell flushes (`studyflow-tick`), 2-minute Study Relay state/usage syncs (`studyflow-sync`), and temporary bypass expiry checks without keeping a persistent background process alive. |
| `idle` | Listens for system idle/locked state transitions (`chrome.idle.onStateChanged`) so unattended browser tabs stop accruing active domain usage seconds. |
| `declarativeNetRequest` | Dynamically registers and updates `main_frame` redirect rules (`updateDynamicRules`) to block distracting domains during active focus blocks without inspecting or reading web page content. |

## Host Permissions Justification (`https://*/*`, `http://*/*`)

Broad HTTP/HTTPS host permissions are requested solely for two user-visible functions:
1. **Focus blocking across user-chosen domains:** `declarativeNetRequest` dynamic redirect rules and tab navigation checks must evaluate arbitrary domains configured in the user's blocklist or curated distraction list during active focus periods.
2. **Self-hosted Study Relay sync:** Users configure their own Study Relay endpoint (for example, a Tailscale HTTPS host, local LAN server, or localhost) to synchronize active focus blocks and daily domain totals.

No content scripts are injected into any web page, and no page DOM, cookies, or form fields are ever accessed.

## Privacy & Limited Use Disclosure

- **Domain-only collection:** Only sanitized root hostnames (for example, `khanacademy.org`, `reddit.com`) and coarse 1-hour time buckets are recorded. Schemes, URL paths, query parameters, hash fragments, and page titles are discarded immediately before storage or sync.
- **Incognito exclusion:** Tabs with `incognito === true` are excluded from tracking and usage telemetry.
- **No remote executable code:** All JavaScript is statically bundled into the extension package (`background.js`, `popup/popup.js`, `blocked/blocked.js`, `options/options.js`). There is no `eval`, `new Function`, `innerHTML`, or external script loading.
- **No third-party monetization or sharing:** Usage metrics remain in `chrome.storage.local` and, when enabled by the user, synchronize exclusively to the user's own authenticated Study Relay instance over `X-Relay-Token` / `Authorization: Bearer` headers. Data is never sold, shared with third parties, or used for advertising.
