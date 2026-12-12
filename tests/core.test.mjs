import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  normalizeCrawlUrl,
  sortPagesByRoute,
  sanitizeRouteSlug,
  cleanVisibleText,
  parseSitemapXml,
  parseExtraRoutes,
  extractSharedShellLines,
  groupCapturesByRoute,
  buildUnifiedMarkdown,
} from '../lib/url-utils.js';
import { buildZip } from '../lib/zip.js';

test('normalizeCrawlUrl restricts to origin, strips hash & tracking, ignores assets', () => {
  const origin = 'http://localhost:3000';
  const base = 'http://localhost:3000/docs';

  assert.equal(normalizeCrawlUrl('/about/', base, origin), 'http://localhost:3000/about');
  assert.equal(normalizeCrawlUrl('/pricing?utm_source=x&plan=pro#faq', base, origin), 'http://localhost:3000/pricing?plan=pro');
  assert.equal(normalizeCrawlUrl('https://external.com/foo', base, origin), null);
  assert.equal(normalizeCrawlUrl('mailto:hi@test.com', base, origin), null);
  assert.equal(normalizeCrawlUrl('/hero.png', base, origin), null);
  assert.equal(normalizeCrawlUrl('/bundle.js', base, origin), null);
  assert.equal(normalizeCrawlUrl('#section', base, origin), null);
});

test('sortPagesByRoute puts root first and sorts naturally', () => {
  const sorted = sortPagesByRoute([
    { url: 'http://localhost:3000/docs/step-10' },
    { url: 'http://localhost:3000/about' },
    { url: 'http://localhost:3000/' },
    { url: 'http://localhost:3000/docs/step-2' },
  ]);
  assert.deepEqual(
    sorted.map((p) => new URL(p.url).pathname),
    ['/', '/about', '/docs/step-2', '/docs/step-10']
  );
});

test('sanitizeRouteSlug produces deterministic safe stems', () => {
  assert.equal(sanitizeRouteSlug('/', 0), '01_home');
  assert.equal(sanitizeRouteSlug('/pricing?tier=pro', 1), '02_pricing_tier_pro');
});

test('cleanVisibleText collapses whitespace and consecutive duplicates', () => {
  const { lines, text } = cleanVisibleText('  Hello   world \n\n  Hello   world \n  Pricing\tPlan \r\n');
  assert.deepEqual(lines, ['Hello world', 'Pricing Plan']);
  assert.equal(text, 'Hello world\nPricing Plan');
});

test('parseSitemapXml extracts and normalizes same-origin URLs', () => {
  const xml = `<?xml version="1.0"?>
    <urlset>
      <url><loc>http://localhost:3000/</loc></url>
      <url><loc><![CDATA[http://localhost:3000/blog?a=1&amp;b=2]]></loc></url>
      <url><loc>https://other.example/skip</loc></url>
    </urlset>`;
  assert.deepEqual(parseSitemapXml(xml, 'http://localhost:3000'), [
    'http://localhost:3000/',
    'http://localhost:3000/blog?a=1&b=2',
  ]);
});

test('parseExtraRoutes resolves paths and URLs', () => {
  const routes = parseExtraRoutes('dashboard\n/settings\nhttps://other.com/x\nhttp://localhost:3000/billing', 'http://localhost:3000');
  assert.deepEqual(routes, [
    'http://localhost:3000/dashboard',
    'http://localhost:3000/settings',
    'http://localhost:3000/billing',
  ]);
});

test('extractSharedShellLines deduplicates repeated navigation lines across >=60% of routes', () => {
  const { sharedLines, sharedSet } = extractSharedShellLines([
    { textLines: ['Nav Brand', 'Dashboard', 'Settings', 'Home Hero'] },
    { textLines: ['Nav Brand', 'Dashboard', 'Settings', 'About Team'] },
    { textLines: ['Nav Brand', 'Dashboard', 'Settings', 'Pricing Plans'] },
    { textLines: ['Nav Brand', 'Dashboard', 'Settings', 'Docs Guide'] },
  ]);
  assert.deepEqual(sharedLines, ['Nav Brand', 'Dashboard', 'Settings']);
  assert.equal(sharedSet.has('Home Hero'), false);
});

