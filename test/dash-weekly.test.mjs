// /api/weekly for the weekly board: who may read it, and the figures. Xero is not called.
import test from 'node:test';
import assert from 'node:assert/strict';
import app from '../src/entry.tsx';
import { financeWeekly } from '../src/services/dash-weekly.ts';
import { buildWeeklyReport } from '../src/services/email-reports.ts';
import { pass, refused, KEYS_URL, keysResponse } from './dash-pass.mjs';
let others = 0;
globalThis.fetch = async (u) => { if (String(u) === KEYS_URL) return keysResponse(); others++; return Response.json({}); };
const env = { XERO_CLIENT_ID: 'id', XERO_CLIENT_SECRET: 'sec', GOALS_KV: { get: async () => null, put: async () => {}, delete: async () => {} } };
const get = (auth, q = 'start=2026-12-21&end=2026-12-27') => app.request('https://finance.gershon.ai/api/weekly?' + q, { headers: auth ? { Authorization: auth } : {} }, env);

test('only the board gets in', async () => {
  for (const a of await refused('finance')) assert.equal((await get(a)).status, 401, a);
  assert.equal(others, 0);
  assert.equal((await get(await pass('finance'), 'start=2026-12-22&end=2026-12-27')).status, 400);
  assert.equal((await get(await pass('finance'))).status, 503, 'no Xero credential stored: says so, no figures');
});
test('same figures as the weekly e-mail for the same week', () => {
  const inv = (n, Date, DueDate, Total, AmountDue, Name) => ({ InvoiceID: n, InvoiceNumber: n, Type: 'ACCREC', Status: AmountDue ? 'AUTHORISED' : 'PAID', Date, DueDate, Total, AmountDue, AmountPaid: Total - AmountDue, CurrencyCode: 'USD', Contact: { Name, ContactID: Name } });
  const invoices = [inv('1', '2026-12-21', '2027-01-20', 1000, 1000, 'Alpha'), inv('2', '2026-12-27', '2027-01-26', 500, 0, 'Beta'), inv('3', '2026-12-28', '2027-01-27', 9000, 9000, 'Alpha'), inv('4', '2026-08-10', '2026-09-10', 700, 700, 'Gamma')];
  const payments = [{ Date: '2026-12-27', Amount: 500, Status: 'AUTHORISED', PaymentType: 'ACCRECPAYMENT', Invoice: { InvoiceID: '2', InvoiceNumber: '2', Type: 'ACCREC', Contact: { Name: 'Beta', ContactID: 'Beta' } } }];
  const now = new Date('2026-12-28T15:00:00Z');
  const d = financeWeekly(invoices, payments, { start: '2026-12-21', end: '2026-12-27', prevStart: '2026-12-14', prevEnd: '2026-12-20' }, now);
  const mail = buildWeeklyReport(invoices, payments, now).data;
  const v = (l) => d.metrics.find((m) => m.label === l).value, n = (s) => Number(String(s).replace(/[^\d.-]/g, ''));
  assert.equal(n(v('Collected')), mail.collected); assert.equal(n(v('Invoiced')), mail.invoiced); assert.equal(n(v('Overdue now')), mail.overdue); assert.equal(n(v('Owed to us now')), mail.outstanding);
  assert.equal(mail.invoiced, 1500); assert.equal(v('Clients 3+ months late'), 1); assert.equal(d.table.rows[0][0], 'Gamma');
});
