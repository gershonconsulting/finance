// v2.25.0 — Xero quotes summary + Closing-without-quote matching. Pure functions, no network, nothing written.
// Run: node --experimental-strip-types --test test/quotes.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeQuotes, summarizeQuotes, closingWithoutQuote, matchKey, xeroDay } from '../src/services/quotes.ts';
import { loadClosing, CLOSING_SNAPSHOT } from '../src/services/closing.ts';

const raw = [
  { QuoteID: 'a', QuoteNumber: 'QU-0001', Contact: { Name: 'Phytokana Ingredients Inc.', ContactID: 'c1' }, Date: '/Date(1764720000000+0000)/', ExpiryDate: '2026-12-31T00:00:00', Status: 'SENT', Total: 12000, CurrencyCode: 'USD', Title: 'US launch' },
  { QuoteID: 'b', QuoteNumber: 'QU-0002', Contact: { Name: 'ANSANA' }, Date: '2026-11-01T00:00:00', ExpiryDate: '2026-11-30T00:00:00', Status: 'SENT', Total: 3000.5, CurrencyCode: 'USD' },
  { QuoteID: 'c', QuoteNumber: 'QU-0003', Contact: { Name: 'DLOC Biosystems' }, Date: '2026-10-01', Status: 'DRAFT', Total: 5000, CurrencyCode: 'USD' },
  { QuoteID: 'd', QuoteNumber: 'QU-0004', Contact: { Name: 'DUKE Analytics' }, Date: '2026-09-01', Status: 'DECLINED', Total: 7000, CurrencyCode: 'USD' },
  { QuoteID: 'e', QuoteNumber: 'QU-0005', Contact: { Name: 'Other Co' }, Date: '2026-08-01', Status: 'ACCEPTED', Total: 100, CurrencyCode: 'USD' },
];
const rows = normalizeQuotes(raw, '2026-12-08');

test('xero date formats', () => {
  assert.equal(xeroDay('/Date(1764720000000+0000)/'), '2025-12-03');
  assert.equal(xeroDay('2026-11-30T00:00:00'), '2026-11-30');
  assert.equal(xeroDay(undefined), null);
});

test('summary: out = SENT only, per-status counts and value', () => {
  const s = summarizeQuotes(rows);
  assert.deepEqual(s.out, { count: 2, value: 15000.5 });
  assert.equal(s.byStatus.DRAFT.count, 1);
  assert.equal(s.byStatus.DECLINED.value, 7000);
  assert.equal(s.byStatus.ACCEPTED.count, 1);
  assert.equal(s.byStatus.INVOICED.count, 0);
  assert.equal(s.mixedCurrency, false);
});

test('expired SENT quotes are flagged', () => {
  assert.equal(rows.find((r) => r.number === 'QU-0002').expired, true);
  assert.equal(rows.find((r) => r.number === 'QU-0001').expired, false);
});

test('name matching ignores case, punctuation and legal suffixes', () => {
  assert.equal(matchKey('Phytokana Ingredients Inc.'), matchKey('PHYTOKANA INGREDIENTS'));
  assert.equal(matchKey('Smartone S.A.'), matchKey('smartone'));
});

test('closing without a quote', () => {
  const closing = [{ name: 'Phytokana Ingredients' }, { name: 'Ansana' }, { name: 'DLOC Biosystems' }, { name: 'DUKE Analytics' }, { name: 'Smartone' }];
  const g = closingWithoutQuote(closing, rows);
  assert.deepEqual(g.map((x) => [x.name, x.reason]), [['DLOC Biosystems', 'draft-only'], ['DUKE Analytics', 'declined-only'], ['Smartone', 'no-quote']]);
});

test('closing source falls back to the snapshot without a key, and on Streak failure', async () => {
  assert.equal((await loadClosing({})).source, 'snapshot');
  assert.equal(CLOSING_SNAPSHOT.length, 6);
  const bad = await loadClosing({ STREAK_API_KEY: 'x' }, async () => ({ ok: false, status: 401 }));
  assert.equal(bad.source, 'snapshot'); assert.ok(bad.note);
  const live = await loadClosing({ STREAK_API_KEY: 'x' }, async () => ({ ok: true, json: async () => [{ name: 'A', stageKey: '5015', boxKey: 'k' }, { name: 'B', stageKey: '5002' }] }));
  assert.deepEqual(live.companies.map((c) => c.name), ['A']);
});
