const PREFS_KEY = 'siteSnapPrefsV6';

const els = {
  statusPill: document.getElementById('statusPill'),
  targetOrigin: document.getElementById('targetOrigin'),
  unsupportedNotice: document.getElementById('unsupportedNotice'),
  progressPanel: document.getElementById('progressPanel'),
  progressFill: document.getElementById('progressFill'),
  progressRoute: document.getElementById('progressRoute'),
  progressRatio: document.getElementById('progressRatio'),
  viewportMode: document.getElementById('viewportMode'),
  maxPages: document.getElementById('maxPages'),
  settleMs: document.getElementById('settleMs'),
  tilesPerSheet: document.getElementById('tilesPerSheet'),
  includeContactSheets: document.getElementById('includeContactSheets'),
  includeIndividualPngs: document.getElementById('includeIndividualPngs'),
  useSitemap: document.getElementById('useSitemap'),
  scrollAnimMode: document.getElementById('scrollAnimMode'),
  captureLoggedOut: document.getElementById('captureLoggedOut'),
  redactText: document.getElementById('redactText'),
  privacyNotice: document.getElementById('privacyNotice'),
  extraRoutes: document.getElementById('extraRoutes'),
  errorBox: document.getElementById('errorBox'),
  downloadBar: document.getElementById('downloadBar'),
  downloadName: document.getElementById('downloadName'),
  downloadMeta: document.getElementById('downloadMeta'),
  copyTextBtn: document.getElementById('copyTextBtn'),
  redownloadBtn: document.getElementById('redownloadBtn'),
  startBtn: document.getElementById('startBtn'),
  runningActions: document.getElementById('runningActions'),
  stopZipBtn: document.getElementById('stopZipBtn'),
  cancelBtn: document.getElementById('cancelBtn'),
};

let activeTabUrl = null;
let activeWindowId = null;
let isHttpTarget = false;
let copyResetTimer = null;

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function readConfigFromUi() {
  return {
    startUrl: activeTabUrl,
    sourceWindowId: activeWindowId,
    viewportMode: els.viewportMode.value || '1440+390',
    maxPages: Math.min(Math.max(Number(els.maxPages.value) || 25, 1), 100),
    settleMs: Number(els.settleMs.value) || 250,
    tilesPerSheet: Number(els.tilesPerSheet.value) || 4,
    includeContactSheets: els.includeContactSheets.checked,
    includeIndividualPngs: els.includeIndividualPngs.checked,
    useSitemap: els.useSitemap.checked,
    scrollAnimMode: els.scrollAnimMode.checked,
    captureLoggedOut: els.captureLoggedOut.checked,
    redactText: els.redactText.checked,
    extraRoutes: els.extraRoutes.value,
  };
}

function syncPrivacyNotice() {
  if (!els.privacyNotice) return;
  if (els.captureLoggedOut.checked) {
    els.privacyNotice.textContent = 'Opens an incognito window (requires "Allow in Incognito" in chrome://extensions). Screenshots are not redacted.';
  } else {
    els.privacyNotice.textContent = 'Uses your current session. Screenshots are not redacted—check before sharing exports with an AI.';
  }
}

async function savePrefs() {
  const cfg = readConfigFromUi();
  await chrome.storage.local.set({
    [PREFS_KEY]: {
      viewportMode: cfg.viewportMode,
      maxPages: cfg.maxPages,
      settleMs: cfg.settleMs,
      tilesPerSheet: cfg.tilesPerSheet,
      includeContactSheets: cfg.includeContactSheets,
      includeIndividualPngs: cfg.includeIndividualPngs,
      useSitemap: cfg.useSitemap,
      scrollAnimMode: cfg.scrollAnimMode,
      captureLoggedOut: cfg.captureLoggedOut,
      redactText: cfg.redactText,
    },
  });
}

async function restorePrefs() {
  const res = await chrome.storage.local.get(PREFS_KEY);
  const p = res?.[PREFS_KEY];
  if (!p) {
    syncPrivacyNotice();
    return;
  }
  if (p.viewportMode) els.viewportMode.value = String(p.viewportMode);
  if (p.maxPages) els.maxPages.value = String(p.maxPages);
  if (p.settleMs) els.settleMs.value = String(p.settleMs);
  if (p.tilesPerSheet) els.tilesPerSheet.value = String(p.tilesPerSheet);
  if (typeof p.includeContactSheets === 'boolean') els.includeContactSheets.checked = p.includeContactSheets;
  if (typeof p.includeIndividualPngs === 'boolean') els.includeIndividualPngs.checked = p.includeIndividualPngs;
  if (typeof p.useSitemap === 'boolean') els.useSitemap.checked = p.useSitemap;
  if (typeof p.scrollAnimMode === 'boolean') els.scrollAnimMode.checked = p.scrollAnimMode;
  if (typeof p.captureLoggedOut === 'boolean') els.captureLoggedOut.checked = p.captureLoggedOut;
  if (typeof p.redactText === 'boolean') els.redactText.checked = p.redactText;
  syncPrivacyNotice();
}

function setInputsDisabled(disabled) {
  els.viewportMode.disabled = disabled;
  els.maxPages.disabled = disabled;
  els.settleMs.disabled = disabled;
  els.tilesPerSheet.disabled = disabled;
  els.includeContactSheets.disabled = disabled;
  els.includeIndividualPngs.disabled = disabled;
  els.useSitemap.disabled = disabled;
  els.scrollAnimMode.disabled = disabled;
  els.captureLoggedOut.disabled = disabled;
  els.redactText.disabled = disabled;
  els.extraRoutes.disabled = disabled;
}

