# Study Flow Focus — Browser Extension

Cross-browser Manifest V3 extension for **Chrome / Chromium**, **Firefox**, and **Safari** that tracks domain-level focus time and enforces distraction blocking synced with your Study Flow schedule.

## Build & Test

From `study-relay/extension`:

```bash
npm run build      # bundles Chrome, Firefox, and Safari into dist/ + web/public/extensions/*.zip
npm run typecheck  # tsc --noEmit
npm test           # runs Vitest unit tests
```

Or from `study-relay`:

```bash
make extension
make test-ext
```

Build outputs:
- Unpacked directories: `extension/dist/chrome/`, `extension/dist/firefox/`, `extension/dist/safari/`
- Zipped packages (clean root `manifest.json`): `extension/dist/study-flow-{chrome,firefox,safari}.zip`
- Hosted downloads served by Study Relay: `web/public/extensions/study-flow-{chrome,firefox,safari}.zip`

## Installing the Extension

### Chrome / Brave / Arc / Edge
1. Download `study-flow-chrome.zip` (or build locally) and unzip it into a folder containing `manifest.json`.
2. Open `chrome://extensions` and enable **Developer mode**.
3. Click **Load unpacked** and select the unzipped folder (or `extension/dist/chrome/`).

### Firefox (121+)
1. Download `study-flow-firefox.zip` (or use `extension/dist/firefox/manifest.json`).
2. Open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on…** and select `study-flow-firefox.zip` or `extension/dist/firefox/manifest.json`.

*(For persistent installation across browser restarts, sign the package via Mozilla Add-ons or use Firefox Developer Edition / Nightly with unsigned add-on loading enabled.)*

### Safari (macOS)
1. On macOS with Xcode installed, run:
   ```bash
   cd extension
   ./safari/build-safari-xcode.sh
   ```
   This converts `dist/safari/` into `./safari-xcode` using `xcrun safari-web-extension-converter`.
2. Open the generated Xcode project, build and run the **Study Flow Focus** host app.
3. In Safari: open **Settings → Extensions** and enable **Study Flow Focus** (for local unsigned builds, first enable **Safari → Settings → Advanced → Show features for web developers**, then **Develop → Allow Unsigned Extensions**).

## Relay URL & Token Setup

1. Click the Study Flow Focus toolbar icon → gear button (or open Extension Options).
2. Set **Relay URL** (default: `http://localhost:8000`, or your LAN/localhost Study Relay origin).
3. Enter your Study Relay API token (`TOKEN` / `STUDY_RELAY_TOKEN` from Study Relay `.env`). The token is stored only in local extension storage (`storage.local`) and never baked into extension bundles or URLs.
4. Click **Test Connection**, then **Save & Sync**.

## Privacy Guarantees

- **Domain-only tracking:** URLs are normalized via `extractDomain()` to strip scheme, paths, query strings, fragments, ports, and `www.`. Full URLs, search queries, and page contents are never logged or transmitted.
- **No incognito tracking:** Private/incognito tabs are ignored.
- **No content injection:** Blocking uses MV3 `declarativeNetRequest` rules and tab navigation checks without injecting scripts into web pages.
- **Strict origin & auth isolation:** Study Relay restricts extension CORS to `chrome-extension://`, `moz-extension://`, and `safari-web-extension://` origins and authenticates requests with your personal Relay token.
