// v2.25.0 — read-only Xero quotes view + "Closing without a quote".
// Pure functions (no I/O) so they can be tested. Nothing here writes to Xero.

export const QUOTE_STATUSES = ['DRAFT', 'SENT', 'ACCEPTED', 'DECLINED', 'INVOICED'] as const;
export type QuoteStatus = (typeof QUOTE_STATUSES)[number];

export interface QuoteRow {
  quoteId: string; number: string; client: string; contactId: string; title: string;
  date: string | null; expiry: string | null; status: string; total: number; currency: string;
  expired: boolean; daysToExpiry: number | null;
}
export interface QuoteSummary {
  out: { count: number; value: number };
  byStatus: Record<string, { count: number; value: number }>;
  currencies: string[]; mixedCurrency: boolean;
}
export interface ClosingCompany { name: string; url?: string; owner?: string }
export interface ClosingGap extends ClosingCompany { quotes: Array<{ number: string; status: string }>; reason: 'no-quote' | 'draft-only' | 'declined-only' }

/** Xero dates: "/Date(1700000000000+0000)/" or ISO. Returns YYYY-MM-DD or null. */
export function xeroDay(v: unknown): string | null {
  if (!v || typeof v !== 'string') return null;
  const m = v.match(/\/Date\((-?\d+)/);
  const d = m ? new Date(parseInt(m[1], 10)) : new Date(v);
  return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

const daysBetween = (from: string, to: string) => Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000);

export function normalizeQuotes(raw: any[], today: string): QuoteRow[] {
  return (raw || []).map((q) => {
    const expiry = xeroDay(q.ExpiryDate);
    const status = String(q.Status || '').toUpperCase();
    const dte = expiry ? daysBetween(today, expiry) : null;
    return {
      quoteId: String(q.QuoteID || ''), number: String(q.QuoteNumber || ''), client: String(q.Contact?.Name || ''),
      contactId: String(q.Contact?.ContactID || ''), title: String(q.Title || ''),
      date: xeroDay(q.Date), expiry, status, total: Number(q.Total) || 0, currency: String(q.CurrencyCode || ''),
      expired: status === 'SENT' && dte != null && dte < 0, daysToExpiry: dte,
    };
  }).sort((a, b) => (b.date || '').localeCompare(a.date || '') || b.number.localeCompare(a.number));
}

export function summarizeQuotes(rows: QuoteRow[]): QuoteSummary {
  const byStatus: Record<string, { count: number; value: number }> = {};
  for (const s of QUOTE_STATUSES) byStatus[s] = { count: 0, value: 0 };
  for (const r of rows) {
    const b = (byStatus[r.status] ||= { count: 0, value: 0 });
    b.count++; b.value += r.total;
  }
  const currencies = [...new Set(rows.map((r) => r.currency).filter(Boolean))];
  const round = (n: number) => Math.round(n * 100) / 100;
  for (const k of Object.keys(byStatus)) byStatus[k].value = round(byStatus[k].value);
  return { out: { count: byStatus.SENT.count, value: byStatus.SENT.value }, byStatus, currencies, mixedCurrency: currencies.length > 1 };
}

const SUFFIX = /\b(inc|incorporated|corp|corporation|co|company|llc|llp|lp|ltd|limited|plc|ag|gmbh|sa|sas|sarl|bv|nv|pty|usa|us)\b/g;
/** Same idea as the client key matching: case/punctuation/legal-suffix insensitive name. */
export function matchKey(name: string): string {
  return String(name || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/\./g, '').replace(/&/g, ' and ').replace(/[^a-z0-9 ]+/g, ' ').replace(SUFFIX, ' ').replace(/\s+/g, ' ').trim();
}

/** Closing companies that have no SENT or ACCEPTED (or INVOICED) quote in Xero. */
export function closingWithoutQuote(closing: ClosingCompany[], quotes: QuoteRow[]): ClosingGap[] {
  const byKey = new Map<string, QuoteRow[]>();
  for (const q of quotes) { const k = matchKey(q.client); if (k) (byKey.get(k) || byKey.set(k, []).get(k)!).push(q); }
  const gaps: ClosingGap[] = [];
  for (const c of closing) {
    const qs = byKey.get(matchKey(c.name)) || [];
    if (qs.some((q) => ['SENT', 'ACCEPTED', 'INVOICED'].includes(q.status))) continue;
    const reason = !qs.length ? 'no-quote' : qs.some((q) => q.status === 'DRAFT') ? 'draft-only' : 'declined-only';
    gaps.push({ ...c, quotes: qs.map((q) => ({ number: q.number, status: q.status })), reason });
  }
  return gaps;
}
