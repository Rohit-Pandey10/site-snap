import {
  normalizeCrawlUrl,
  cleanVisibleText,
  parseSitemapDocument,
  parseExtraRoutes,
  redactSensitiveText,
  redactSensitiveUrl,
} from './lib/url-utils.js';
import {
  isUnsafeAutoRoute,
  detectAuthWall,
  createNetworkIdleTracker,
} from './lib/crawl-utils.js';
import {
  isSafeViewLabel,
  buildViewUrl,
  parseViewUrl,
  listViewClickables,
  clickByLabel,
} from './lib/view-discovery.js';

const STORAGE_KEY = 'siteSnapState';
const LAST_TEXT_KEY = 'siteSnapLastText';

let state = {
  status: 'idle',
  origin: '',
  currentUrl: '',
  currentViewport: '',
  capturedCount: 0,
  totalStepsEstimate: 0,
  queuedCount: 0,
  maxPages: 25,
  errors: [],
  lastDownload: null,
  errorMessage: '',
  startedAt: null,
};

let stopMode = null; // null | 'zip' | 'cancel'
let crawlRunning = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function updateState(patch) {
  state = { ...state, ...patch };
  try {
    await chrome.storage.local.set({ [STORAGE_KEY]: state });
  } catch {
    // Ignore storage quota errors
  }
  try {
    await chrome.runtime.sendMessage({ type: 'STATE_UPDATED', state });
  } catch {
    // Popup is likely closed; state is persisted in chrome.storage.local
  }
}

async function loadInitialState() {
  try {
    const res = await chrome.storage.local.get(STORAGE_KEY);
    if (res && res[STORAGE_KEY]) {
      const saved = res[STORAGE_KEY];
      if (saved.status === 'crawling' || saved.status === 'zipping') {
        saved.status = 'idle';
      }
      state = { ...state, ...saved };
    }
  } catch {
    // Ignore
  }
}

const initialStateReady = loadInitialState();

async function ensureOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL('offscreen.html');
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [offscreenUrl],
  });
  if (contexts.length === 0) {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS', 'DOM_SCRAPING'],
      justification: 'Render contact sheets on canvas and build downloadable ZIP archive.',
    });
  }
}

async function sendToOffscreen(type, payload) {
  await ensureOffscreenDocument();
  const response = await chrome.runtime.sendMessage({
    target: 'offscreen',
    type,
    payload,
  });
  if (!response || !response.ok) {
    throw new Error(response?.error || `Offscreen command ${type} failed`);
  }
  return response;
}

function resolveViewportList(config) {
  const mode = String(config.viewportMode || config.viewportWidth || '1440+390');
  switch (mode) {
    case '1440+390':
      return [
        { width: 1440, height: 900, label: 'desktop', mobile: false },
        { width: 390, height: 844, label: 'mobile', mobile: true },
      ];
    case '1280':
      return [{ width: 1280, height: 800, label: 'desktop', mobile: false }];
    case '390':
      return [{ width: 390, height: 844, label: 'mobile', mobile: true }];
    case '1440':
    default:
      return [{ width: 1440, height: 900, label: 'desktop', mobile: false }];
  }
}

async function discoverSitemapUrls(origin, { captureLoggedOut = false } = {}) {
  const MAX_SITEMAPS = 10;
  const seedCandidates = [`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`];
  const queue = [...seedCandidates];
  const seenSitemaps = new Set(seedCandidates);
  const discovered = [];
  const skipped = [];
  const seenPages = new Set();
  let fetchedCount = 0;

  while (queue.length > 0 && fetchedCount < MAX_SITEMAPS) {
    const sitemapUrl = queue.shift();
    fetchedCount += 1;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2500);
      const res = await fetch(sitemapUrl, {
        signal: controller.signal,
        credentials: captureLoggedOut ? 'omit' : 'same-origin',
      });
      clearTimeout(timer);
      if (!res.ok) continue;
      const xml = await res.text();
      const { pageUrls, sitemapUrls } = parseSitemapDocument(xml, origin);

      for (const childUrl of sitemapUrls) {
        if (!seenSitemaps.has(childUrl) && seenSitemaps.size < MAX_SITEMAPS) {
          seenSitemaps.add(childUrl);
          queue.push(childUrl);
        }
      }

      for (const u of pageUrls) {
        if (seenPages.has(u)) continue;
        seenPages.add(u);
        if (isUnsafeAutoRoute(u)) {
          skipped.push({ url: u, reason: 'unsafe_auto_route' });
        } else {
          discovered.push(u);
        }
      }
    } catch {
      // Optional sitemap
    }
  }
  return { urls: discovered, skipped };
}

function navigateToBlank(tabId, timeoutMs = 2000) {
  return new Promise((resolve) => {
    let settled = false;
    let pollTimer = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      if (pollTimer) clearInterval(pollTimer);
      resolve();
    };

    const onUpdated = (updatedTabId, changeInfo, tab) => {
      if (updatedTabId === tabId && tab?.url === 'about:blank' && changeInfo.status === 'complete') {
        finish();
      }
    };

    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);

    pollTimer = setInterval(async () => {
      try {
        const t = await chrome.tabs.get(tabId);
        if (t && t.url === 'about:blank' && t.status === 'complete') {
          finish();
        }
      } catch {
        finish();
      }
    }, 150);

    chrome.tabs.update(tabId, { url: 'about:blank' }).catch(() => finish());
  });
}

