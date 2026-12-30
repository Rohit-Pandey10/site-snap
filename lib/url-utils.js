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
    if (u.hash.startsWith('#view=')) {
      const path = JSON.parse(decodeURIComponent(u.hash.slice(6)));
      return `${u.pathname}${u.search} > ${path.join(' > ')}`;
    }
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

const SENSITIVE_QUERY_KEYS = new Set([
  'token', 'access_token', 'id_token', 'refresh_token',
  'api_key', 'apikey', 'key', 'secret', 'password', 'passwd', 'pwd',
  'code', 'session', 'session_id', 'sid', 'sig', 'signature', 'auth',
]);

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const AUTH_HEADER_TOKEN_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const API_KEY_RE = /\b(?:(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/g;

/**
 * Redact emails, bearer/basic tokens, JWTs, common API keys, and sensitive query params from text.
 */
export function redactSensitiveText(input) {
  if (!input || typeof input !== 'string') return input;
  let out = input;
  out = out.replace(AUTH_HEADER_TOKEN_RE, '$1 [REDACTED_TOKEN]');
  out = out.replace(JWT_RE, '[REDACTED_TOKEN]');
  out = out.replace(API_KEY_RE, '[REDACTED_TOKEN]');
  out = out.replace(EMAIL_RE, '[REDACTED_EMAIL]');
  out = out.replace(/([?&]([a-zA-Z0-9_.-]+)=)([^&\s"'#]+)/g, (match, prefix, key) => {
    if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
      return `${prefix}[REDACTED]`;
    }
    return match;
  });
  return out;
}

/**
 * Redact sensitive query parameter values in a URL string while preserving structure.
 */
export function redactSensitiveUrl(urlString) {
  if (!urlString || typeof urlString !== 'string') return urlString;
  try {
    const u = new URL(urlString);
    let changed = false;
    for (const key of [...u.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        u.searchParams.set(key, '[REDACTED]');
        changed = true;
      }
    }
    const base = changed ? u.toString() : urlString;
    return redactSensitiveText(base);
  } catch {
    return redactSensitiveText(urlString);
  }
}

function decodeXmlLoc(rawLoc) {
  return rawLoc
    .trim()
    .replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, '$1')
    .trim()
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function normalizeSitemapUrl(rawUrl, targetOrigin) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim(), targetOrigin);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.origin !== targetOrigin) return null;
  parsed.hash = '';
  return parsed.toString();
}

/**
 * Parse a sitemap XML document, supporting both <urlset> and <sitemapindex>.
 * Returns { pageUrls: string[], sitemapUrls: string[] }.
 */
export function parseSitemapDocument(xmlText, targetOrigin) {
  if (!xmlText || typeof xmlText !== 'string') {
    return { pageUrls: [], sitemapUrls: [] };
  }

  const pageUrls = [];
  const sitemapUrls = [];
  const seenPages = new Set();
  const seenSitemaps = new Set();

  const sitemapBlockRe = /<sitemap\b[^>]*>([\s\S]*?)<\/sitemap>/gi;
  const locRegex = /<loc\b[^>]*>([\s\S]*?)<\/loc>/gi;

  let hasSitemapBlocks = false;
  let smMatch;
  while ((smMatch = sitemapBlockRe.exec(xmlText)) !== null) {
    hasSitemapBlocks = true;
    const locMatch = /<loc\b[^>]*>([\s\S]*?)<\/loc>/i.exec(smMatch[1]);
    if (!locMatch) continue;
    const normalized = normalizeSitemapUrl(decodeXmlLoc(locMatch[1]), targetOrigin);
    if (normalized && !seenSitemaps.has(normalized)) {
      seenSitemaps.add(normalized);
      sitemapUrls.push(normalized);
    }
  }

  const urlBlockRe = /<url\b[^>]*>([\s\S]*?)<\/url>/gi;
  let hasUrlBlocks = false;
  let urlMatch;
  while ((urlMatch = urlBlockRe.exec(xmlText)) !== null) {
    hasUrlBlocks = true;
    const locMatch = /<loc\b[^>]*>([\s\S]*?)<\/loc>/i.exec(urlMatch[1]);
    if (!locMatch) continue;
    const normalized = normalizeCrawlUrl(decodeXmlLoc(locMatch[1]), targetOrigin, targetOrigin);
    if (normalized && !seenPages.has(normalized)) {
      seenPages.add(normalized);
      pageUrls.push(normalized);
    }
  }

  if (!hasSitemapBlocks && !hasUrlBlocks) {
    let match;
    while ((match = locRegex.exec(xmlText)) !== null) {
      const normalized = normalizeCrawlUrl(decodeXmlLoc(match[1]), targetOrigin, targetOrigin);
      if (normalized && !seenPages.has(normalized)) {
        seenPages.add(normalized);
        pageUrls.push(normalized);
      }
    }
  }

  return { pageUrls, sitemapUrls };
}

