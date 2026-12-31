// The Xero ledger -> one week for the weekly board. Same definitions as the weekly e-mail
// (email-reports.ts): invoiced = invoice date, collected = payment date, legal cases left out of
// owed and overdue. Pure, so it is tested without Xero.
import { buildOverview, collectPayments, fmtMoney, xeroDay, type LegalSettings, type OvInvoice, type OvPayment } from './account-overview';

const BILLABLE = new Set(['PAID', 'AUTHORISED', 'SUBMITTED']);
type Week = { start: string; end: string; prevStart: string; prevEnd: string };

export function financeWeekly(invoices: OvInvoice[], payments: OvPayment[] | null, w: Week, now: Date = new Date(), legal: Partial<LegalSettings> | null = null) {
  const ov = buildOverview(invoices, payments, now, { legal }), cur = ov.currency;
  const { pays } = collectPayments(invoices, payments);
  const bills = invoices.filter(i => (!i.Type || i.Type === 'ACCREC') && BILLABLE.has(String(i.Status)));
  const within = (d: string | null, a: string, b: string) => !!d && d >= a && d <= b;
  const paid = (a: string, b: string) => pays.filter(p => within(p.date, a, b)).reduce((s, p) => s + p.amount, 0);
  const billed = (a: string, b: string) => bills.filter(i => within(xeroDay(i.Date), a, b)).reduce((s, i) => s + (i.Total || 0), 0);
  const money = (n: number) => fmtMoney(n, cur);
  const late = ov.clients.filter(c => c.overdue > 0.005 && !c.inLegal).sort((a, b) => b.oldestOverdueDays - a.oldestOverdueDays);
  const red = late.filter(c => c.lateLevel === 'red').length, orange = late.filter(c => c.lateLevel === 'orange').length;
  const tone = { green: 'green', orange: 'amber', red: 'red' } as const;
  return {
    metrics: [
      { label: 'Collected', value: money(paid(w.start, w.end)), tone: 'grey', hint: `${money(paid(w.prevStart, w.prevEnd))} the week before` },
      { label: 'Invoiced', value: money(billed(w.start, w.end)), tone: 'grey', hint: `${money(billed(w.prevStart, w.prevEnd))} the week before` },
      { label: 'Owed to us now', value: money(ov.kpis.outstanding), tone: 'grey', hint: 'Legal cases left out' },
      { label: 'Overdue now', value: money(ov.kpis.overdue), tone: red ? 'red' : orange ? 'amber' : 'green' },
      { label: 'Clients 3+ months late', value: red, tone: red ? 'red' : 'green' },
    ],
    table: { columns: ['Client late', 'Overdue', 'Months late'], rows: late.map(c => [c.name, money(c.overdue), { v: c.monthsLate, tone: tone[c.lateLevel] }]) },
    sourceNote: 'invoices and payments in Xero',
  };
}
