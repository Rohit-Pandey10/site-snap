const IGNORED_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.ico', '.bmp', '.tiff',
  '.pdf', '.zip', '.rar', '.7z', '.tar', '.gz', '.bz2',
  '.mp4', '.webm', '.mov', '.avi', '.mkv', '.mp3', '.wav', '.ogg', '.flac',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.css', '.js', '.mjs', '.cjs', '.map', '.wasm',
  '.json', '.xml', '.rss', '.atom', '.csv', '.txt',
  '.dmg', '.exe', '.msi', '.pkg', '.deb', '.apk', '.ipa',
]);

const TRACKING_PARAMS = new Set([
  'fbclid', 'gclid', 'dclid', 'msclkid', 'mc_cid', 'mc_eid', '_hsenc', '_hsmi',
]);

/**
 * Normalize a link or route relative to a base URL and restrict to the target origin.
 * Returns normalized URL string, or null if external, invalid, or non-HTML asset.
 */
export function normalizeCrawlUrl(rawUrl, currentUrl, targetOrigin) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  if (/^(mailto:|tel:|javascript:|data:|blob:|about:|chrome:)/i.test(trimmed)) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(trimmed, currentUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.origin !== targetOrigin) {
    return null;
  }

  parsed.hash = '';

  for (const key of [...parsed.searchParams.keys()]) {
    if (key.toLowerCase().startsWith('utm_') || TRACKING_PARAMS.has(key.toLowerCase())) {
      parsed.searchParams.delete(key);
    }
  }
  parsed.searchParams.sort();

  if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  }

  const lowerPath = parsed.pathname.toLowerCase();
  const lastDot = lowerPath.lastIndexOf('.');
  const lastSlash = lowerPath.lastIndexOf('/');
  if (lastDot > lastSlash) {
    const ext = lowerPath.slice(lastDot);
    if (IGNORED_EXTENSIONS.has(ext)) {
      return null;
    }
  }

  return parsed.toString();
}

/**
 * Extract route key (pathname + search) for sorting and display.
 */
export function getRouteKey(urlString) {
  try {
    const u = new URL(urlString);
    return `${u.pathname}${u.search}`;
  } catch {
    return urlString;
  }
}

/**
 * Sort captured page objects route-wise: '/' first, then natural alphabetical order.
 */
export function sortPagesByRoute(pages) {
  return [...pages].sort((a, b) => {
    const keyA = getRouteKey(a.url);
    const keyB = getRouteKey(b.url);
    if (keyA === '/' && keyB !== '/') return -1;
    if (keyB === '/' && keyA !== '/') return 1;
    return keyA.localeCompare(keyB, 'en', { numeric: true, sensitivity: 'base' });
  });
}

/**
 * Build a safe, deterministic filename stem for a route.
 */
export function sanitizeRouteSlug(routeKey, index) {
  const prefix = String(index + 1).padStart(2, '0');
  if (!routeKey || routeKey === '/') {
    return `${prefix}_home`;
  }
  const cleaned = routeKey
    .replace(/^\/+/, '')
    .replace(/[/?&=#:]+/g, '_')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 64);

  return `${prefix}_${cleaned || 'page'}`;
}

/**
 * Clean visible innerText into deduplicated, trimmed non-empty lines.
 */
export function cleanVisibleText(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    return { lines: [], text: '' };
  }

  const rawLines = rawText.replace(/\r\n?/g, '\n').split('\n');
  const lines = [];
  let prev = null;

  for (const rawLine of rawLines) {
    const collapsed = rawLine.replace(/[\t\u00A0 ]+/g, ' ').trim();
    if (!collapsed) continue;
    if (collapsed === prev) continue;
    lines.push(collapsed);
    prev = collapsed;
  }

  return {
    lines,
    text: lines.join('\n'),
  };
}

/**
 * Parse <loc> entries from sitemap.xml text and normalize against targetOrigin.
 */
export function parseSitemapXml(xmlText, targetOrigin) {
  if (!xmlText || typeof xmlText !== 'string') return [];
  const results = [];
  const seen = new Set();
  const locRegex = /<loc\b[^>]*>([\s\S]*?)<\/loc>/gi;

  let match;
  while ((match = locRegex.exec(xmlText)) !== null) {
    let raw = match[1].trim();
    raw = raw.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, '$1').trim();
    raw = raw
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'");

    const normalized = normalizeCrawlUrl(raw, targetOrigin, targetOrigin);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      results.push(normalized);
    }
  }

  return results;
}

/**
 * Parse manual extra routes entered by user (one path or URL per line).
 */
export function parseExtraRoutes(rawInput, targetOrigin) {
  if (!rawInput || typeof rawInput !== 'string') return [];
  const results = [];
  const seen = new Set();

  for (const line of rawInput.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const candidate = trimmed.startsWith('/') || /^https?:\/\//i.test(trimmed)
      ? trimmed
      : `/${trimmed}`;
    const normalized = normalizeCrawlUrl(candidate, targetOrigin, targetOrigin);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      results.push(normalized);
    }
  }
  return results;
}

