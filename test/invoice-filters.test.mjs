// v2.26.1 — Draft / Paid / All on the Invoices tab. app.js is a classic script, so
// `window.loadInvoices = (...a) => loadInvoices(...a)` replaced the function with
// itself and every call overflowed the stack: the list never changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const code = readFileSync(new URL('../public/static/app.js', import.meta.url), 'utf8');

function boot(get) {
  const list = { innerHTML: 'waiting list' };
  const noop = () => {};
  const store = { getItem: () => null, setItem: noop, removeItem: noop };
  const ctx = {
    console: { log: noop, warn: noop, error: noop, info: noop }, URLSearchParams, URL, Date, Intl, Promise,
    setTimeout: noop, setInterval: noop, clearInterval: noop, clearTimeout: noop,
    localStorage: store, sessionStorage: store,
    location: { search: '', pathname: '/app', href: 'https://x/app', hostname: 'x', origin: 'https://x', hash: '' },
    history: { replaceState: noop }, fetch: async () => ({ ok: true, json: async () => ({}) }), navigator: {}, addEventListener: noop,
    document: { addEventListener: noop, querySelectorAll: () => [], querySelector: () => null, cookie: '', readyState: 'loading',
      getElementById: (id) => (id === 'invoiceList' ? list : null) },
    axios: { get, post: get, defaults: { headers: { common: {} } }, interceptors: { request: { use: noop }, response: { use: noop } } },
  };
  ctx.window = ctx; ctx.globalThis = ctx;
  vm.runInNewContext(code, ctx);
  return { ctx, list };
}

test('Draft asks Xero for drafts and shows them', async () => {
  const urls = [];
  const { ctx, list } = boot(async (u) => { urls.push(u); return { data: [{ InvoiceNumber: 'GC-1', Contact: { Name: 'Acme' }, Date: '2026-12-01', DueDate: '2026-12-15', Total: 100, AmountDue: 100, Status: 'DRAFT' }] }; });
  await ctx.window.loadInvoices('DRAFT');
  assert.ok(urls.includes('/api/invoices?status=DRAFT'));
  assert.match(list.innerHTML, /GC-1/);
  assert.match(list.innerHTML, /Acme/);
});

test('a failed load says so instead of leaving the previous list', async () => {
  const { ctx, list } = boot(async () => { throw new Error('401'); });
  await ctx.window.loadInvoices('PAID');
  assert.match(list.innerHTML, /Could not load/);
});
