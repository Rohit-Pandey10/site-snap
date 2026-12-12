# SiteSnap (`site-snap-zip`) — Architecture Map

Manifest V3 Chrome Extension that crawls same-origin routes in a dedicated background window, expands inner dashboard scroll containers for unclipped full-page captures, collects DOM & runtime audit signals, renders sharp desktop/mobile contact sheets, deduplicates repeated navigation in `site-text.md`, and downloads a single `.zip`.

## Directory & Files
- `manifest.json` — MV3 manifest (`activeTab`, `tabs`, `scripting`, `storage`, `debugger`, `offscreen`, `downloads`, `<all_urls>`).
- `background.js` — Service worker orchestrating dual/single-viewport crawl state, dedicated popup window, `sitemap.xml` discovery, inner scroll-container expansion/restoration, `chrome.debugger` full-page screenshot capture + `Runtime`/`Network` error tracking (with `captureVisibleTab` scroll-stitch fallback), and offscreen coordination.
- `offscreen.html` / `offscreen.js` — Offscreen document storing PNG bytes in memory, rendering viewport-grouped contact sheets (`960px` 2×2 desktop / `420px` 4-col mobile), assembling `site-text.md` + `manifest-capture.json` + images into a `.zip` via `lib/zip.js`, and creating download `Blob` URLs.
- `lib/url-utils.js` — URL normalization, route sorting, shared-shell line deduplication, audit table + semantic Markdown assembly.
- `lib/zip.js` — Zero-dependency standard ZIP builder supporting STORE (`0`) and `CompressionStream('deflate-raw')` DEFLATE (`8`) with CRC32.
- `popup.html` / `popup.css` / `popup.js` — Compact `390px` toolbar popup UI with `Desktop + Mobile` default preset, live progress across viewports, stop-and-zip, and re-download bar.
- `icons/` — Extension icons (`16`, `32`, `48`, `128`).
- `tests/` — Node unit tests (`core.test.mjs`) validating URL utilities, shell deduplication, audit Markdown, and ZIP archive integrity (`unzip -t`).
