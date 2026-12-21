import test from 'node:test';
import assert from 'node:assert/strict';

function createMockChrome({
  pages,
  initialStorage = {},
  incognitoAllowed = true,
  simulateDebuggerFailure = false,
  mismatchViewportOnce = false,
  emitDesktopError = false,
  sitemaps = {},
  initialOriginZoom = 1,
  failZoomReset = false,
}) {
  const storage = { ...initialStorage };
  const tabUrls = new Map();
  const updatedListeners = new Set();
  const runtimeListeners = new Set();
  const debuggerEventListeners = new Set();
  const debuggerDetachListeners = new Set();

  const offscreenCalls = [];
  const windowCreates = [];
  const debuggerCommands = [];
  const zoomCalls = [];
  const downloads = [];
  const stateUpdates = [];

  let nextTabId = 100;
  let nextWinId = 200;
  let currentViewport = { width: 1440, height: 900, mobile: false };
  let tabZoom = initialOriginZoom;
  let tabZoomScope = 'per-origin';
  let didMismatch = false;
  let currentPageUrl = 'about:blank';
  let desktopErrorSent = new Set();

  const fireTabComplete = (tabId, url) => {
    tabUrls.set(tabId, url);
    queueMicrotask(() => {
      for (const fn of updatedListeners) {
        fn(tabId, { status: 'complete' }, { id: tabId, url, status: 'complete' });
      }
    });
  };

  const mockChrome = {
    extension: {
      isAllowedIncognitoAccess: async () => incognitoAllowed,
    },
    runtime: {
      getManifest: () => ({ version: '1.0.1-test' }),
      getURL: (p) => `chrome-extension://test/${p}`,
      getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
      sendMessage: async (msg) => {
        if (msg?.target === 'offscreen') {
          offscreenCalls.push(msg);
          if (msg.type === 'FINALIZE_ZIP') {
            return {
              ok: true,
              blobUrl: 'blob:test/final.zip',
              filename: 'test.zip',
              folderPrefix: 'SiteSnap/test',
              directFiles: [],
              textMarkdown: '# mock',
              zipSizeBytes: 1234,
              pageCount: offscreenCalls.filter((c) => c.type === 'ADD_PAGE' || c.type === 'ADD_PAGE_SLICES').length,
              sheetCount: 0,
            };
          }
          return { ok: true };
        }
        if (msg?.type === 'STATE_UPDATED') {
          stateUpdates.push(msg.state);
        }
        return { ok: true };
      },
      onMessage: {
        addListener: (fn) => runtimeListeners.add(fn),
        removeListener: (fn) => runtimeListeners.delete(fn),
      },
    },
    storage: {
      local: {
        get: async (key) => {
          // Delay slightly so loadInitialState race is faithfully tested
          await new Promise((r) => setTimeout(r, 15));
          return key in storage ? { [key]: storage[key] } : {};
        },
        set: async (obj) => {
          Object.assign(storage, obj);
        },
      },
    },
    offscreen: {
      createDocument: async () => {},
    },
    windows: {
      create: async (opts) => {
        const winId = nextWinId++;
        const tabId = nextTabId++;
        windowCreates.push(opts);
        tabUrls.set(tabId, opts.url || 'about:blank');
        return { id: winId, tabs: [{ id: tabId, url: opts.url || 'about:blank', status: 'complete' }] };
      },
      update: async () => ({}),
      remove: async () => {},
    },
    tabs: {
      onUpdated: {
        addListener: (fn) => updatedListeners.add(fn),
        removeListener: (fn) => updatedListeners.delete(fn),
      },
      get: async (tabId) => {
        const url = tabUrls.get(tabId) || 'about:blank';
        return { id: tabId, url, status: 'complete' };
      },
      update: async (tabId, { url }) => {
        currentPageUrl = url;
        // Chrome resets per-tab zoom on navigation back to the origin's zoom level.
        tabZoom = url === 'about:blank' ? 1 : initialOriginZoom;
        tabZoomScope = 'per-origin';
        const page = pages[url];
        const finalUrl = page?.redirectTo || url;
        fireTabComplete(tabId, finalUrl);
        if (emitDesktopError && !currentViewport.mobile && page && !desktopErrorSent.has(url)) {
          desktopErrorSent.add(url);
          queueMicrotask(() => {
            for (const fn of debuggerEventListeners) {
              fn({ tabId }, 'Runtime.exceptionThrown', {
                exceptionDetails: { text: `DesktopBoom on ${url} for alice@example.com` },
              });
            }
          });
        }
        return { id: tabId, url: finalUrl, status: 'complete' };
      },
      setZoomSettings: async (tabId, settings) => {
        zoomCalls.push({ op: 'setZoomSettings', tabId, url: currentPageUrl, settings });
        if (failZoomReset) throw new Error('zoom settings blocked');
        tabZoomScope = settings?.scope || 'per-origin';
      },
      setZoom: async (tabId, zoomFactor) => {
        zoomCalls.push({ op: 'setZoom', tabId, url: currentPageUrl, zoomFactor, scope: tabZoomScope });
        if (failZoomReset) throw new Error('zoom blocked');
        tabZoom = zoomFactor;
      },
      captureVisibleTab: async () => 'data:image/png;base64,AAAA',
    },
    debugger: {
      attach: async () => {
        if (simulateDebuggerFailure) throw new Error('debugger unavailable');
      },
      detach: async () => {},
      sendCommand: async (_target, method, params) => {
        debuggerCommands.push({ method, params, currentPageUrl });
        if (method === 'Emulation.setDeviceMetricsOverride') {
          currentViewport = {
            width: params.width,
            height: params.height,
            mobile: Boolean(params.mobile),
          };
        }
        if (method === 'Page.captureScreenshot') {
          return { data: 'AAAA' };
        }
        return {};
      },
      onEvent: {
        addListener: (fn) => debuggerEventListeners.add(fn),
        removeListener: (fn) => debuggerEventListeners.delete(fn),
      },
      onDetach: {
        addListener: (fn) => debuggerDetachListeners.add(fn),
        removeListener: (fn) => debuggerDetachListeners.delete(fn),
      },
    },
    scripting: {
      executeScript: async ({ args = [] }) => {
        // restorePageLayout or scroll-snap style calls
        const page = pages[currentPageUrl];
        const finalUrl = page?.redirectTo || currentPageUrl;
        const resolvedPage = pages[finalUrl] || page || {
          title: 'Missing',
          desktopText: '',
          mobileText: '',
          hrefs: [],
          fullHeight: 900,
        };

        // detect scroll step call (1 arg: targetY number)
        if (args.length === 1 && typeof args[0] === 'number') {
          return [{ result: args[0] }];
        }

        // detect preparePageAndExtract (2 args: settleMs, quickReflowOnly)
        if (args.length === 2) {
          const quickReflowOnly = Boolean(args[1]);
          let innerWidth = Math.round(currentViewport.width / tabZoom);
          let innerHeight = Math.round(currentViewport.height / tabZoom);
          if (mismatchViewportOnce && !didMismatch && !currentViewport.mobile) {
            didMismatch = true;
            innerHeight = 818;
          }
          const rawText = currentViewport.mobile
            ? (resolvedPage.mobileText ?? resolvedPage.desktopText ?? '')
            : (resolvedPage.desktopText ?? '');

          return [{
            result: {
              title: resolvedPage.title || 'Page',
              finalUrl,
              rawText,
              hrefs: quickReflowOnly ? [] : (resolvedPage.hrefs || []),
              hasVisiblePasswordInput: Boolean(resolvedPage.hasVisiblePasswordInput),
              fullHeight: resolvedPage.fullHeight || innerHeight,
              innerWidth,
              innerHeight,
              semantics: {
                headings: resolvedPage.headings || [],
                buttons: resolvedPage.buttons || [],
                inputs: resolvedPage.inputs || [],
              },
              audit: {
                horizontalOverflowPx: 0,
                brokenImages: 0,
                missingAltImages: 0,
                unlabeledControls: 0,
                expandedScrollContainers: 0,
              },
            },
          }];
        }

        return [{ result: null }];
      },
    },
    downloads: {
      download: async (opts) => {
        downloads.push(opts);
        return downloads.length;
      },
    },
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const key = String(url);
    if (key in sitemaps) {
      return {
        ok: true,
        text: async () => sitemaps[key],
      };
    }
    return { ok: false, text: async () => '' };
  };

  const dispatchMessage = (msg) =>
    new Promise((resolve) => {
      let responded = false;
      const sendResponse = (res) => {
        responded = true;
        resolve(res);
      };
      for (const fn of runtimeListeners) {
        const isAsync = fn(msg, {}, sendResponse);
        if (!isAsync && !responded) {
          resolve(undefined);
        }
      }
    });

  const waitForCrawlDone = async (timeoutMs = 5000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const last = stateUpdates[stateUpdates.length - 1];
      if (last && (last.status === 'done' || last.status === 'error' || last.status === 'stopped')) {
        return last;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('Timed out waiting for crawl completion');
  };

  return {
    mockChrome,
    offscreenCalls,
    windowCreates,
    debuggerCommands,
    zoomCalls,
    downloads,
    stateUpdates,
    dispatchMessage,
    waitForCrawlDone,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

let importCounter = 0;
async function loadFreshBackground(mockChrome) {
  globalThis.chrome = mockChrome;
  importCounter += 1;
  await import(`../background.js?test=${importCounter}`);
}

test('background.js captures unredirected pages, resets errors per viewport, extracts mobile text, tracks skipped routes, redacts secrets, and re-applies viewport override', async () => {
  const origin = 'http://app.test';
  const harness = createMockChrome({
    emitDesktopError: true,
    mismatchViewportOnce: true,
    initialStorage: {
      siteSnapState: {
        status: 'done',
        lastDownload: { filename: 'previous.zip', blobUrl: 'blob:prev' },
      },
    },
    sitemaps: {
      [`${origin}/sitemap.xml`]: `<?xml version="1.0"?>
        <sitemapindex>
          <sitemap><loc>${origin}/sitemap-pages.xml</loc></sitemap>
        </sitemapindex>`,
      [`${origin}/sitemap-pages.xml`]: `<?xml version="1.0"?>
        <urlset>
          <url><loc>${origin}/from-sitemap</loc></url>
        </urlset>`,
    },
    pages: {
      [`${origin}/`]: {
        title: 'Home — alice@example.com',
        desktopText: `Home Desktop\nContact: alice@example.com\nToken: ${['sk', 'live', '1234567890abcdef1234567890'].join('_')}`,
        mobileText: 'Home Mobile\nMobile Drawer Menu\nContact: alice@example.com',
        hrefs: [
          `${origin}/about`,
          `${origin}/posts/5/delete`,
          `${origin}/unsubscribe`,
          `${origin}/signup`,
          `${origin}/login`,
          `${origin}/signin`,
          `${origin}/home-alias`,
        ],
        fullHeight: 1200,
        headings: [{ level: 1, text: 'Welcome alice@example.com' }],
      },
      [`${origin}/from-sitemap`]: {
        title: 'Sitemap Page',
        desktopText: 'Discovered via sitemap index',
        mobileText: 'Discovered via sitemap index mobile',
        hrefs: [],
      },
      [`${origin}/about`]: {
        title: 'About',
        desktopText: 'About Us',
        mobileText: 'About Us Mobile',
        hrefs: [],
      },
      [`${origin}/signup`]: {
        title: 'Sign Up',
        desktopText: 'Create account',
        mobileText: 'Create account mobile',
        hasVisiblePasswordInput: true,
        hrefs: [],
      },
      [`${origin}/login`]: {
        title: 'Login',
        desktopText: 'Sign in form',
        mobileText: 'Sign in form mobile',
        hasVisiblePasswordInput: true,
        hrefs: [],
      },
      [`${origin}/signin`]: {
        title: 'Sign In Duplicate',
        desktopText: 'Another login form',
        mobileText: 'Another login form',
        hasVisiblePasswordInput: true,
        hrefs: [],
      },
      [`${origin}/home-alias`]: {
        redirectTo: `${origin}/`,
      },
    },
  });

  try {
    await loadFreshBackground(harness.mockChrome);

    // 1. loadInitialState() must be awaited before GET_STATE responds
    const initialStateRes = await harness.dispatchMessage({ type: 'GET_STATE' });
    assert.equal(initialStateRes.ok, true);
    assert.equal(initialStateRes.state.lastDownload?.filename, 'previous.zip');

    // 2. Start dual-viewport crawl
    const startRes = await harness.dispatchMessage({
      type: 'START_CRAWL',
      config: {
        startUrl: `${origin}/`,
        viewportMode: '1440+390',
        maxPages: 20,
        settleMs: 50,
        useSitemap: true,
        redactText: true,
        includeContactSheets: false,
        includeIndividualPngs: true,
      },
    });
    assert.equal(startRes.ok, true);

    const finalState = await harness.waitForCrawlDone();
    assert.equal(finalState.status, 'done');

    const addedPages = harness.offscreenCalls
      .filter((c) => c.type === 'ADD_PAGE')
      .map((c) => c.payload);

    // Bug 1: unredirected pages MUST be captured
    const desktopUrls = addedPages.filter((p) => p.viewportLabel === 'desktop').map((p) => p.url);
    assert.ok(desktopUrls.includes(`${origin}/`), 'Root / must be captured');
    assert.ok(desktopUrls.includes(`${origin}/about`), '/about must be captured');
    assert.ok(desktopUrls.includes(`${origin}/from-sitemap`), 'Sitemap index child URL must be captured');
    assert.ok(desktopUrls.includes(`${origin}/signup`), '/signup with password input must NOT be skipped as login wall');
    assert.ok(desktopUrls.includes(`${origin}/login`), 'First login wall /login should be captured once');
    assert.ok(!desktopUrls.includes(`${origin}/signin`), 'Second login wall /signin should be skipped');

    // Viewport override re-applied after navigation
    const overrideCount = harness.debuggerCommands.filter((c) => c.method === 'Emulation.setDeviceMetricsOverride').length;
    assert.ok(overrideCount >= desktopUrls.length * 3, 'Viewport override should be applied before + after nav and on mobile');

    // Privacy: email & token redacted in desktop text, title, headings, and runtimeErrors
    const homeDesktop = addedPages.find((p) => p.url === `${origin}/` && p.viewportLabel === 'desktop');
    const homeMobile = addedPages.find((p) => p.url === `${origin}/` && p.viewportLabel === 'mobile');
    assert.ok(homeDesktop && homeMobile);
    assert.doesNotMatch(homeDesktop.title, /alice@example\.com/);
    assert.doesNotMatch(homeDesktop.text, /alice@example\.com/);
    assert.doesNotMatch(homeDesktop.text, /sk_live_/);
    assert.match(homeDesktop.text, /\[REDACTED_EMAIL\]/);
    assert.match(homeDesktop.text, /\[REDACTED_TOKEN\]/);
    assert.doesNotMatch(homeDesktop.semantics.headings[0].text, /alice@example\.com/);

    // Error double-counting fixed: desktop error must NOT leak to mobile
    assert.equal(homeDesktop.runtimeErrors.length, 1);
    assert.doesNotMatch(homeDesktop.runtimeErrors[0], /alice@example\.com/);
    assert.equal(homeMobile.runtimeErrors.length, 0);

    // Mobile text captured independently
    assert.match(homeMobile.text, /Mobile Drawer Menu/);
    assert.doesNotMatch(homeMobile.text, /Home Desktop/);

    // FINALIZE_ZIP includes skippedRoutes (unsafe + duplicate auth wall + redirect) and extensionVersion
    const finalize = harness.offscreenCalls.find((c) => c.type === 'FINALIZE_ZIP').payload;
    assert.equal(finalize.extensionVersion, '1.0.1-test');
    assert.equal(finalize.redactText, true);
    const skippedByUrl = new Map(finalize.skippedRoutes.map((s) => [s.url, s.reason]));
    assert.equal(skippedByUrl.get(`${origin}/posts/5/delete`), 'unsafe_auto_route');
    assert.equal(skippedByUrl.get(`${origin}/unsubscribe`), 'unsafe_auto_route');
    assert.match(skippedByUrl.get(`${origin}/signin`) || '', /^duplicate_auth_wall:/);
    assert.match(skippedByUrl.get(`${origin}/home-alias`) || '', /^redirected_to_visited:/);
  } finally {
    harness.restore();
  }
});

test('background.js blocks logged-out capture when incognito access is disabled, and passes incognito: true when enabled', async () => {
  const origin = 'http://public.test';

  const deniedHarness = createMockChrome({
    incognitoAllowed: false,
    pages: {
      [`${origin}/`]: { title: 'Public', desktopText: 'Hello', mobileText: 'Hello', hrefs: [] },
    },
  });
  try {
    await loadFreshBackground(deniedHarness.mockChrome);
    await deniedHarness.dispatchMessage({
      type: 'START_CRAWL',
      config: {
        startUrl: `${origin}/`,
        viewportMode: '1440',
        captureLoggedOut: true,
        useSitemap: false,
      },
    });
    const finalState = await deniedHarness.waitForCrawlDone();
    assert.equal(finalState.status, 'error');
    assert.match(finalState.errorMessage, /Allow in Incognito/i);
    assert.equal(deniedHarness.windowCreates.length, 0);
  } finally {
    deniedHarness.restore();
  }

  const allowedHarness = createMockChrome({
    incognitoAllowed: true,
    pages: {
      [`${origin}/`]: { title: 'Public', desktopText: 'Hello', mobileText: 'Hello', hrefs: [] },
    },
  });
  try {
    await loadFreshBackground(allowedHarness.mockChrome);
    await allowedHarness.dispatchMessage({
      type: 'START_CRAWL',
      config: {
        startUrl: `${origin}/`,
        viewportMode: '1440',
        captureLoggedOut: true,
        useSitemap: false,
      },
    });
    const finalState = await allowedHarness.waitForCrawlDone();
    assert.equal(finalState.status, 'done');
    assert.equal(allowedHarness.windowCreates[0].incognito, true);
  } finally {
    allowedHarness.restore();
  }
});

test('background.js resets per-tab zoom to 1 on every navigation when origin zoom is 110%', async () => {
  const origin = 'http://zoomed.test';
  const harness = createMockChrome({
    initialOriginZoom: 1.1,
    pages: {
      [`${origin}/`]: {
        title: 'Home',
        desktopText: 'Home',
        mobileText: 'Home',
        hrefs: [`${origin}/auth`, `${origin}/history`],
      },
      [`${origin}/auth`]: {
        title: 'Auth',
        desktopText: 'Auth',
        mobileText: 'Auth',
        hrefs: [],
      },
      [`${origin}/history`]: {
        title: 'History',
        desktopText: 'History',
        mobileText: 'History',
        hrefs: [],
      },
    },
  });

  try {
    await loadFreshBackground(harness.mockChrome);
    await harness.dispatchMessage({
      type: 'START_CRAWL',
      config: {
        startUrl: `${origin}/`,
        viewportMode: '1440',
        maxPages: 10,
        settleMs: 50,
        useSitemap: false,
      },
    });
    const finalState = await harness.waitForCrawlDone();
    assert.equal(finalState.status, 'done');

    const addedPages = harness.offscreenCalls
      .filter((c) => c.type === 'ADD_PAGE')
      .map((c) => c.payload);
    assert.equal(addedPages.length, 3);

    for (const url of [`${origin}/`, `${origin}/auth`, `${origin}/history`]) {
      const cap = addedPages.find((p) => p.url === url);
      assert.ok(cap, `Expected capture for ${url}`);
      assert.ok(
        !cap.warnings.some((w) => w.includes('Measured viewport')),
        `Unexpected viewport mismatch warning on ${url}: ${cap.warnings.join('; ')}`
      );

      const callsForUrl = harness.zoomCalls.filter((c) => c.url === url);
      assert.equal(callsForUrl.length, 2, `Expected setZoomSettings + setZoom on ${url}`);
      assert.equal(callsForUrl[0].op, 'setZoomSettings');
      assert.deepEqual(callsForUrl[0].settings, { mode: 'automatic', scope: 'per-tab' });
      assert.equal(callsForUrl[1].op, 'setZoom');
      assert.equal(callsForUrl[1].zoomFactor, 1);
      assert.equal(callsForUrl[1].scope, 'per-tab');
    }
  } finally {
    harness.restore();
  }
});

test('background.js continues crawl and records capture warning when zoom reset fails', async () => {
  const origin = 'http://zoom-fail.test';
  const harness = createMockChrome({
    initialOriginZoom: 1.1,
    failZoomReset: true,
    pages: {
      [`${origin}/`]: {
        title: 'Home',
        desktopText: 'Home',
        mobileText: 'Home',
        hrefs: [],
      },
    },
  });

  try {
    await loadFreshBackground(harness.mockChrome);
    await harness.dispatchMessage({
      type: 'START_CRAWL',
      config: {
        startUrl: `${origin}/`,
        viewportMode: '1440',
        maxPages: 5,
        settleMs: 50,
        useSitemap: false,
      },
    });
    const finalState = await harness.waitForCrawlDone();
    assert.equal(finalState.status, 'done');

    const addedPages = harness.offscreenCalls
      .filter((c) => c.type === 'ADD_PAGE')
      .map((c) => c.payload);
    assert.equal(addedPages.length, 1);
    assert.ok(addedPages[0].warnings.some((w) => /Failed to reset tab zoom/i.test(w)));
    assert.ok(addedPages[0].warnings.some((w) => w.includes('Measured viewport 1309×818px differs from target 1440×900px')));
    // Ensure setZoom was NOT called after setZoomSettings failed (protects user's per-origin zoom)
    assert.deepEqual(
      harness.zoomCalls.map((c) => c.op),
      ['setZoomSettings']
    );
  } finally {
    harness.restore();
  }
});