/**
 * Parse <loc> entries from sitemap.xml text and normalize against targetOrigin.
 */
export function parseSitemapXml(xmlText, targetOrigin) {
  return parseSitemapDocument(xmlText, targetOrigin).pageUrls;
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
  skippedRoutes = [],
  crawlErrors = [],
  extensionVersion = null,
  captureLoggedOut = false,
  redactText = false,
}) {
  const out = [];
  const vpLabel = Array.isArray(viewports)
    ? viewports.map((v) => `${v}px`).join(' + ')
    : `${viewports}px`;

  out.push(`# Site Capture — ${origin}`);
  out.push('');
  out.push(`- **Captured at:** ${capturedAt}`);
  if (extensionVersion) {
    out.push(`- **SiteSnap version:** ${extensionVersion}`);
  }
  out.push(`- **Session mode:** ${captureLoggedOut ? 'Logged out (incognito window)' : 'Current browser session (may include private data)'}`);
  if (redactText) {
    out.push('- **Text redaction:** Enabled (emails, tokens, and sensitive query params redacted; screenshots are NOT redacted)');
  }
  out.push(`- **Viewports:** ${vpLabel}`);
  out.push(`- **Unique routes:** ${routeGroups.length}`);
  if (skippedRoutes.length > 0) {
    out.push(`- **Skipped routes:** ${skippedRoutes.length}`);
  }
  if (crawlErrors.length > 0) {
    out.push(`- **Crawl errors:** ${crawlErrors.length}`);
  }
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

    const primaryLines = r.textLines || [];
    const primarySet = new Set(primaryLines);
    const uniqueLines = sharedSet.size > 0
      ? primaryLines.filter((l) => !sharedSet.has(l))
      : primaryLines;

    out.push('');
    out.push('```text');
    out.push(uniqueLines.length > 0 ? uniqueLines.join('\n') : '(No unique visible text beyond shared shell)');
    out.push('```');

    for (const c of r.captures) {
      if (c.viewportLabel === 'desktop' && r.captures.length > 1) continue;
      if (c.textLines === r.textLines) continue;
      const extraLines = [];
      const seenExtra = new Set();
      for (const line of c.textLines || []) {
        if (primarySet.has(line) || sharedSet.has(line) || seenExtra.has(line)) continue;
        seenExtra.add(line);
        extraLines.push(line);
      }
      if (extraLines.length > 0) {
        const vpTag = c.viewportLabel || `${c.viewportWidth}px`;
        out.push('');
        out.push(`**[${vpTag}] Additional visible text:**`);
        out.push('');
        out.push('```text');
        out.push(extraLines.join('\n'));
        out.push('```');
      }
    }
    out.push('');
  }

  if (skippedRoutes.length > 0) {
    out.push('---');
    out.push('');
    out.push('## Skipped Routes');
    out.push('');
    out.push('| Route / URL | Reason |');
    out.push('| ----------- | ------ |');
    for (const s of skippedRoutes) {
      const display = redactText ? redactSensitiveUrl(s.url) : s.url;
      out.push(`| \`${escCell(display)}\` | ${escCell(s.reason)} |`);
    }
    out.push('');
  }

  if (crawlErrors.length > 0) {
    out.push('---');
    out.push('');
    out.push('## Crawl Errors');
    out.push('');
    out.push('| Route / URL | Error |');
    out.push('| ----------- | ----- |');
    for (const e of crawlErrors) {
      const displayUrl = redactText ? redactSensitiveUrl(e.url) : e.url;
      const displayMsg = redactText ? redactSensitiveText(e.message) : e.message;
      out.push(`| \`${escCell(displayUrl)}\` | ${escCell(displayMsg)} |`);
    }
    out.push('');
  }

  return out.join('\n');
}