function navigateAndWait(tabId, url, timeoutMs = 10000) {
  return new Promise((resolve) => {
    let settled = false;
    let pollTimer = null;
    let lastSeenUrl = url;

    const finish = (timedOut) => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      if (pollTimer) clearInterval(pollTimer);
      resolve({ timedOut, finalUrl: lastSeenUrl });
    };

    const onUpdated = (updatedTabId, changeInfo, tab) => {
      if (updatedTabId !== tabId) return;
      if (tab?.url && tab.url !== 'about:blank') {
        lastSeenUrl = tab.url;
      }
      if (changeInfo.status === 'complete' && tab?.url && tab.url !== 'about:blank') {
        finish(false);
      }
    };

    const timer = setTimeout(() => finish(true), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);

    // Safety poll in case onUpdated fires before/between listener states
    pollTimer = setInterval(async () => {
      try {
        const t = await chrome.tabs.get(tabId);
        if (t && t.url && t.url !== 'about:blank') {
          lastSeenUrl = t.url;
          if (t.status === 'complete') {
            finish(false);
          }
        }
      } catch {
        finish(true);
      }
    }, 500);

    chrome.tabs.update(tabId, { url }).catch(() => finish(true));
  });
}

async function resetTabZoom(tabId) {
  try {
    await chrome.tabs.setZoomSettings(tabId, { mode: 'automatic', scope: 'per-tab' });
    await chrome.tabs.setZoom(tabId, 1);
    return null;
  } catch (err) {
    return `Failed to reset tab zoom: ${err?.message || 'unknown error'}`;
  }
}

async function preparePageAndExtract(tabId, settleMs, skipScrollAndSettle = false) {
  const execPromise = chrome.scripting.executeScript({
    target: { tabId },
    args: [settleMs, skipScrollAndSettle],
    func: async (waitMs, quickReflowOnly) => {
      const pause = (ms) => new Promise((r) => setTimeout(r, ms));
      // IMPORTANT: requestAnimationFrame is throttled/paused in unfocused windows on macOS.
      // Always race rAF with a short setTimeout so background captures never stall!
      const safePaintWait = () =>
        Promise.race([
          new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
          pause(60),
        ]);

      if (quickReflowOnly) {
        void document.documentElement.offsetHeight;
        await pause(110);
        await safePaintWait();
      } else {
        try {
          if (document.fonts && document.fonts.ready) {
            await Promise.race([document.fonts.ready, pause(800)]);
          }
        } catch {
          // Ignore font wait errors
        }
        await pause(waitMs);
      }

      const isVisible = (el) => {
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const cs = getComputedStyle(el);
        return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
      };

      const vw = window.innerWidth || 1440;
      const vh = window.innerHeight || 900;

      if (!quickReflowOnly) {
        const initialH = Math.max(
          document.documentElement.scrollHeight,
          document.body ? document.body.scrollHeight : 0
        );
        const hasLazyImgs = Boolean(document.querySelector('img[loading="lazy"]'));
        if (initialH > vh * 1.4 || hasLazyImgs) {
          const step = Math.max(600, Math.floor(vh * 1.15));
          const maxSteps = Math.min(4, Math.ceil(initialH / step));
          for (let i = 1; i <= maxSteps; i++) {
            window.scrollTo(0, Math.min(initialH, i * step));
            await pause(30);
          }
          window.scrollTo(0, 0);
          await pause(50);
        }
      }

      const horizontalOverflowPx = Math.max(
        0,
        Math.round(document.documentElement.scrollWidth - vw)
      );

      let brokenImages = 0;
      let missingAltImages = 0;
      for (const img of document.querySelectorAll('img')) {
        if (!isVisible(img)) continue;
        if (img.complete && img.naturalWidth === 0) brokenImages += 1;
        const ariaHidden = img.getAttribute('aria-hidden') === 'true' || img.getAttribute('role') === 'presentation';
        if (!ariaHidden && !img.hasAttribute('alt')) {
          missingAltImages += 1;
        }
      }

      const buttons = [];
      const seenBtn = new Set();
      let unlabeledControls = 0;
      for (const el of document.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"]')) {
        if (!isVisible(el)) continue;
        const text = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || '')
          .replace(/\s+/g, ' ')
          .trim();
        if (!text) {
          unlabeledControls += 1;
        } else if (!seenBtn.has(text) && buttons.length < 25) {
          seenBtn.add(text);
          buttons.push(text.slice(0, 60));
        }
      }

      const headings = [];
      for (const h of document.querySelectorAll('h1, h2, h3')) {
        if (!isVisible(h)) continue;
        const text = (h.innerText || '').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        if (headings.length < 24) {
          headings.push({
            level: Number(h.tagName.slice(1)),
            text: text.slice(0, 100),
          });
        }
      }

      const inputs = [];
      let hasVisiblePasswordInput = false;
      for (const inp of document.querySelectorAll('input:not([type="hidden"]), textarea, select')) {
        if (!isVisible(inp)) continue;
        if (inp.tagName === 'INPUT' && (inp.type || '').toLowerCase() === 'password') {
          hasVisiblePasswordInput = true;
        }
        const label = (
          inp.getAttribute('aria-label') ||
          inp.getAttribute('placeholder') ||
          inp.name ||
          inp.type ||
          'field'
        )
          .replace(/\s+/g, ' ')
          .trim();
        if (inputs.length < 18) {
          inputs.push(label.slice(0, 50));
        }
      }

      const firstH1 = document.querySelector('h1');
      const h1Style = firstH1 && isVisible(firstH1) ? getComputedStyle(firstH1) : null;
      const bodyStyle = document.body ? getComputedStyle(document.body) : null;
      const cleanFont = (f) => (f ? f.split(',')[0].replace(/['"]/g, '').trim() : '');

      const hrefs = quickReflowOnly
        ? []
        : Array.from(document.querySelectorAll('a[href]')).map((a) => a.href);
      const rawText = document.body ? document.body.innerText : '';
      const title = document.title || '';
      const finalUrl = location.href;

      // Expand inner scroll containers (common in h-screen React/Tailwind app shells)
      const scrollCandidates = [];
      for (const el of document.querySelectorAll('main, section, div, article')) {
        if (el === document.documentElement || el === document.body) continue;
        if (!isVisible(el)) continue;
        const cs = getComputedStyle(el);
        const oy = cs.overflowY;
        if (oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') continue;
        if (el.scrollHeight <= el.clientHeight + 40) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width >= vw * 0.3 && rect.height >= vh * 0.22) {
          scrollCandidates.push(el);
        }
      }

      let expandedScrollContainers = 0;
      if (scrollCandidates.length > 0) {
        const touched = new Set();
        const saveAndOverride = (el, styles) => {
          if (!touched.has(el)) {
            touched.add(el);
            el.setAttribute(
              'data-sitesnap-orig-style',
              el.hasAttribute('style') ? el.getAttribute('style') : '__NONE__'
            );
          }
          for (const [prop, val] of Object.entries(styles)) {
            el.style.setProperty(prop, val, 'important');
          }
        };

        for (const sc of scrollCandidates) {
          expandedScrollContainers += 1;
          saveAndOverride(sc, {
            overflow: 'visible',
            'overflow-y': 'visible',
            height: 'auto',
            'max-height': 'none',
          });

          let parent = sc.parentElement;
          while (parent && parent !== document.documentElement) {
            const pcs = getComputedStyle(parent);
            const pRect = parent.getBoundingClientRect();
            const isClipping =
              pcs.overflow === 'hidden' ||
              pcs.overflowY === 'hidden' ||
              pcs.overflowY === 'clip' ||
              (pcs.height && Math.abs(pRect.height - vh) <= 4);

            if (isClipping) {
              saveAndOverride(parent, {
                overflow: 'visible',
                'overflow-y': 'visible',
                height: 'auto',
                'max-height': 'none',
                'min-height': `${Math.round(pRect.height)}px`,
              });
            }
            parent = parent.parentElement;
          }
        }

        for (const rootEl of [document.body, document.documentElement]) {
          if (!rootEl) continue;
          const rcs = getComputedStyle(rootEl);
          if (rcs.overflowY === 'hidden' || rcs.overflow === 'hidden') {
            saveAndOverride(rootEl, {
              overflow: 'visible',
              'overflow-y': 'visible',
              height: 'auto',
              'max-height': 'none',
            });
          }
        }

        void document.documentElement.offsetHeight;
        await safePaintWait();
        await pause(40);
      }

      const fullHeight = Math.max(
        document.documentElement.scrollHeight,
        document.body ? document.body.scrollHeight : 0,
        vh
      );

      return {
        title,
        finalUrl,
        rawText,
        hrefs,
        hasVisiblePasswordInput,
        fullHeight,
        innerWidth: vw,
        innerHeight: vh,
        semantics: { headings, buttons, inputs },
        audit: {
          horizontalOverflowPx,
          brokenImages,
          missingAltImages,
          unlabeledControls,
          expandedScrollContainers,
          h1FontSize: h1Style ? h1Style.fontSize : null,
          bodyFontSize: bodyStyle ? bodyStyle.fontSize : null,
          bodyFontFamily: bodyStyle ? cleanFont(bodyStyle.fontFamily) : '',
        },
      };
    },
  });

  const results = await withTimeout(execPromise, 8000, 'DOM extraction');
  if (!results || !results[0] || !results[0].result) {
    throw new Error('Could not inspect page DOM');
  }
  return results[0].result;
}

async function restorePageLayout(tabId) {
  await withTimeout(
    chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        for (const el of document.querySelectorAll('[data-sitesnap-orig-style]')) {
          const orig = el.getAttribute('data-sitesnap-orig-style');
          if (orig === '__NONE__') {
            el.removeAttribute('style');
          } else {
            el.setAttribute('style', orig);
          }
          el.removeAttribute('data-sitesnap-orig-style');
        }
      },
    }),
    2500,
    'Layout restore'
  ).catch(() => {});
}

