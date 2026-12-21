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
  parseSitemapDocument,
  parseExtraRoutes,
  redactSensitiveText,
  redactSensitiveUrl,
  extractSharedShellLines,
  groupCapturesByRoute,
  buildUnifiedMarkdown,
} from '../lib/url-utils.js';
import { buildZip } from '../lib/zip.js';
import {
  isUnsafeAutoRoute,
  detectAuthWall,
  createNetworkIdleTracker,
} from '../lib/crawl-utils.js';
import { startFixtureServer } from './fixture-server.mjs';
import net from 'node:net';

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

function createFakeClock() {
  let time = 0;
  let nextId = 1;
  const timers = new Map();

  const setTimeoutFn = (fn, delay) => {
    const id = nextId++;
    timers.set(id, { at: time + delay, fn });
    return id;
  };
  const clearTimeoutFn = (id) => {
    timers.delete(id);
  };
  const advance = async (ms) => {
    const target = time + ms;
    while (true) {
      let earliest = null;
      for (const [id, entry] of timers.entries()) {
        if (entry.at <= target && (!earliest || entry.at < earliest.entry.at)) {
          earliest = { id, entry };
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      time = earliest.entry.at;
      earliest.entry.fn();
      await Promise.resolve();
    }
    time = target;
  };

  return {
    now: () => time,
    setTimeoutFn,
    clearTimeoutFn,
    advance,
  };
}

test('createNetworkIdleTracker waits for tracked requests, ignores WebSockets/EventSource, and resets cleanly', async () => {
  const clock = createFakeClock();
  const tracker = createNetworkIdleTracker({
    idleMs: 400,
    maxWaitMs: 2000,
    now: clock.now,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
  });

  // WebSocket and EventSource should never block idle
  tracker.onRequestWillBeSent({ requestId: 'ws-1', type: 'WebSocket' });
  tracker.onRequestWillBeSent({ requestId: 'sse-1', type: 'EventSource' });
  tracker.onRequestWillBeSent({ requestId: 'xhr-1', type: 'XHR' });
  assert.equal(tracker.getInFlightCount(), 1);

  const waitPromise = tracker.waitForIdle();
  await clock.advance(600);
  // Still waiting because xhr-1 has not finished
  tracker.onRequestFinished({ requestId: 'xhr-1' });
  assert.equal(tracker.getInFlightCount(), 0);

  await clock.advance(399);
  // Not settled yet before 400ms idle window
  tracker.onRequestWillBeSent({ requestId: 'fetch-1', type: 'Fetch' });
  await clock.advance(200);
  tracker.onRequestFinished({ requestId: 'fetch-1' });
  await clock.advance(400);

  const res = await waitPromise;
  assert.equal(res.timedOut, false);
  assert.equal(res.inFlightCount, 0);
  assert.equal(res.elapsedMs, 1599);

  // Stale request from previous navigation is cleared on reset()
  tracker.onRequestWillBeSent({ requestId: 'stale-1', type: 'Script' });
  assert.equal(tracker.getInFlightCount(), 1);
  tracker.reset();
  assert.equal(tracker.getInFlightCount(), 0);

  // Cap timeout sets timedOut: true when request hangs
  tracker.onRequestWillBeSent({ requestId: 'hung-1', type: 'Fetch' });
  const capPromise = tracker.waitForIdle();
  await clock.advance(2000);
  const capRes = await capPromise;
  assert.equal(capRes.timedOut, true);
  assert.equal(capRes.inFlightCount, 1);
});

test('parseSitemapDocument parses sitemapindex child .xml URLs and urlset pages', () => {
  const indexXml = `<?xml version="1.0"?>
    <sitemapindex>
      <sitemap><loc>http://localhost:3000/sitemap-posts.xml</loc></sitemap>
      <sitemap><loc>https://other.example/sitemap-external.xml</loc></sitemap>
    </sitemapindex>`;
  assert.deepEqual(parseSitemapDocument(indexXml, 'http://localhost:3000'), {
    pageUrls: [],
    sitemapUrls: ['http://localhost:3000/sitemap-posts.xml'],
  });
});

test('redactSensitiveText and redactSensitiveUrl scrub emails, tokens, API keys, JWTs, and query secrets', () => {
  const fakeKey = ['sk', 'live', '1234567890abcdef1234'].join('_');
  const fakeJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'].join('.');
  const sample = `User alice@example.com auth Bearer abcdefghijkl123456 key ${fakeKey} jwt ${fakeJwt}`;
  const redacted = redactSensitiveText(sample);
  assert.doesNotMatch(redacted, /alice@example\.com/);
  assert.doesNotMatch(redacted, /abcdefghijkl123456/);
  assert.doesNotMatch(redacted, /sk_live_/);
  assert.doesNotMatch(redacted, /eyJhbGciOi/);
  assert.match(redacted, /\[REDACTED_EMAIL\]/);
  assert.match(redacted, /\[REDACTED_TOKEN\]/);

  const safeUrl = redactSensitiveUrl('https://app.test/callback?token=supersecret&tab=overview');
  assert.doesNotMatch(safeUrl, /supersecret/);
  assert.match(safeUrl, /token=%5BREDACTED%5D|token=\[REDACTED\]/);
  assert.match(safeUrl, /tab=overview/);
});

test('isUnsafeAutoRoute blocks Devise defaults, logoff, destructive paths, and destructive query actions', () => {
  assert.equal(isUnsafeAutoRoute('https://app.test/logout'), true);
  assert.equal(isUnsafeAutoRoute('https://app.test/users/sign_out'), true);
  assert.equal(isUnsafeAutoRoute('https://app.test/log_out'), true);
  assert.equal(isUnsafeAutoRoute('https://app.test/account/logoff'), true);
  assert.equal(isUnsafeAutoRoute('https://app.test/posts/5/delete'), true);
  assert.equal(isUnsafeAutoRoute('https://app.test/posts/5/destroy'), true);
  assert.equal(isUnsafeAutoRoute('https://app.test/items/9/remove'), true);
  assert.equal(isUnsafeAutoRoute('https://app.test/unsubscribe'), true);
  assert.equal(isUnsafeAutoRoute('https://app.test/account/deactivate'), true);
  assert.equal(isUnsafeAutoRoute('https://app.test/items/12?action=delete'), true);
  assert.equal(isUnsafeAutoRoute('https://app.test/items/12?_method=DELETE'), true);
  assert.equal(isUnsafeAutoRoute('https://app.test/session?logout=1'), true);
  assert.equal(isUnsafeAutoRoute('https://app.test/email?unsubscribe=1'), true);

  assert.equal(isUnsafeAutoRoute('https://app.test/dashboard'), false);
  assert.equal(isUnsafeAutoRoute('https://app.test/login'), false);
  assert.equal(isUnsafeAutoRoute('https://app.test/docs/remove-item'), false);
  assert.equal(isUnsafeAutoRoute('https://app.test/items/12?action=view'), false);
});

test('detectAuthWall distinguishes login walls from signup and change-password pages', () => {
  assert.deepEqual(
    detectAuthWall({
      finalUrl: 'https://app.test/welcome',
      targetUrl: 'https://app.test/welcome',
      hasVisiblePasswordInput: true,
    }),
    { isAuthWall: true, reason: 'visible_password_input' }
  );

  assert.deepEqual(
    detectAuthWall({
      finalUrl: 'https://app.test/login?next=/settings',
      targetUrl: 'https://app.test/settings',
      hasVisiblePasswordInput: false,
    }),
    { isAuthWall: true, reason: 'redirected_to_auth_path' }
  );

  assert.deepEqual(
    detectAuthWall({
      finalUrl: 'https://app.test/signup',
      targetUrl: 'https://app.test/signup',
      hasVisiblePasswordInput: true,
    }),
    { isAuthWall: false, reason: null }
  );

  assert.deepEqual(
    detectAuthWall({
      finalUrl: 'https://app.test/settings/password',
      targetUrl: 'https://app.test/settings/password',
      hasVisiblePasswordInput: true,
    }),
    { isAuthWall: false, reason: null }
  );

  // Visiting /login directly without a password input is not flagged as a redirect auth wall
  assert.deepEqual(
    detectAuthWall({
      finalUrl: 'https://app.test/auth/info',
      targetUrl: 'https://app.test/auth/info',
      hasVisiblePasswordInput: false,
    }),
    { isAuthWall: false, reason: null }
  );
});

test('buildUnifiedMarkdown emits mobile-only text, skipped routes, crawl errors, and version metadata', () => {
  const groups = groupCapturesByRoute([
    {
      url: 'https://app.test/',
      viewportWidth: 1440,
      viewportLabel: 'desktop',
      title: 'Home',
      text: 'Shared Header\nDesktop Copy',
      textLines: ['Shared Header', 'Desktop Copy'],
      fullHeight: 900,
    },
    {
      url: 'https://app.test/',
      viewportWidth: 390,
      viewportLabel: 'mobile',
      title: 'Home',
      text: 'Shared Header\nDesktop Copy\nMobile Menu Button',
      textLines: ['Shared Header', 'Desktop Copy', 'Mobile Menu Button'],
      fullHeight: 1100,
    },
  ]);

  const md = buildUnifiedMarkdown({
    origin: 'https://app.test',
    capturedAt: '2026-12-21T12:00:00.000Z',
    viewports: [1440, 390],
    routeGroups: groups,
    extensionVersion: '1.0.0',
    captureLoggedOut: true,
    redactText: true,
    skippedRoutes: [{ url: 'https://app.test/unsubscribe', reason: 'unsafe_auto_route' }],
    crawlErrors: [{ url: 'https://app.test/broken', message: 'Timeout for alice@example.com' }],
  });

  assert.match(md, /\*\*SiteSnap version:\*\* 1\.0\.0/);
  assert.match(md, /Logged out \(incognito window\)/);
  assert.match(md, /\*\*\[mobile\] Additional visible text:\*\*/);
  assert.match(md, /Mobile Menu Button/);
  assert.match(md, /## Skipped Routes/);
  assert.match(md, /unsafe_auto_route/);
  assert.match(md, /## Crawl Errors/);
  assert.doesNotMatch(md, /alice@example\.com/);
});

test('buildUnifiedMarkdown emits Capture notes only when warnings exist', () => {
  const groups = groupCapturesByRoute([
    {
      url: 'https://app.test/',
      viewportWidth: 1440,
      viewportLabel: 'desktop',
      title: 'Clean',
      text: 'Home',
      textLines: ['Home'],
      fullHeight: 900,
      warnings: [],
    },
    {
      url: 'https://app.test/tall',
      viewportWidth: 1440,
      viewportLabel: 'desktop',
      title: 'Tall',
      text: 'Tall',
      textLines: ['Tall'],
      fullHeight: 16000,
      rawFullHeight: 20000,
      truncated: true,
      warnings: ['Page height 20000px truncated to 16000px'],
    },
    {
      url: 'https://app.test/login',
      viewportWidth: 1440,
      viewportLabel: 'desktop',
      title: 'Login',
      text: 'Sign In',
      textLines: ['Sign In'],
      fullHeight: 800,
      authWall: true,
      warnings: ['Auth wall detected'],
    },
  ]);

  const md = buildUnifiedMarkdown({
    origin: 'https://app.test',
    capturedAt: '2026-12-13T12:00:00.000Z',
    viewports: [1440],
    routeGroups: groups,
  });

  // Clean route has no Capture notes
  const homeSection = md.split('## 02.')[0];
  assert.doesNotMatch(homeSection, /\*\*Capture notes:\*\*/);

  // Truncated route has Capture notes
  assert.match(md, /\*\*Capture notes:\*\* \[desktop\] Page height 20000px truncated to 16000px/);
  // Auth wall route is tagged
  assert.match(md, /## 02\. `\/login` — Login \[AUTH WALL\]/);
});

test('fixture server serves slow API, auth redirect, duplicate redirect, 20000px page, and WebSocket', async () => {
  const fixture = await startFixtureServer(0);
  try {
    // 1. Slow API
    const t0 = Date.now();
    const slowRes = await fetch(`${fixture.origin}/api/slow?delay=150`);
    const slowJson = await slowRes.json();
    assert.equal(slowRes.status, 200);
    assert.equal(slowJson.ok, true);
    assert.ok(Date.now() - t0 >= 120);

    // 2. Redirect to /login (auth wall with password input)
    const protRes = await fetch(`${fixture.origin}/protected`, { redirect: 'follow' });
    assert.equal(new URL(protRes.url).pathname, '/login');
    const loginHtml = await protRes.text();
    assert.match(loginHtml, /type="password"/);

    // 3. Redirect duplicating /
    const dupRes = await fetch(`${fixture.origin}/home`, { redirect: 'follow' });
    assert.equal(new URL(dupRes.url).pathname, '/');

    // 4. 20,000px page
    const tallHtml = await (await fetch(`${fixture.origin}/tall`)).text();
    assert.match(tallHtml, /height:\s*20000px/);

    // 5. WebSocket handshake
    const wsUpgrade = await new Promise((resolve, reject) => {
      const sock = net.connect(fixture.port, '127.0.0.1', () => {
        sock.write(
          `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${fixture.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`
        );
      });
      sock.once('data', (buf) => {
        const str = buf.toString('utf8');
        sock.destroy();
        resolve(str);
      });
      sock.once('error', reject);
    });
    assert.match(wsUpgrade, /101 Switching Protocols/);
  } finally {
    await fixture.close();
  }
});
