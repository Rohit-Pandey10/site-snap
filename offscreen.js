import {
  sanitizeRouteSlug,
  getRouteKey,
  groupCapturesByRoute,
  buildUnifiedMarkdown,
} from './lib/url-utils.js';
import { buildZip } from './lib/zip.js';

let capturedPages = [];
let activeBlobUrls = [];

function registerBlobUrl(blob) {
  const url = URL.createObjectURL(blob);
  activeBlobUrls.push(url);
  return url;
}

function revokeAllBlobUrls() {
  for (const url of activeBlobUrls) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore
    }
  }
  activeBlobUrls = [];
}

function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function dataUrlToBlob(dataUrl) {
  const commaIdx = dataUrl.indexOf(',');
  const header = dataUrl.slice(0, commaIdx);
  const b64 = dataUrl.slice(commaIdx + 1);
  const mimeMatch = /data:([^;]+)/.exec(header);
  const mime = mimeMatch ? mimeMatch[1] : 'image/png';
  return new Blob([base64ToUint8Array(b64)], { type: mime });
}

function canvasToPngUint8Array(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(async (blob) => {
      if (!blob) {
        reject(new Error('Canvas failed to export PNG blob'));
        return;
      }
      const buf = await blob.arrayBuffer();
      resolve(new Uint8Array(buf));
    }, 'image/png');
  });
}

async function stitchSlicesToPngBytes({ slices, viewportWidth, viewportHeight, fullHeight }) {
  const canvas = document.createElement('canvas');
  canvas.width = viewportWidth;
  canvas.height = Math.min(Math.max(fullHeight, viewportHeight), 16000);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  for (const slice of slices) {
    const blob = dataUrlToBlob(slice.dataUrl);
    const bmp = await createImageBitmap(blob);
    try {
      const scale = bmp.width / viewportWidth;
      const drawHeight = Math.round(bmp.height / scale);
      ctx.drawImage(bmp, 0, 0, bmp.width, bmp.height, 0, slice.scrollY, viewportWidth, drawHeight);
    } finally {
      bmp.close();
    }
  }

  return canvasToPngUint8Array(canvas);
}