test('groupCapturesByRoute + buildUnifiedMarkdown includes audit signals, shared shell, and dual viewports', () => {
  const routeGroups = groupCapturesByRoute([
    {
      url: 'http://localhost:3000/',
      viewportWidth: 1440,
      viewportLabel: 'desktop',
      title: 'App',
      textLines: ['Sidebar', 'Nav', 'Welcome Desktop'],
      text: 'Sidebar\nNav\nWelcome Desktop',
      fileName: 'pages/desktop/01_home.png',
      sheetRef: 'sheets/desktop-sheet-01.png (Tile 1)',
      fullHeight: 1200,
      semantics: {
        headings: [{ level: 1, text: 'Welcome' }],
        buttons: ['Start Free'],
        inputs: ['Email'],
      },
      audit: {
        horizontalOverflowPx: 0,
        brokenImages: 0,
        unlabeledControls: 0,
        h1FontSize: '32px',
        bodyFontSize: '14px',
        bodyFontFamily: 'Inter',
      },
      runtimeErrors: [],
      failedRequests: [],
    },
    {
      url: 'http://localhost:3000/',
      viewportWidth: 390,
      viewportLabel: 'mobile',
      title: 'App',
      textLines: ['Sidebar', 'Nav', 'Welcome Desktop'],
      text: 'Sidebar\nNav\nWelcome Desktop',
      fileName: 'pages/mobile/01_home.png',
      sheetRef: 'sheets/mobile-sheet-01.png (Tile 1)',
      fullHeight: 1950,
      audit: {
        horizontalOverflowPx: 24,
        brokenImages: 0,
        unlabeledControls: 1,
      },
      runtimeErrors: ['TypeError: x is undefined'],
      failedRequests: [{ status: 404, url: '/api/missing' }],
    },
    {
      url: 'http://localhost:3000/about',
      viewportWidth: 1440,
      viewportLabel: 'desktop',
      title: 'App',
      textLines: ['Sidebar', 'Nav', 'About Us'],
      text: 'Sidebar\nNav\nAbout Us',
      fileName: 'pages/desktop/02_about.png',
      sheetRef: 'sheets/desktop-sheet-01.png (Tile 2)',
      fullHeight: 900,
      audit: { horizontalOverflowPx: 0, brokenImages: 0, unlabeledControls: 0 },
      runtimeErrors: [],
      failedRequests: [],
    },
    {
      url: 'http://localhost:3000/pricing',
      viewportWidth: 1440,
      viewportLabel: 'desktop',
      title: 'App',
      textLines: ['Sidebar', 'Nav', 'Pricing Tiers'],
      text: 'Sidebar\nNav\nPricing Tiers',
      fileName: 'pages/desktop/03_pricing.png',
      sheetRef: 'sheets/desktop-sheet-01.png (Tile 3)',
      fullHeight: 900,
      audit: { horizontalOverflowPx: 0, brokenImages: 0, unlabeledControls: 0 },
      runtimeErrors: [],
      failedRequests: [],
    },
  ]);

  const md = buildUnifiedMarkdown({
    origin: 'http://localhost:3000',
    capturedAt: '2026-12-10T15:00:00Z',
    viewports: [1440, 390],
    routeGroups,
    sheetNames: ['sheets/desktop-sheet-01.png', 'sheets/mobile-sheet-01.png'],
  });

  assert.match(md, /## Route Index & Audit Signals/);
  assert.match(md, /## Shared Shell \/ Repeated Navigation/);
  assert.match(md, /All 3 routes share the same `<title>`/);
  assert.match(md, /\+24px/);
  assert.match(md, /Console\/JS error: TypeError: x is undefined/);
  assert.match(md, /HTTP 404: \/api\/missing/);
  assert.match(md, /\*\*Headings:\*\* H1: "Welcome"/);
  assert.match(md, /\*\*Buttons\/CTAs \(1\):\*\* `Start Free`/);
});

test('buildZip creates valid archive verified by unzip -t', async () => {
  const longText = 'Line of text for deflate compression check.\n'.repeat(40);
  const fakePng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3, 4, 5]);
  const zipBytes = await buildZip([
    { name: 'site-text.md', data: longText, compress: true },
    { name: 'pages/01_home.png', data: fakePng, compress: false },
  ]);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sitesnap-zip-'));
  const zipPath = path.join(tmpDir, 'test.zip');
  fs.writeFileSync(zipPath, zipBytes);

  try {
    const out = execFileSync('unzip', ['-t', zipPath], { encoding: 'utf8' });
    assert.match(out, /No errors detected in compressed data/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