function attachDebugger(tabId) {
  return chrome.debugger.attach({ tabId }, '1.3');
}

function detachDebugger(tabId) {
  return chrome.debugger.detach({ tabId }).catch(() => {});
}

function sendDebuggerCommand(tabId, method, params = {}) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

async function captureViaDebugger(tabId, viewportWidth, viewportHeight, fullHeight, timeoutMs = 4000) {
  const clampedHeight = Math.min(Math.max(fullHeight, viewportHeight), 16000);
  const shot = await withTimeout(
    sendDebuggerCommand(tabId, 'Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      captureBeyondViewport: true,
      optimizeForSpeed: true,
      clip: {
        x: 0,
        y: 0,
        width: viewportWidth,
        height: clampedHeight,
        scale: 1,
      },
    }),
    timeoutMs,
    'Page.captureScreenshot'
  );
  return { pngBase64: shot.data, fullHeight: clampedHeight };
}

async function captureViaScrollStitch(tabId, windowId, viewportWidth, viewportHeight, fullHeight, useDebugger = false) {
  const clampedHeight = Math.min(Math.max(fullHeight, viewportHeight), 16000);
  const maxSlices = Math.min(32, Math.max(16, Math.ceil(clampedHeight / Math.max(viewportHeight, 1))));
  const slices = [];
  let requestedY = 0;
  let lastBottom = 0;

  // Snap CSS transitions/animations so whileInView reveals complete immediately on scroll
  await chrome.scripting
    .executeScript({
      target: { tabId },
      func: () => {
        if (!document.getElementById('sitesnap-scroll-snap')) {
          const style = document.createElement('style');
          style.id = 'sitesnap-scroll-snap';
          style.textContent = '*, *::before, *::after { transition-duration: 0.01ms !important; animation-duration: 0.01ms !important; }';
          document.head?.appendChild(style);
        }
      },
    })
    .catch(() => {});

  while (requestedY < clampedHeight && slices.length < maxSlices) {
    const scrollRes = await chrome.scripting.executeScript({
      target: { tabId },
      args: [requestedY],
      func: async (targetY) => {
        window.scrollTo(0, targetY);
        await new Promise((r) => setTimeout(r, 240));
        await Promise.race([
          new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
          new Promise((r) => setTimeout(r, 60)),
        ]);
        return Math.round(window.scrollY);
      },
    });
    const actualY = scrollRes?.[0]?.result ?? requestedY;

    if (useDebugger) {
      const shot = await withTimeout(
        sendDebuggerCommand(tabId, 'Page.captureScreenshot', {
          format: 'png',
          fromSurface: true,
          captureBeyondViewport: false,
          optimizeForSpeed: true,
        }),
        3500,
        'Scroll-step captureScreenshot'
      );
      slices.push({ scrollY: actualY, dataUrl: `data:image/png;base64,${shot.data}` });
    } else {
      await sleep(560);
      const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
      slices.push({ scrollY: actualY, dataUrl });
    }

    lastBottom = Math.max(lastBottom, actualY + viewportHeight);
    if (actualY + viewportHeight >= clampedHeight) break;
    requestedY = actualY + viewportHeight;
  }

  await chrome.scripting
    .executeScript({
      target: { tabId },
      func: () => {
        document.getElementById('sitesnap-scroll-snap')?.remove();
        window.scrollTo(0, 0);
      },
    })
    .catch(() => {});

  const capturedHeight = Math.min(clampedHeight, lastBottom || clampedHeight);
  const sliceLimitHit = capturedHeight < clampedHeight;
  return {
    slices,
    fullHeight: capturedHeight,
    viewportWidth,
    viewportHeight,
    sliceLimitHit,
    maxSlices,
  };
}