function truncateText(ctx, text, maxWidth) {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let out = text;
  while (out.length > 3 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

async function renderContactSheetsForViewport(
  captures,
  { origin, viewportLabel, viewportWidth, tilesPerSheet, multiViewport, includeIndividualPngs }
) {
  const withPng = captures.filter((c) => c.pngBytes && c.pngBytes.byteLength > 0);
  if (withPng.length === 0) return [];

  const isMobile = viewportWidth <= 480;
  const cols = isMobile ? 4 : tilesPerSheet <= 4 ? 2 : 3;
  const batchSize = isMobile ? Math.max(4, tilesPerSheet <= 4 ? 4 : 8) : tilesPerSheet;
  const tileWidth = isMobile ? 420 : cols === 2 ? 960 : 760;
  const maxTileImgHeight = isMobile ? 1600 : 1850;
  const tileHeaderH = 44;
  const pad = 32;
  const gap = 24;
  const sheetHeaderH = 58;

  const sheets = [];
  const totalSheets = Math.ceil(withPng.length / batchSize);
  const prefix = multiViewport ? `sheets/${viewportLabel}-sheet` : 'sheets/contact-sheet';

  for (let s = 0; s < totalSheets; s++) {
    const batch = withPng.slice(s * batchSize, (s + 1) * batchSize);
    const sheetName = `${prefix}-${String(s + 1).padStart(2, '0')}.png`;

    const prepared = [];
    for (let idx = 0; idx < batch.length; idx++) {
      const cap = batch[idx];
      const bmp = await createImageBitmap(new Blob([cap.pngBytes], { type: 'image/png' }));
      const scale = tileWidth / bmp.width;
      const fullScaledH = Math.max(120, Math.round(bmp.height * scale));
      const drawImgH = Math.min(fullScaledH, maxTileImgHeight);
      const croppedPx = fullScaledH > maxTileImgHeight
        ? Math.round((fullScaledH - maxTileImgHeight) / scale)
        : 0;

      cap.sheetRef = `${sheetName} (Tile ${idx + 1})`;
      prepared.push({
        cap,
        bmp,
        scale,
        drawImgH,
        croppedPx,
        tileTotalH: tileHeaderH + drawImgH,
      });
    }

    const rows = [];
    for (let i = 0; i < prepared.length; i += cols) {
      const rowItems = prepared.slice(i, i + cols);
      const rowHeight = Math.max(...rowItems.map((item) => item.tileTotalH));
      rows.push({ items: rowItems, height: rowHeight });
    }

    const activeCols = Math.min(cols, prepared.length);
    const canvasWidth = pad * 2 + activeCols * tileWidth + Math.max(0, activeCols - 1) * gap;
    const rowsTotalHeight = rows.reduce((sum, r) => sum + r.height, 0) + Math.max(0, rows.length - 1) * gap;
    const canvasHeight = pad + sheetHeaderH + 16 + rowsTotalHeight + pad;

    const canvas = document.createElement('canvas');
    canvas.width = canvasWidth;
    canvas.height = canvasHeight;
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#f3f4f6';
    ctx.fillRect(0, 0, canvasWidth, canvasHeight);

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(pad, pad, canvasWidth - pad * 2, sheetHeaderH);
    ctx.strokeStyle = '#d1d5db';
    ctx.lineWidth = 1;
    ctx.strokeRect(pad + 0.5, pad + 0.5, canvasWidth - pad * 2 - 1, sheetHeaderH - 1);

    ctx.fillStyle = '#111827';
    ctx.font = '600 18px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.textBaseline = 'middle';
    const headerTitle = `${origin}  —  ${viewportLabel.toUpperCase()} Sheet ${s + 1} of ${totalSheets}`;
    ctx.fillText(headerTitle, pad + 18, pad + sheetHeaderH / 2);

    ctx.fillStyle = '#4b5563';
    ctx.font = '500 14px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'right';
    ctx.fillText(`${batch.length} pages · ${viewportWidth}px viewport`, canvasWidth - pad - 18, pad + sheetHeaderH / 2);
    ctx.textAlign = 'left';

    let y = pad + sheetHeaderH + 16;
    for (const row of rows) {
      for (let c = 0; c < row.items.length; c++) {
        const item = row.items[c];
        const x = pad + c * (tileWidth + gap);

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(x, y, tileWidth, item.tileTotalH);

        ctx.fillStyle = '#18181b';
        ctx.fillRect(x, y, tileWidth, tileHeaderH);

        const routeLabel = `${String(item.cap.routeIndex + 1).padStart(2, '0')} · ${getRouteKey(item.cap.url)}`;
        ctx.fillStyle = '#ffffff';
        ctx.font = '600 14px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.textBaseline = 'middle';
        ctx.fillText(truncateText(ctx, routeLabel, tileWidth - 140), x + 14, y + tileHeaderH / 2);

        const overflowFlag = item.cap.audit?.horizontalOverflowPx > 0 ? ' · OVFL' : '';
        const dimLabel = `${item.cap.viewportWidth}×${item.cap.fullHeight}${overflowFlag}`;
        ctx.fillStyle = item.cap.audit?.horizontalOverflowPx > 0 ? '#fca5a5' : '#a1a1aa';
        ctx.font = '500 12px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.textAlign = 'right';
        ctx.fillText(dimLabel, x + tileWidth - 14, y + tileHeaderH / 2);
        ctx.textAlign = 'left';

        const srcH = Math.round(item.drawImgH / item.scale);
        ctx.drawImage(
          item.bmp,
          0,
          0,
          item.bmp.width,
          Math.min(item.bmp.height, srcH),
          x,
          y + tileHeaderH,
          tileWidth,
          item.drawImgH
        );

        if (item.croppedPx > 0) {
          const badgeH = 32;
          const badgeY = y + tileHeaderH + item.drawImgH - badgeH;
          ctx.fillStyle = 'rgba(24, 24, 27, 0.9)';
          ctx.fillRect(x, badgeY, tileWidth, badgeH);
          ctx.fillStyle = '#f4f4f5';
          ctx.font = '500 12px ui-monospace, SFMono-Regular, Menlo, monospace';
          const note = includeIndividualPngs
            ? `+${item.croppedPx}px below — see ${item.cap.fileName}`
            : `+${item.croppedPx}px below (cropped on sheet)`;
          ctx.fillText(truncateText(ctx, note, tileWidth - 28), x + 14, badgeY + badgeH / 2);
        }

        ctx.strokeStyle = '#d1d5db';
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, y + 0.5, tileWidth - 1, item.tileTotalH - 1);

        item.bmp.close();
      }
      y += row.height + gap;
    }

    const sheetBytes = await canvasToPngUint8Array(canvas);
    sheets.push({ name: sheetName, data: sheetBytes });
  }

  return sheets;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') return false;

  (async () => {
    switch (message.type) {
      case 'RESET_SESSION': {
        capturedPages = [];
        revokeAllBlobUrls();
        sendResponse({ ok: true });
        break;
      }

      case 'ADD_PAGE': {
        const p = message.payload;
        const pngBytes = p.pngBase64 ? base64ToUint8Array(p.pngBase64) : null;
        capturedPages.push({
          url: p.url,
          viewportWidth: p.viewportWidth,
          viewportLabel: p.viewportLabel || `${p.viewportWidth}px`,
          title: p.title,
          text: p.text,
          textLines: p.textLines,
          semantics: p.semantics || null,
          audit: p.audit || null,
          runtimeErrors: p.runtimeErrors || [],
          failedRequests: p.failedRequests || [],
          fullHeight: p.fullHeight,
          rawFullHeight: p.rawFullHeight ?? p.fullHeight,
          captureMethod: p.captureMethod || 'debugger',
          truncated: Boolean(p.truncated),
          timedOut: Boolean(p.timedOut),
          authWall: Boolean(p.authWall),
          warnings: Array.isArray(p.warnings) ? p.warnings : [],
          error: p.error || null,
          pngBytes,
        });
        sendResponse({ ok: true, count: capturedPages.length });
        break;
      }

      case 'ADD_PAGE_SLICES': {
        const p = message.payload;
        let pngBytes = null;
        let error = p.error || null;
        try {
          if (p.slices && p.slices.length > 0) {
            pngBytes = await stitchSlicesToPngBytes(p);
          }
        } catch (err) {
          error = err?.message || 'Scroll-stitch failed';
        }
        capturedPages.push({
          url: p.url,
          viewportWidth: p.viewportWidth,
          viewportLabel: p.viewportLabel || `${p.viewportWidth}px`,
          title: p.title,
          text: p.text,
          textLines: p.textLines,
          semantics: p.semantics || null,
          audit: p.audit || null,
          runtimeErrors: p.runtimeErrors || [],
          failedRequests: p.failedRequests || [],
          fullHeight: p.fullHeight,
          rawFullHeight: p.rawFullHeight ?? p.fullHeight,
          captureMethod: p.captureMethod || 'scroll-stitch',
          truncated: Boolean(p.truncated),
          timedOut: Boolean(p.timedOut),
          authWall: Boolean(p.authWall),
          warnings: Array.isArray(p.warnings) ? p.warnings : [],
          error,
          pngBytes,
        });
        sendResponse({ ok: true, count: capturedPages.length });
        break;
      }

      case 'FINALIZE_ZIP': {
        const opts = message.payload;
        const exportMode = opts.exportMode || 'both'; // 'both' | 'direct' | 'zip'
        const wantZip = exportMode === 'both' || exportMode === 'zip';
        const wantDirect = exportMode === 'both' || exportMode === 'direct';

        const routeGroups = groupCapturesByRoute(capturedPages);
        const vpGroups = new Map();

        const usedNames = new Set();
        const multiViewport = new Set(capturedPages.map((c) => c.viewportLabel)).size > 1;

        routeGroups.forEach((group, routeIdx) => {
          const stem = sanitizeRouteSlug(group.route, routeIdx);
          for (const cap of group.captures) {
            cap.routeIndex = routeIdx;
            cap.sheetRef = null;
            const folder = multiViewport ? `pages/${cap.viewportLabel}` : 'pages';
            let fileName = `${folder}/${stem}.png`;
            let dup = 2;
            while (usedNames.has(fileName)) {
              fileName = `${folder}/${stem}_${dup++}.png`;
            }
            usedNames.add(fileName);
            cap.fileName = fileName;

            if (!vpGroups.has(cap.viewportLabel)) {
              vpGroups.set(cap.viewportLabel, {
                viewportLabel: cap.viewportLabel,
                viewportWidth: cap.viewportWidth,
                captures: [],
              });
            }
            vpGroups.get(cap.viewportLabel).captures.push(cap);
          }
        });

        let sheetEntries = [];
        if (opts.includeContactSheets) {
          for (const vpGroup of vpGroups.values()) {
            const sheets = await renderContactSheetsForViewport(vpGroup.captures, {
              origin: opts.origin,
              viewportLabel: vpGroup.viewportLabel,
              viewportWidth: vpGroup.viewportWidth,
              tilesPerSheet: Number(opts.tilesPerSheet) || 4,
              multiViewport,
              includeIndividualPngs: Boolean(opts.includeIndividualPngs),
            });
            sheetEntries.push(...sheets);
          }
        }

        const capturedAt = new Date().toISOString();
        const markdown = buildUnifiedMarkdown({
          origin: opts.origin,
          capturedAt,
          viewports: opts.viewports || [1440],
          routeGroups,
          sheetNames: sheetEntries.map((s) => s.name),
          includeIndividualPngs: Boolean(opts.includeIndividualPngs),
        });

        const safeHost = new URL(opts.origin).hostname.replace(/[^a-zA-Z0-9.-]+/g, '_');
        const stamp = capturedAt.replace(/[:.]/g, '-').slice(0, 19);
        const folderPrefix = `SiteSnap/${safeHost}-${stamp}`;

        revokeAllBlobUrls();

        let zipBlobUrl = null;
        let zipSizeBytes = 0;
        const filename = `${safeHost}-sitesnap-${stamp}.zip`;

        if (wantZip) {
          const manifestData = {
            origin: opts.origin,
            capturedAt,
            viewports: opts.viewports || [1440],
            totalRoutes: routeGroups.length,
            totalCaptures: capturedPages.length,
            skippedRoutes: Array.isArray(opts.skippedRoutes) ? opts.skippedRoutes : [],
            contactSheets: sheetEntries.map((s) => s.name),
            routes: routeGroups.map((r, idx) => ({
              index: idx + 1,
              route: r.route,
              url: r.url,
              title: r.title,
              authWall: r.captures.some((c) => c.authWall),
              semantics: r.semantics,
              captures: r.captures.map((c) => ({
                viewportLabel: c.viewportLabel,
                viewportWidth: c.viewportWidth,
                fullHeight: c.fullHeight,
                rawFullHeight: c.rawFullHeight,
                captureMethod: c.captureMethod,
                truncated: c.truncated,
                timedOut: c.timedOut,
                authWall: c.authWall,
                warnings: c.warnings,
                fileName: opts.includeIndividualPngs && c.pngBytes ? c.fileName : null,
                sheetRef: c.sheetRef,
                audit: c.audit,
                runtimeErrors: c.runtimeErrors,
                failedRequests: c.failedRequests,
                error: c.error,
              })),
            })),
          };

          const zipEntries = [
            { name: 'site-text.md', data: markdown, compress: true },
            { name: 'manifest-capture.json', data: JSON.stringify(manifestData, null, 2), compress: true },
          ];

          for (const sheet of sheetEntries) {
            zipEntries.push({ name: sheet.name, data: sheet.data, compress: false });
          }

          if (opts.includeIndividualPngs) {
            for (const group of routeGroups) {
              for (const cap of group.captures) {
                if (cap.pngBytes && cap.pngBytes.byteLength > 0) {
                  zipEntries.push({ name: cap.fileName, data: cap.pngBytes, compress: false });
                }
              }
            }
          }

          const zipBytes = await buildZip(zipEntries);
          const zipBlob = new Blob([zipBytes], { type: 'application/zip' });
          zipBlobUrl = registerBlobUrl(zipBlob);
          zipSizeBytes = zipBytes.byteLength;
        }

        // Direct unzipped AI-ready files (site-text.md + contact sheets) for drag-and-drop into Gemini/ChatGPT
        const directFiles = [];
        if (wantDirect) {
          const mdBlobUrl = registerBlobUrl(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
          directFiles.push({
            blobUrl: mdBlobUrl,
            filename: `${folderPrefix}/site-text.md`,
          });
          for (const sheet of sheetEntries) {
            const baseName = sheet.name.split('/').pop();
            const pngUrl = registerBlobUrl(new Blob([sheet.data], { type: 'image/png' }));
            directFiles.push({
              blobUrl: pngUrl,
              filename: `${folderPrefix}/${baseName}`,
            });
          }
        }

        capturedPages = [];

        sendResponse({
          ok: true,
          blobUrl: zipBlobUrl,
          filename,
          folderPrefix,
          directFiles,
          textMarkdown: markdown,
          zipSizeBytes,
          pageCount: routeGroups.length,
          sheetCount: sheetEntries.length,
        });
        break;
      }

      default:
        sendResponse({ ok: false, error: `Unknown offscreen command: ${message.type}` });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: err?.message || String(err) });
  });

  return true;
});