/**
 * Identify repeated shell/chrome lines that appear verbatim across >=60% of routes (min 3 routes).
 * Returns { sharedLines: string[], sharedSet: Set<string> }.
 */
export function extractSharedShellLines(routeGroups) {
  if (!routeGroups || routeGroups.length < 3) {
    return { sharedLines: [], sharedSet: new Set() };
  }

  const threshold = Math.max(3, Math.ceil(routeGroups.length * 0.6));
  const counts = new Map();
  const orderedCandidates = [];

  for (const group of routeGroups) {
    const lines = group.textLines || [];
    const seenInPage = new Set();
    for (const line of lines) {
      if (seenInPage.has(line)) continue;
      seenInPage.add(line);
      if (!counts.has(line)) {
        orderedCandidates.push(line);
        counts.set(line, 1);
      } else {
        counts.set(line, counts.get(line) + 1);
      }
    }
  }

  const sharedLines = orderedCandidates.filter((line) => counts.get(line) >= threshold);
  return {
    sharedLines,
    sharedSet: new Set(sharedLines),
  };
}

function escCell(val) {
  return String(val ?? '—').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
}

/**
 * Group captured page records (which may include desktop + mobile captures per route)
 * into sorted route entries for structured AI evaluation.
 */
export function groupCapturesByRoute(captures) {
  const byUrl = new Map();
  for (const cap of captures) {
    if (!byUrl.has(cap.url)) {
      byUrl.set(cap.url, {
        url: cap.url,
        route: getRouteKey(cap.url),
        title: cap.title || 'Untitled',
        textLines: cap.textLines || [],
        text: cap.text || '',
        semantics: cap.semantics || null,
        captures: [],
      });
    }
    const entry = byUrl.get(cap.url);
    entry.captures.push(cap);
    // Prefer desktop capture for primary text/semantics if available
    if (cap.viewportLabel === 'desktop' || entry.textLines.length === 0) {
      entry.title = cap.title || entry.title;
      entry.textLines = cap.textLines || entry.textLines;
      entry.text = cap.text || entry.text;
      entry.semantics = cap.semantics || entry.semantics;
    }
  }

  return sortPagesByRoute([...byUrl.values()]);
}

/**
 * Build the unified sorted site-text.md document optimized for AI design & code review.
 */
