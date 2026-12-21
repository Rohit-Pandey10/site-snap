const TRACKED_RESOURCE_TYPES = new Set([
  'XHR',
  'Fetch',
  'Document',
  'Script',
  'Stylesheet',
  'Image',
]);

const AUTH_PATH_RE = /(^|\/)(login|log-in|log_in|signin|sign-in|sign_in|auth|sso|oauth)(\/|$)/i;
const NON_AUTH_PASSWORD_PATH_RE = /(^|\/)(signup|sign-up|sign_up|register|registration|create-account|onboarding|reset-password|forgot-password|change-password|update-password|password|settings|account|profile|security)(\/|$)/i;
const UNSAFE_PATH_RE = /(^|\/)(logout|log-out|log_out|signout|sign-out|sign_out|logoff|log-off|log_off|delete|destroy|remove|unsubscribe|deactivate|revoke|purge|delete-account|close-account|cancel-subscription)(\/|$)/i;
const UNSAFE_QUERY_KEYS = new Set([
  'logout', 'signout', 'logoff', 'unsubscribe', 'delete', 'destroy', 'remove', 'deactivate', 'revoke', 'purge',
]);
const UNSAFE_ACTION_RE = /^(delete|destroy|remove|logout|log-out|log_out|signout|sign-out|sign_out|logoff|log-off|log_off|unsubscribe|deactivate|revoke|purge)$/i;

/**
 * Returns true if a URL looks like a destructive or session-ending GET route
 * that an automated crawler should never visit.
 */
export function isUnsafeAutoRoute(urlString) {
  try {
    const u = new URL(urlString);
    const pathname = u.pathname.toLowerCase();
    if (UNSAFE_PATH_RE.test(pathname)) {
      return true;
    }
    for (const [key, val] of u.searchParams.entries()) {
      const k = key.toLowerCase();
      const v = val.toLowerCase();
      if (UNSAFE_QUERY_KEYS.has(k)) {
        return true;
      }
      if ((k === 'action' || k === '_method' || k === 'method' || k === 'do' || k === 'cmd' || k === 'op') && UNSAFE_ACTION_RE.test(v)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Returns true if the URL path resembles a login / auth-wall endpoint.
 */
export function isAuthPath(urlString) {
  try {
    const pathname = new URL(urlString).pathname;
    return AUTH_PATH_RE.test(pathname);
  } catch {
    return false;
  }
}

/**
 * Returns true if the URL path commonly contains a legitimate password input
 * that is NOT a login wall (e.g., signup, change password, account security).
 */
export function isNonAuthPasswordPath(urlString) {
  try {
    const pathname = new URL(urlString).pathname;
    return NON_AUTH_PASSWORD_PATH_RE.test(pathname);
  } catch {
    return false;
  }
}

/**
 * Detect whether a captured page is an authentication wall.
 * Primary signal: redirected from a non-auth route onto an auth-like path,
 * or visible <input type="password"> on a login/unrecognized route.
 * Signup and settings/change-password paths are not classified as login walls.
 */
export function detectAuthWall({ finalUrl, targetUrl, hasVisiblePasswordInput }) {
  if (finalUrl && targetUrl && isAuthPath(finalUrl) && !isAuthPath(targetUrl)) {
    return { isAuthWall: true, reason: 'redirected_to_auth_path' };
  }
  if (hasVisiblePasswordInput) {
    if (finalUrl && isNonAuthPasswordPath(finalUrl) && !isAuthPath(finalUrl)) {
      return { isAuthWall: false, reason: null };
    }
    return { isAuthWall: true, reason: 'visible_password_input' };
  }
  return { isAuthWall: false, reason: null };
}

/**
 * Create a CDP Network idle tracker with an injectable clock/timers.
 * Only tracks request types that reliably finish (XHR, Fetch, Document, Script, Stylesheet, Image)
 * and ignores long-lived streams (WebSocket, EventSource, Ping, etc.).
 */
export function createNetworkIdleTracker({
  idleMs = 450,
  maxWaitMs = 4000,
  now = () => Date.now(),
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  const inFlight = new Set();
  let activeWait = null;

  const clearWaitTimers = (waiter) => {
    if (!waiter) return;
    if (waiter.idleTimer !== null) {
      clearTimeoutFn(waiter.idleTimer);
      waiter.idleTimer = null;
    }
    if (waiter.capTimer !== null) {
      clearTimeoutFn(waiter.capTimer);
      waiter.capTimer = null;
    }
  };

  const settleWaiter = (timedOut) => {
    if (!activeWait) return;
    const waiter = activeWait;
    activeWait = null;
    clearWaitTimers(waiter);
    waiter.resolve({
      timedOut,
      inFlightCount: inFlight.size,
      elapsedMs: Math.max(0, now() - waiter.startTime),
    });
  };

  const scheduleIdleTimer = () => {
    if (!activeWait) return;
    if (activeWait.idleTimer !== null) {
      clearTimeoutFn(activeWait.idleTimer);
      activeWait.idleTimer = null;
    }
    if (inFlight.size === 0) {
      activeWait.idleTimer = setTimeoutFn(() => {
        settleWaiter(false);
      }, idleMs);
    }
  };

  return {
    reset() {
      inFlight.clear();
      if (activeWait) {
        settleWaiter(false);
      }
    },

    onRequestWillBeSent(params) {
      const requestId = params?.requestId;
      const type = params?.type;
      if (!requestId || !TRACKED_RESOURCE_TYPES.has(type)) return;
      inFlight.add(requestId);
      if (activeWait && activeWait.idleTimer !== null) {
        clearTimeoutFn(activeWait.idleTimer);
        activeWait.idleTimer = null;
      }
    },

    onRequestFinished(params) {
      const requestId = params?.requestId;
      if (!requestId) return;
      if (!inFlight.delete(requestId)) return;
      if (activeWait && inFlight.size === 0) {
        scheduleIdleTimer();
      }
    },

    getInFlightCount() {
      return inFlight.size;
    },

    waitForIdle() {
      if (activeWait) {
        settleWaiter(false);
      }
      return new Promise((resolve) => {
        const waiter = {
          startTime: now(),
          idleTimer: null,
          capTimer: null,
          resolve,
        };
        activeWait = waiter;
        waiter.capTimer = setTimeoutFn(() => {
          settleWaiter(true);
        }, maxWaitMs);
        if (inFlight.size === 0) {
          scheduleIdleTimer();
        }
      });
    },
  };
}