function renderState(state) {
  const isRunning = state.status === 'crawling' || state.status === 'zipping';
  setInputsDisabled(isRunning);

  const pillMap = {
    crawling: ['Crawling', 'pill-active'],
    zipping: ['Exporting', 'pill-active'],
    done: ['Done', 'pill-positive'],
    stopped: ['Stopped', 'pill-neutral'],
    error: ['Error', 'pill-negative'],
  };
  if (pillMap[state.status]) {
    const [label, cls] = pillMap[state.status];
    els.statusPill.hidden = false;
    els.statusPill.textContent = label;
    els.statusPill.className = `pill ${cls}`;
  } else {
    els.statusPill.hidden = true;
  }

  const captured = Number(state.capturedCount) || 0;
  const queued = Number(state.queuedCount) || 0;
  const totalEst = Number(state.totalStepsEstimate) || Math.max(queued, 1);

  if (isRunning) {
    els.progressPanel.hidden = false;
    const pct = state.status === 'zipping' ? 100 : Math.min(100, Math.round((captured / Math.max(totalEst, 1)) * 100));
    els.progressFill.style.width = `${pct}%`;

    let displayRoute = state.currentUrl || 'Starting…';
    try {
      if (state.currentUrl.startsWith('http')) {
        const u = new URL(state.currentUrl);
        displayRoute = `${u.pathname}${u.search}`;
      }
    } catch {
      // Keep raw message
    }
    const vpPrefix = state.currentViewport ? `[${state.currentViewport}] ` : '';
    els.progressRoute.textContent = `${vpPrefix}${displayRoute}`;
    els.progressRatio.textContent = `${captured} / ${Math.max(totalEst, captured)}`;
  } else {
    els.progressPanel.hidden = true;
  }

  els.startBtn.hidden = isRunning;
  els.runningActions.hidden = !isRunning;
  els.startBtn.disabled = !isHttpTarget || isRunning;
  els.stopZipBtn.disabled = state.status !== 'crawling' || captured === 0;
  els.cancelBtn.disabled = state.status === 'zipping';

  if (state.status === 'error' && state.errorMessage) {
    els.errorBox.hidden = false;
    els.errorBox.textContent = state.errorMessage;
  } else if (state.errors && state.errors.length > 0 && !isRunning) {
    els.errorBox.hidden = false;
    els.errorBox.textContent = `${state.errors.length} capture(s) failed and were skipped.`;
  } else {
    els.errorBox.hidden = true;
  }

  if (state.lastDownload && !isRunning) {
    els.downloadBar.hidden = false;
    const dl = state.lastDownload;
    const hasZip = Boolean(dl.blobUrl);
    els.redownloadBtn.hidden = !hasZip;
    els.downloadName.textContent = dl.filename;
    els.downloadName.title = dl.filename;
    els.downloadMeta.textContent = `${dl.pageCount} routes · ${dl.sheetCount} sheets · ${formatBytes(dl.zipSizeBytes)}`;
  } else {
    els.downloadBar.hidden = true;
  }
}

async function init() {
  await restorePrefs();

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.url && /^https?:\/\//i.test(tab.url)) {
    isHttpTarget = true;
    activeTabUrl = tab.url;
    activeWindowId = tab.windowId;
    const u = new URL(tab.url);
    els.targetOrigin.textContent = `${u.host}${u.pathname}`;
    els.targetOrigin.title = tab.url;
    els.unsupportedNotice.hidden = true;
  } else {
    isHttpTarget = false;
    els.targetOrigin.textContent = tab?.url || 'Unsupported tab';
    els.unsupportedNotice.hidden = false;
  }

  const res = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
  if (res?.ok && res.state) {
    renderState(res.state);
  }
}

for (const inputEl of [
  els.viewportMode,
  els.maxPages,
  els.settleMs,
  els.tilesPerSheet,
  els.includeContactSheets,
  els.includeIndividualPngs,
  els.useSitemap,
  els.scrollAnimMode,
  els.captureLoggedOut,
  els.redactText,
]) {
  inputEl.addEventListener('change', () => {
    syncPrivacyNotice();
    savePrefs();
  });
}

els.startBtn.addEventListener('click', async () => {
  if (!isHttpTarget || !activeTabUrl) return;
  const config = readConfigFromUi();
  await savePrefs();
  const res = await chrome.runtime.sendMessage({ type: 'START_CRAWL', config });
  if (!res?.ok && res?.error) {
    els.errorBox.hidden = false;
    els.errorBox.textContent = res.error;
  }
});

els.stopZipBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'STOP_CRAWL', zipNow: true });
});

els.cancelBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'STOP_CRAWL', zipNow: false });
});

els.copyTextBtn.addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({ type: 'GET_LAST_TEXT' });
  if (!res?.ok || !res.text) {
    els.errorBox.hidden = false;
    els.errorBox.textContent = res?.error || 'No text available to copy.';
    return;
  }
  await navigator.clipboard.writeText(res.text);
  els.copyTextBtn.textContent = 'Copied!';
  if (copyResetTimer) clearTimeout(copyResetTimer);
  copyResetTimer = setTimeout(() => {
    els.copyTextBtn.textContent = 'Copy Text';
  }, 1500);
});

els.redownloadBtn.addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({ type: 'REDOWNLOAD_LAST' });
  if (!res?.ok && res?.error) {
    els.errorBox.hidden = false;
    els.errorBox.textContent = res.error;
  }
});

chrome.runtime.onMessage.addListener((message) => {
  if (message && message.type === 'STATE_UPDATED' && message.state) {
    renderState(message.state);
  }
});

init();
