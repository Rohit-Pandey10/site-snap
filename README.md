# SiteSnap — Site Capture & Zip

Manifest V3 Chrome Extension built for vibecoding design & functional reviews. Crawls same-origin routes in a dedicated background window, expands inner dashboard scroll panes so content isn't clipped, captures desktop + mobile screenshots, collects DOM/runtime audit telemetry, builds crisp stitched contact sheets, deduplicates shared navigation in `site-text.md`, and downloads everything in one `.zip`.

## Stack
- Chrome Extension (Manifest V3, Service Worker, Offscreen Document, Chrome Debugger / CDP)
- Vanilla JavaScript (ES Modules), HTML, CSS
- Node.js built-in test runner (`node --test`) for unit tests in `tests/`

## Install in Chrome (Unpacked)
1. Clone this repository.
2. Open `chrome://extensions` in Chrome.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the cloned folder (if already loaded, click the **Reload** icon on the extension card).

## Running Tests
```bash
npm test
# or directly:
node --test tests/core.test.mjs
```

## What’s Inside the Exported ZIP
- `site-text.md` — Route index & UI/accessibility audit table (`Overflow`, `Broken Img`, `Unlabeled Btn`, `Console/Net Err`, `Typography`), deduplicated `Shared Shell / Repeated Navigation`, semantic headings/buttons/inputs per route, and unique visible page text.
- `sheets/desktop-sheet-01.png` & `sheets/mobile-sheet-01.png` — High-resolution stitched contact sheets (default `2×2` at `960px` tile width for desktop, `4`-column at `420px` for mobile).
- `pages/desktop/*.png` & `pages/mobile/*.png` — Full-page PNGs with inner scroll-container expansion.
- `manifest-capture.json` — Machine-readable route, semantic, audit, and error metadata.
