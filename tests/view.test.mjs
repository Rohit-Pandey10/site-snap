import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isSafeViewLabel,
  buildViewUrl,
  parseViewUrl,
  listViewClickables,
  clickByLabel,
} from '../lib/view-discovery.js';
import { getRouteKey, sanitizeRouteSlug } from '../lib/url-utils.js';

test('view urls round-trip and get their own route key', () => {
  const url = buildViewUrl('https://a.test/', ['Examples', 'Website example']);
  assert.deepEqual(parseViewUrl(url), { baseUrl: 'https://a.test/', path: ['Examples', 'Website example'] });
  assert.equal(getRouteKey(url), '/ > Examples > Website example');
  assert.equal(sanitizeRouteSlug(getRouteKey(url), 1), '02_Examples_Website_example');
});

test('action buttons are never auto-clicked', () => {
  assert.equal(isSafeViewLabel('How it works'), true);
  assert.equal(isSafeViewLabel('Generate project brief'), false);
  assert.equal(isSafeViewLabel('Sign out'), false);
});

test('listViewClickables and clickByLabel respect scope, disabled, submit, and visibility', async () => {
  const clicked = [];
  const mkEl = ({ text, ariaLabel = '', inScope = true, disabled = false, type = 'button', form = null, visible = true }) => ({
    disabled,
    type,
    form,
    textContent: text,
    getAttribute: (name) => (name === 'aria-label' ? ariaLabel : null),
    closest: () => (inScope ? {} : null),
    getClientRects: () => (visible ? [{}] : []),
    click: () => clicked.push({ text, inScope, disabled, type, form }),
  });

  const bodyBtn = mkEl({ text: 'Compare', inScope: false });
  const disabledBtn = mkEl({ text: 'Compare', inScope: true, disabled: true });
  const submitBtn = mkEl({ text: 'Compare', inScope: true, type: 'submit', form: {} });
  const hiddenBtn = mkEl({ text: 'Compare', inScope: true, visible: false });
  const validNavBtn = mkEl({ text: 'Compare', inScope: true });
  const dupNavBtn = mkEl({ text: 'Compare', inScope: true });
  const ariaBtn = mkEl({ text: '', ariaLabel: 'Examples', inScope: true });

  const prevDocument = globalThis.document;
  globalThis.document = {
    querySelectorAll: () => [bodyBtn, disabledBtn, submitBtn, hiddenBtn, validNavBtn, dupNavBtn, ariaBtn],
    body: { innerText: 'BriefReady landing content' },
  };
  try {
    const listed = listViewClickables();
    assert.deepEqual(listed.labels, ['Compare', 'Examples']);
    assert.equal(listed.signature, '26:BriefReady landing content');

    assert.equal(await clickByLabel('Missing'), false);
    assert.equal(await clickByLabel('Compare'), true);
    assert.equal(clicked.length, 1);
    assert.equal(clicked[0].inScope, true);
    assert.equal(clicked[0].disabled, false);
    assert.equal(clicked[0].form, null);
  } finally {
    globalThis.document = prevDocument;
  }
});
