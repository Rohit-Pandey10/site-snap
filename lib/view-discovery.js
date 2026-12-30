// Discovers button-driven views (SPA navigation with no URL or <a href>).
const PREFIX = '#view=';
// Labels that may send, delete or change data are never auto-clicked.
const UNSAFE = /\b(delete|remove|log ?out|sign ?out|send|submit|generate|buy|pay|order|subscribe|clear|reset|paste|copy|download|upload|save|confirm)\b/i;

export const isSafeViewLabel = (label) =>
  Boolean(label) && label.length <= 60 && !UNSAFE.test(label);

export const buildViewUrl = (baseUrl, path) =>
  `${baseUrl.split('#')[0]}${PREFIX}${encodeURIComponent(JSON.stringify(path))}`;

export function parseViewUrl(url) {
  const at = url.indexOf(PREFIX);
  if (at === -1) return { baseUrl: url, path: [] };
  return {
    baseUrl: url.slice(0, at),
    path: JSON.parse(decodeURIComponent(url.slice(at + PREFIX.length))),
  };
}

// Injected into the page: must be self-contained.
export function listViewClickables() {
  const scope = 'header, nav, footer, [role="navigation"], [role="tablist"], [role="menu"]';
  const labels = [];
  for (const el of document.querySelectorAll('button, [role="tab"], [role="menuitem"], summary, a:not([href])')) {
    if (!el.closest(scope) || el.disabled || !el.getClientRects().length) continue;
    if (el.type === 'submit' && el.form) continue;
    const label = (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim();
    if (label && !labels.includes(label)) labels.push(label);
  }
  const text = (document.body.innerText ?? document.body.textContent).replace(/\s+/g, ' ').trim();
  return { labels, signature: `${text.length}:${text.slice(0, 4000)}` };
}

// Injected into the page: must be self-contained.
export async function clickByLabel(wanted) {
  const scope = 'header, nav, footer, [role="navigation"], [role="tablist"], [role="menu"]';
  const el = [...document.querySelectorAll('button, [role="tab"], [role="menuitem"], summary, a:not([href])')]
    .find((e) => e.closest(scope) && !e.disabled && !(e.type === 'submit' && e.form) &&
      e.getClientRects().length &&
      (e.getAttribute('aria-label') || e.textContent || '').replace(/\s+/g, ' ').trim() === wanted);
  if (!el) return false;
  el.click();
  await new Promise((r) => setTimeout(r, 700));
  return true;
}