export function buildUnifiedMarkdown({
  origin,
  capturedAt,
  viewports,
  routeGroups,
  sheetNames = [],
  includeIndividualPngs = true,
}) {
  const out = [];
  const vpLabel = Array.isArray(viewports)
    ? viewports.map((v) => `${v}px`).join(' + ')
    : `${viewports}px`;

  out.push(`# Site Capture — ${origin}`);
  out.push('');
  out.push(`- **Captured at:** ${capturedAt}`);
  out.push(`- **Viewports:** ${vpLabel}`);
  out.push(`- **Unique routes:** ${routeGroups.length}`);
  if (sheetNames.length > 0) {
    out.push(`- **Contact sheets:** ${sheetNames.map((n) => `\`${n}\``).join(', ')}`);
  }

  // Detect duplicate <title> tags across routes (helpful SEO/UX audit signal)
  const uniqueTitles = new Set(routeGroups.map((r) => (r.title || '').trim()).filter(Boolean));
  if (routeGroups.length > 1 && uniqueTitles.size === 1) {
    out.push(`- **Title check:** All ${routeGroups.length} routes share the same \`<title>\`: "${[...uniqueTitles][0]}"`);
  }

  out.push('');
  out.push('## Route Index & Audit Signals');
  out.push('');
  out.push('| # | Route | Viewports | Overflow | Broken Img | Unlabeled Btn | Console/Net Err | Typography | Sheet |');
  out.push('| - | ----- | --------- | -------- | ---------- | ------------- | --------------- | ---------- | ----- |');

  for (let i = 0; i < routeGroups.length; i++) {
    const r = routeGroups[i];
    const num = String(i + 1).padStart(2, '0');
    const vpSummary = r.captures
      .map((c) => `${c.viewportWidth}×${c.fullHeight || '?'}`)
      .join(', ');

    const maxOverflow = Math.max(0, ...r.captures.map((c) => c.audit?.horizontalOverflowPx || 0));
    const overflowLabel = maxOverflow > 0 ? `+${maxOverflow}px` : '0px';

    const brokenImgs = Math.max(0, ...r.captures.map((c) => c.audit?.brokenImages || 0));
    const unlabeledBtns = Math.max(0, ...r.captures.map((c) => c.audit?.unlabeledControls || 0));
    const runtimeErrCount = r.captures.reduce(
      (sum, c) => sum + (c.runtimeErrors?.length || 0) + (c.failedRequests?.length || 0),
      0
    );

    const primaryAudit = r.captures[0]?.audit;
    const typoLabel = primaryAudit
      ? `${primaryAudit.h1FontSize || '—'} H1 / ${primaryAudit.bodyFontSize || '—'} ${primaryAudit.bodyFontFamily || ''}`.trim()
      : '—';

    const sheetRefs = r.captures
      .map((c) => c.sheetRef)
      .filter(Boolean)
      .join('; ') || '—';

    out.push(
      `| ${num} | \`${escCell(r.route)}\` | ${escCell(vpSummary)} | ${overflowLabel} | ${brokenImgs} | ${unlabeledBtns} | ${runtimeErrCount} | ${escCell(typoLabel)} | ${escCell(sheetRefs)} |`
    );
  }

  // Shared Shell / Chrome deduplication
  const { sharedLines, sharedSet } = extractSharedShellLines(routeGroups);
  if (sharedLines.length > 0) {
    out.push('');
    out.push('## Shared Shell / Repeated Navigation');
    out.push('');
    out.push('_Lines appearing verbatim across ≥60% of routes (deduplicated from page bodies below to reduce noise):_');
    out.push('');
    out.push('```text');
    out.push(sharedLines.join('\n'));
    out.push('```');
  }

  out.push('');

  for (let i = 0; i < routeGroups.length; i++) {
    const r = routeGroups[i];
    const num = String(i + 1).padStart(2, '0');

    const isAuthWall = r.captures.some((c) => c.authWall);
    out.push('---');
    out.push('');
    out.push(`## ${num}. \`${r.route}\` — ${escCell(r.title)}${isAuthWall ? ' [AUTH WALL]' : ''}`);
    out.push('');
    out.push(`- **URL:** ${r.url}`);

    const captureNotes = [];
    for (const c of r.captures) {
      const vpTag = c.viewportLabel || `${c.viewportWidth}px`;
      const dims = c.fullHeight ? `${c.viewportWidth}×${c.fullHeight}px` : `${c.viewportWidth}px`;
      const parts = [`**${vpTag}:** ${dims}`];
      if (includeIndividualPngs && c.fileName) {
        parts.push(`PNG: \`${c.fileName}\``);
      }
      if (c.sheetRef) {
        parts.push(`Sheet: ${c.sheetRef}`);
      }
      if (c.audit?.expandedScrollContainers > 0) {
        parts.push(`Expanded ${c.audit.expandedScrollContainers} inner scroll pane(s)`);
      }
      if (c.error) {
        parts.push(`Error: ${c.error}`);
      }
      out.push(`- ${parts.join(' | ')}`);
      for (const w of c.warnings || []) {
        captureNotes.push(`[${vpTag}] ${w}`);
      }
    }
    if (captureNotes.length > 0) {
      out.push(`- **Capture notes:** ${captureNotes.join('; ')}`);
    }

    // Semantic outline (headings + interactive controls)
    const sem = r.semantics;
    if (sem) {
      if (sem.headings && sem.headings.length > 0) {
        const headingStr = sem.headings
          .map((h) => `H${h.level}: "${h.text}"`)
          .join(' · ');
        out.push(`- **Headings:** ${headingStr}`);
      }
      if (sem.buttons && sem.buttons.length > 0) {
        out.push(`- **Buttons/CTAs (${sem.buttons.length}):** ${sem.buttons.map((b) => `\`${b}\``).join(', ')}`);
      }
      if (sem.inputs && sem.inputs.length > 0) {
        out.push(`- **Inputs (${sem.inputs.length}):** ${sem.inputs.map((inp) => `\`${inp}\``).join(', ')}`);
      }
    }

    // Per-page audit/runtime issues (only emitted when issues exist)
    const issues = [];
    for (const c of r.captures) {
      const vpTag = c.viewportLabel || `${c.viewportWidth}px`;
      if (c.audit?.horizontalOverflowPx > 0) {
        issues.push(`[${vpTag}] Horizontal overflow: +${c.audit.horizontalOverflowPx}px`);
      }
      if (c.audit?.brokenImages > 0) {
        issues.push(`[${vpTag}] Broken images: ${c.audit.brokenImages}`);
      }
      if (c.audit?.missingAltImages > 0) {
        issues.push(`[${vpTag}] Images missing alt: ${c.audit.missingAltImages}`);
      }
      if (c.audit?.unlabeledControls > 0) {
        issues.push(`[${vpTag}] Unlabeled buttons/controls: ${c.audit.unlabeledControls}`);
      }
      for (const err of c.runtimeErrors || []) {
        issues.push(`[${vpTag}] Console/JS error: ${err}`);
      }
      for (const req of c.failedRequests || []) {
        issues.push(`[${vpTag}] HTTP ${req.status}: ${req.url}`);
      }
    }
    if (issues.length > 0) {
      out.push('- **Issues detected:**');
      for (const issue of issues) {
        out.push(`  - ${issue}`);
      }
    }

    const uniqueLines = sharedSet.size > 0
      ? (r.textLines || []).filter((l) => !sharedSet.has(l))
      : (r.textLines || []);

    out.push('');
    out.push('```text');
    out.push(uniqueLines.length > 0 ? uniqueLines.join('\n') : '(No unique visible text beyond shared shell)');
    out.push('```');
    out.push('');
  }

  return out.join('\n');
}