async function runCrawl(config) {
  crawlRunning = true;
  stopMode = null;

  const startUrlObj = new URL(config.startUrl);
  const origin = startUrlObj.origin;
  const maxPages = Math.min(Math.max(Number(config.maxPages) || 25, 1), 100);
  const rawSettle = Number(config.settleMs);
  const settleMs = Math.min(Math.max(Number.isFinite(rawSettle) ? rawSettle : 250, 50), 5000);
  const viewports = resolveViewportList(config);
  const sourceWindowId = config.sourceWindowId || null;
  const captureLoggedOut = Boolean(config.captureLoggedOut);
  const redactText = config.redactText !== false;
  const extensionVersion = chrome.runtime.getManifest?.()?.version || null;

  let captureWindowId = null;
  let captureTabId = null;
  let debuggerAttached = false;
  let runtimeErrors = [];
  let failedRequests = [];
  const networkIdleTracker = createNetworkIdleTracker({ idleMs: 450, maxWaitMs: 4000 });

  const ensureTabDebugger = async () => {
    if (!captureTabId) return false;
    if (debuggerAttached) return true;
    try {
      await attachDebugger(captureTabId);
      debuggerAttached = true;
      await sendDebuggerCommand(captureTabId, 'Page.enable');
      await sendDebuggerCommand(captureTabId, 'Runtime.enable');
      await sendDebuggerCommand(captureTabId, 'Network.enable');
      // Keep Blink thinking this page is focused/visible even while user stays on main browser
      await sendDebuggerCommand(captureTabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
      return true;
    } catch {
      debuggerAttached = false;
      return false;
    }
  };

  const onDebuggerDetach = (source) => {
    if (source.tabId === captureTabId) {
      debuggerAttached = false;
    }
  };

  const onDebuggerEvent = (source, method, params) => {
    if (source.tabId !== captureTabId) return;
    if (method === 'Runtime.exceptionThrown') {
      if (runtimeErrors.length < 10) {
        const desc = params?.exceptionDetails?.exception?.description
          || params?.exceptionDetails?.text
          || 'Uncaught exception';
        runtimeErrors.push(String(desc).split('\n')[0].slice(0, 180));
      }
    } else if (method === 'Runtime.consoleAPICalled' && params?.type === 'error') {
      if (runtimeErrors.length < 10) {
        const msg = (params.args || [])
          .map((a) => a.value ?? a.description ?? '')
          .filter(Boolean)
          .join(' ')
          .trim();
        if (msg) runtimeErrors.push(msg.slice(0, 180));
      }
    } else if (method === 'Network.requestWillBeSent') {
      networkIdleTracker.onRequestWillBeSent(params);
    } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      networkIdleTracker.onRequestFinished(params);
    } else if (method === 'Network.responseReceived') {
      const status = params?.response?.status || 0;
      const reqUrl = params?.response?.url || '';
      if (status >= 400 && failedRequests.length < 10) {
        const shortUrl = reqUrl.startsWith(origin) ? reqUrl.slice(origin.length) || '/' : reqUrl;
        failedRequests.push({ status, url: shortUrl.slice(0, 140) });
      }
    }
  };

  chrome.debugger.onDetach.addListener(onDebuggerDetach);
  chrome.debugger.onEvent.addListener(onDebuggerEvent);

  try {
    if (captureLoggedOut && chrome.extension?.isAllowedIncognitoAccess) {
      const allowed = await chrome.extension.isAllowedIncognitoAccess();
      if (!allowed) {
        await updateState({
          status: 'error',
          currentViewport: '',
          errorMessage: 'Enable "Allow in Incognito" for SiteSnap in chrome://extensions to capture logged out.',
        });
        return;
      }
    }

    await sendToOffscreen('RESET_SESSION', {});

    const initialNormalized = normalizeCrawlUrl(config.startUrl, origin, origin) || config.startUrl;
    const queue = [initialNormalized];
    const enqueued = new Set([initialNormalized]);
    const visited = new Set();
    const skippedRoutesMap = new Map();
    const recordSkippedRoute = (url, reason) => {
      if (!skippedRoutesMap.has(url)) {
        skippedRoutesMap.set(url, { url, reason });
      }
    };

    for (const extra of parseExtraRoutes(config.extraRoutes, origin)) {
      if (!enqueued.has(extra)) {
        enqueued.add(extra);
        queue.push(extra);
      }
    }

    await updateState({
      status: 'crawling',
      origin,
      currentUrl: initialNormalized,
      currentViewport: `${viewports[0].width}px`,
      capturedCount: 0,
      totalStepsEstimate: queue.length * viewports.length,
      queuedCount: queue.length,
      maxPages,
      errors: [],
      errorMessage: '',
      startedAt: Date.now(),
    });

    const primaryVp = viewports[0];
    const sitemapPromise = config.useSitemap
      ? discoverSitemapUrls(origin, { captureLoggedOut })
      : Promise.resolve({ urls: [], skipped: [] });
    // Single-tab popup window positioned cleanly; stays unfocused so user keeps working in main browser.
    // Add room for macOS window chrome so non-CDP fallback viewports are not clipped below target height.
    const windowPromise = chrome.windows.create({
      url: 'about:blank',
      type: 'popup',
      width: Math.max(primaryVp.width, 500),
      height: primaryVp.height + 90,
      focused: false,
      ...(captureLoggedOut ? { incognito: true } : {}),
    });

    const [sitemapResult, win] = await Promise.all([sitemapPromise, windowPromise]);

    for (const item of sitemapResult.skipped) {
      recordSkippedRoute(item.url, item.reason);
    }
    for (const sUrl of sitemapResult.urls) {
      if (!enqueued.has(sUrl)) {
        enqueued.add(sUrl);
        queue.push(sUrl);
      }
    }

    captureWindowId = win.id;
    captureTabId = win.tabs[0].id;

    await ensureTabDebugger();

    const routeEstInit = Math.min(queue.length, maxPages);
    await updateState({
      queuedCount: routeEstInit,
      totalStepsEstimate: routeEstInit * viewports.length,
    });

    let capturedSteps = 0;
    let capturedRoutesCount = 0;
    let authWallCaptured = false;
    const errors = [];

    const applyViewportOverride = async (vp) => {
      const hasDbg = await ensureTabDebugger();
      if (!hasDbg) return false;
      try {
        await sendDebuggerCommand(captureTabId, 'Emulation.setDeviceMetricsOverride', {
          width: vp.width,
          height: vp.height,
          deviceScaleFactor: 1,
          mobile: vp.mobile,
        });
        return true;
      } catch {
        debuggerAttached = false;
        return false;
      }
    };

    const sanitizeSemantics = (sem) => {
      if (!sem || !redactText) return sem;
      return {
        headings: (sem.headings || []).map((h) => ({ ...h, text: redactSensitiveText(h.text) })),
        buttons: (sem.buttons || []).map((b) => redactSensitiveText(b)),
        inputs: (sem.inputs || []).map((inp) => redactSensitiveText(inp)),
      };
    };

    const prepareCapturePayloadText = (rawText, domData) => {
      const cleaned = cleanVisibleText(rawText);
      if (!redactText) {
        return {
          lines: cleaned.lines,
          text: cleaned.text,
          title: domData.title,
          semantics: domData.semantics,
          runtimeErrors: [...runtimeErrors],
          failedRequests: [...failedRequests],
        };
      }
      const lines = cleaned.lines.map((line) => redactSensitiveText(line));
      return {
        lines,
        text: lines.join('\n'),
        title: redactSensitiveText(domData.title),
        semantics: sanitizeSemantics(domData.semantics),
        runtimeErrors: runtimeErrors.map((e) => redactSensitiveText(e)),
        failedRequests: failedRequests.map((r) => ({ ...r, url: redactSensitiveUrl(r.url) })),
      };
    };

    const extractWithViewportCheck = async (vp, skipScrollAndSettle) => {
      let dom = await preparePageAndExtract(captureTabId, settleMs, skipScrollAndSettle);
      let viewportWarning = null;
      if (dom.innerWidth !== vp.width || dom.innerHeight !== vp.height) {
        const reapplied = await applyViewportOverride(vp);
        if (reapplied) {
          const origHrefs = dom.hrefs;
          const retryDom = await preparePageAndExtract(captureTabId, settleMs, true);
          dom = {
            ...retryDom,
            hrefs: origHrefs?.length ? origHrefs : retryDom.hrefs,
          };
        }
        if (dom.innerWidth !== vp.width || dom.innerHeight !== vp.height) {
          viewportWarning = `Measured viewport ${dom.innerWidth}×${dom.innerHeight}px differs from target ${vp.width}×${vp.height}px`;
        }
      }
      return { dom, viewportWarning };
    };

    const buildCaptureMeta = (domData, captureMethod, captureMeta = {}, extraWarnings = []) => {
      const rawFullHeight = domData.fullHeight;
      const truncated = Boolean(captureMeta.sliceLimitHit || rawFullHeight > 16000);
      const timedOut = Boolean(captureMeta.navTimedOut || captureMeta.idleTimedOut);
      const authWall = Boolean(captureMeta.authWall);
      const warnings = [];
      if (captureMeta.zoomWarning) {
        warnings.push(captureMeta.zoomWarning);
      }
      if (captureMeta.viewportWarning) {
        warnings.push(captureMeta.viewportWarning);
      }
      if (captureMeta.navTimedOut) {
        warnings.push('Navigation timed out after 10000ms');
      }
      if (captureMeta.idleTimedOut) {
        warnings.push(`Network idle timed out (${captureMeta.idleInFlight || 0} request(s) still in flight)`);
      }
      if (captureMeta.sliceLimitHit) {
        warnings.push(
          `Scroll-stitch reached ${captureMeta.maxSlices}-slice limit at ${captureMeta.capturedHeight}px of ${rawFullHeight}px`
        );
      } else if (rawFullHeight > 16000) {
        warnings.push(`Page height ${rawFullHeight}px truncated to 16000px`);
      }
      for (const w of extraWarnings) {
        warnings.push(w);
      }
      if (authWall) {
        warnings.push('Auth wall detected');
      }
      return {
        captureMethod,
        rawFullHeight,
        truncated,
        timedOut,
        authWall,
        warnings,
      };
    };

    const sendPageSlicesToOffscreen = async (vp, domData, canonicalUrl, payloadText, stitched, meta) => {
      await sendToOffscreen('ADD_PAGE_SLICES', {
        url: canonicalUrl,
        viewportWidth: stitched.viewportWidth,
        viewportHeight: stitched.viewportHeight,
        viewportLabel: vp.label,
        title: payloadText.title,
        text: payloadText.text,
        textLines: payloadText.lines,
        semantics: payloadText.semantics,
        audit: domData.audit,
        runtimeErrors: payloadText.runtimeErrors,
        failedRequests: payloadText.failedRequests,
        fullHeight: stitched.fullHeight,
        slices: stitched.slices,
        ...meta,
      });
    };

    const captureViewportShot = async (vp, domData, canonicalUrl, payloadText, captureMeta = {}) => {
      const useScrollAnim = Boolean(config.scrollAnimMode) &&
        domData.fullHeight > (domData.innerHeight || vp.height) + 120 &&
        (domData.audit?.expandedScrollContainers || 0) === 0;

      if (useScrollAnim) {
        const hasDbg = await ensureTabDebugger();
        try {
          const stitched = await captureViaScrollStitch(
            captureTabId,
            captureWindowId,
            domData.innerWidth || vp.width,
            domData.innerHeight || vp.height,
            domData.fullHeight,
            hasDbg
          );
          await restorePageLayout(captureTabId);
          const meta = buildCaptureMeta(domData, 'scroll-anim', {
            ...captureMeta,
            sliceLimitHit: stitched.sliceLimitHit,
            capturedHeight: stitched.fullHeight,
            maxSlices: stitched.maxSlices,
          });
          await sendPageSlicesToOffscreen(vp, domData, canonicalUrl, payloadText, stitched, meta);
          return;
        } catch {
          // Fall back to standard capture below if scroll-stepped capture fails
        }
      }

      let shotData = null;
      let usedDebugger = false;

      if (await ensureTabDebugger()) {
        try {
          shotData = await captureViaDebugger(captureTabId, vp.width, vp.height, domData.fullHeight, 3500);
          usedDebugger = true;
        } catch (err) {
          const msg = err?.message || '';
          if (msg.includes('timed out')) {
            // macOS occluded the background window behind a fullscreen/maximized window;
            // briefly wake compositor for the shot, then immediately restore user's window focus
            try {
              await chrome.windows.update(captureWindowId, { focused: true });
              await sleep(140);
              shotData = await captureViaDebugger(captureTabId, vp.width, vp.height, domData.fullHeight, 4000);
              usedDebugger = true;
            } catch {
              debuggerAttached = false;
            } finally {
              if (sourceWindowId) {
                await chrome.windows.update(sourceWindowId, { focused: true }).catch(() => {});
              }
            }
          } else {
            debuggerAttached = false;
            if (await applyViewportOverride(vp)) {
              try {
                shotData = await captureViaDebugger(captureTabId, vp.width, vp.height, domData.fullHeight, 3500);
                usedDebugger = true;
              } catch {
                debuggerAttached = false;
              }
            }
          }
        }
      }

      if (usedDebugger && shotData) {
        await restorePageLayout(captureTabId);
        const meta = buildCaptureMeta(domData, 'debugger', captureMeta);
        await sendToOffscreen('ADD_PAGE', {
          url: canonicalUrl,
          viewportWidth: vp.width,
          viewportLabel: vp.label,
          title: payloadText.title,
          text: payloadText.text,
          textLines: payloadText.lines,
          semantics: payloadText.semantics,
          audit: domData.audit,
          runtimeErrors: payloadText.runtimeErrors,
          failedRequests: payloadText.failedRequests,
          fullHeight: shotData.fullHeight,
          pngBase64: shotData.pngBase64,
          ...meta,
        });
      } else {
        await chrome.windows
          .update(captureWindowId, { width: Math.max(vp.width, 500), height: vp.height + 90 })
          .catch(() => {});
        const stitched = await captureViaScrollStitch(
          captureTabId,
          captureWindowId,
          domData.innerWidth || vp.width,
          domData.innerHeight || vp.height,
          domData.fullHeight
        );
        await restorePageLayout(captureTabId);
        const meta = buildCaptureMeta(
          domData,
          'scroll-stitch',
          {
            ...captureMeta,
            sliceLimitHit: stitched.sliceLimitHit,
            capturedHeight: stitched.fullHeight,
            maxSlices: stitched.maxSlices,
          },
          ['Fell back to scroll-stitch capture']
        );
        await sendPageSlicesToOffscreen(vp, domData, canonicalUrl, payloadText, stitched, meta);
      }
    };

    const seenViews = new Set();
    const queuedLabels = new Set();
    const runInTab = async (func, ...args) => {
      // Discovery is best effort: a failure here must not lose the page capture
      try {
        const [res] = await withTimeout(
          chrome.scripting.executeScript({ target: { tabId: captureTabId }, func, args }),
          5000,
          'View discovery'
        );
        return res?.result;
      } catch {
        return null;
      }
    };

    while (queue.length > 0 && capturedRoutesCount < maxPages) {
      if (stopMode) break;

      const targetUrl = queue.shift();
      if (visited.has(targetUrl)) continue;
      visited.add(targetUrl);

      const routeEst = Math.min(visited.size + queue.length, maxPages);
      await updateState({
        currentUrl: targetUrl,
        currentViewport: `${viewports[0].width}px`,
        queuedCount: routeEst,
        totalStepsEstimate: routeEst * viewports.length,
      });

      try {
        const { baseUrl, path } = parseViewUrl(targetUrl);
        runtimeErrors = [];
        failedRequests = [];
        networkIdleTracker.reset();

        await navigateToBlank(captureTabId);

        await applyViewportOverride(viewports[0]);

        const navRes = await navigateAndWait(captureTabId, baseUrl, 10000);
        if (stopMode === 'cancel') break;

        // Per-tab zoom resets on navigation; force 100% strictly per-tab before metrics/extraction
        // so user's zoom in other tabs (e.g. 110% per-origin) is untouched and never shrinks the viewport.
        const zoomWarning = await resetTabZoom(captureTabId);

        // Re-apply device override after navigation so cross-process swaps keep exact dimensions
        await applyViewportOverride(viewports[0]);

        let idleTimedOut = false;
        let idleInFlight = 0;
        if (debuggerAttached) {
          const idleRes = await networkIdleTracker.waitForIdle();
          idleTimedOut = idleRes.timedOut;
          idleInFlight = idleRes.inFlightCount;
        } else {
          await sleep(Math.min(settleMs, 1000));
        }

        // Replay the clicks that lead to a button-driven view
        let labelsBefore = [];
        let replayed = true;
        if (path.length) await sleep(settleMs);
        for (const label of path) {
          labelsBefore = (await runInTab(listViewClickables))?.labels || [];
          replayed = await runInTab(clickByLabel, label);
          if (!replayed) break;
        }
        if (!replayed) {
          recordSkippedRoute(targetUrl, 'view_control_not_found');
          continue;
        }

        const { dom: dom0, viewportWarning: vp0Warning } = await extractWithViewportCheck(viewports[0], false);
        const finalOrigin = (() => {
          try {
            return new URL(dom0.finalUrl).origin;
          } catch {
            return origin;
          }
        })();

        if (finalOrigin !== origin) {
          await restorePageLayout(captureTabId);
          recordSkippedRoute(targetUrl, `off_origin_redirect:${finalOrigin}`);
          errors.push({ url: targetUrl, message: `Redirected off-origin to ${finalOrigin}` });
          await updateState({ errors: [...errors] });
          continue;
        }

        for (const rawHref of dom0.hrefs) {
          const norm = normalizeCrawlUrl(rawHref, dom0.finalUrl || targetUrl, origin);
          if (!norm) continue;
          if (isUnsafeAutoRoute(norm)) {
            recordSkippedRoute(norm, 'unsafe_auto_route');
            continue;
          }
          if (!enqueued.has(norm)) {
            enqueued.add(norm);
            queue.push(norm);
          }
        }

        const view = await runInTab(listViewClickables);
        if (path.length && view && seenViews.has(view.signature)) {
          recordSkippedRoute(targetUrl, 'duplicate_view');
          await restorePageLayout(captureTabId);
          continue;
        }
        if (view) seenViews.add(view.signature);
        // Depth 2 covers dropdown items such as a menu that lists several pages
        if (path.length < 2) {
          for (const label of view?.labels || []) {
            if (!isSafeViewLabel(label) || queuedLabels.has(label) || labelsBefore.includes(label)) continue;
            queuedLabels.add(label);
            queue.push(buildViewUrl(baseUrl, [...path, label]));
          }
        }

        const canonicalUrl = path.length
          ? targetUrl
          : normalizeCrawlUrl(dom0.finalUrl, origin, origin) || targetUrl;
        if (canonicalUrl !== targetUrl && visited.has(canonicalUrl)) {
          recordSkippedRoute(targetUrl, `redirected_to_visited:${canonicalUrl}`);
          await restorePageLayout(captureTabId);
          continue;
        }

        const authCheck = detectAuthWall({
          finalUrl: dom0.finalUrl,
          targetUrl,
          hasVisiblePasswordInput: dom0.hasVisiblePasswordInput,
        });
        if (authCheck.isAuthWall && authWallCaptured) {
          visited.add(canonicalUrl);
          recordSkippedRoute(targetUrl, `duplicate_auth_wall:${authCheck.reason || 'auth_wall'}`);
          await restorePageLayout(captureTabId);
          continue;
        }
        if (authCheck.isAuthWall) {
          authWallCaptured = true;
        }

        visited.add(canonicalUrl);
        const payloadText0 = prepareCapturePayloadText(dom0.rawText, dom0);
        const routeCaptureMeta = {
          navTimedOut: navRes.timedOut,
          idleTimedOut,
          idleInFlight,
          authWall: authCheck.isAuthWall,
          zoomWarning,
          viewportWarning: vp0Warning,
        };

        await captureViewportShot(viewports[0], dom0, canonicalUrl, payloadText0, routeCaptureMeta);
        capturedSteps += 1;

        for (let v = 1; v < viewports.length; v++) {
          if (stopMode === 'cancel') break;
          const vp = viewports[v];
          runtimeErrors = [];
          failedRequests = [];

          await updateState({
            capturedCount: capturedSteps,
            currentViewport: `${vp.width}px`,
          });

          const applied = await applyViewportOverride(vp);
          if (!applied) {
            await chrome.windows
              .update(captureWindowId, { width: Math.max(vp.width, 500), height: vp.height + 90 })
              .catch(() => {});
          }

          const { dom: domVp, viewportWarning: vpWarning } = await extractWithViewportCheck(vp, true);
          const payloadTextVp = prepareCapturePayloadText(domVp.rawText, domVp);
          await captureViewportShot(vp, domVp, canonicalUrl, payloadTextVp, {
            authWall: authCheck.isAuthWall,
            viewportWarning: vpWarning,
          });
          capturedSteps += 1;
        }

        if (!authCheck.isAuthWall) {
          capturedRoutesCount += 1;
        }
        const nextRouteEst = Math.min(capturedRoutesCount + queue.length, maxPages);
        await updateState({
          capturedCount: capturedSteps,
          queuedCount: nextRouteEst,
          totalStepsEstimate: nextRouteEst * viewports.length,
        });
      } catch (err) {
        await restorePageLayout(captureTabId);
        errors.push({ url: targetUrl, message: err?.message || 'Failed to capture page' });
        await updateState({ errors: [...errors] });
      }
    }

    if (stopMode === 'cancel' || capturedSteps === 0) {
      await sendToOffscreen('RESET_SESSION', {});
      const firstErr = errors[0]?.message ? ` (${errors[0].message})` : '';
      await updateState({
        status: stopMode === 'cancel' ? 'stopped' : 'error',
        currentViewport: '',
        errorMessage: stopMode === 'cancel' ? 'Capture cancelled.' : `No pages could be captured.${firstErr}`,
      });
      return;
    }

    await updateState({
      status: 'zipping',
      currentViewport: '',
      currentUrl: 'Stitching contact sheets & building ZIP…',
    });

    const zipResult = await sendToOffscreen('FINALIZE_ZIP', {
      origin,
      viewports: viewports.map((v) => v.width),
      includeIndividualPngs: Boolean(config.includeIndividualPngs),
      includeContactSheets: Boolean(config.includeContactSheets),
      tilesPerSheet: Number(config.tilesPerSheet) || 4,
      skippedRoutes: [...skippedRoutesMap.values()],
      crawlErrors: errors,
      extensionVersion,
      captureLoggedOut,
      redactText,
    });

    try {
      await chrome.storage.local.set({ [LAST_TEXT_KEY]: zipResult.textMarkdown || '' });
    } catch {
      // Ignore storage quota errors
    }

    if (zipResult.blobUrl) {
      await chrome.downloads.download({
        url: zipResult.blobUrl,
        filename: zipResult.filename,
        saveAs: false,
      });
    }

    await updateState({
      status: 'done',
      currentUrl: '',
      currentViewport: '',
      lastDownload: {
        filename: zipResult.filename,
        zipSizeBytes: zipResult.zipSizeBytes,
        pageCount: zipResult.pageCount,
        sheetCount: zipResult.sheetCount,
        blobUrl: zipResult.blobUrl,
        completedAt: Date.now(),
      },
    });
  } catch (err) {
    await updateState({
      status: 'error',
      currentViewport: '',
      errorMessage: err?.message || 'Unexpected crawl error',
    });
  } finally {
    chrome.debugger.onDetach.removeListener(onDebuggerDetach);
    chrome.debugger.onEvent.removeListener(onDebuggerEvent);
    if (captureTabId !== null) {
      await detachDebugger(captureTabId);
    }
    if (captureWindowId !== null) {
      await chrome.windows.remove(captureWindowId).catch(() => {});
    }
    crawlRunning = false;
    stopMode = null;
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target === 'offscreen') return false;

  switch (message.type) {
    case 'GET_STATE': {
      initialStateReady
        .then(() => sendResponse({ ok: true, state }))
        .catch(() => sendResponse({ ok: true, state }));
      return true;
    }

    case 'START_CRAWL': {
      if (crawlRunning) {
        sendResponse({ ok: false, error: 'A crawl is already running.' });
        return false;
      }
      runCrawl(message.config);
      sendResponse({ ok: true });
      return false;
    }

    case 'STOP_CRAWL': {
      if (crawlRunning) {
        stopMode = message.zipNow ? 'zip' : 'cancel';
      }
      sendResponse({ ok: true });
      return false;
    }

    case 'GET_LAST_TEXT': {
      chrome.storage.local
        .get(LAST_TEXT_KEY)
        .then((res) => {
          const text = res?.[LAST_TEXT_KEY] || '';
          if (!text) {
            sendResponse({ ok: false, error: 'No captured text available yet.' });
          } else {
            sendResponse({ ok: true, text });
          }
        })
        .catch((err) => sendResponse({ ok: false, error: err?.message || 'Failed to read text' }));
      return true;
    }

    case 'REDOWNLOAD_LAST': {
      initialStateReady
        .then(() => {
          if (state.lastDownload && state.lastDownload.blobUrl) {
            return chrome.downloads
              .download({
                url: state.lastDownload.blobUrl,
                filename: state.lastDownload.filename,
                saveAs: false,
              })
              .then(() => sendResponse({ ok: true }))
              .catch((err) => sendResponse({ ok: false, error: err?.message || 'Download expired' }));
          }
          sendResponse({ ok: false, error: 'No recent ZIP available.' });
          return undefined;
        })
        .catch((err) => sendResponse({ ok: false, error: err?.message || 'Failed to load state' }));
      return true;
    }

    default:
      return false;
  }
});
