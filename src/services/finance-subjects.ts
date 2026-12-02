// v2.24.0 — Finance e-mail subjects follow the Gershon.AI standard (Olivier, 2026-12-01):
//   TOOL by Gershon.AI - CLIENT - What the email is about - Major elements
// Finance reports cover Gershon's own books, so CLIENT = "Gershon Consulting". Problems start the
// Major elements with "⚠ ". Spec: gershonconsulting/radar EMAIL_SUBJECT_STANDARD.md.
import { gaSubject } from './ga-subject.js';

const GC = 'Gershon Consulting';
const lateEl = (red: number) => red > 0 ? `⚠ ${red} client${red > 1 ? 's' : ''} 3+ months late` : '';

/** "Finance by Gershon.AI - Gershon Consulting - Weekly report Nov 24–30, 2026 - ⚠ 1 client 3+ months late · $5,000 collected · $12,000 overdue" */
export function weeklySubject(weekLabel: string, red: number, collected: string, overdue: string): string {
  return gaSubject('Finance', GC, `Weekly report ${weekLabel}`, [lateEl(red), `${collected} collected`, `${overdue} overdue`]);
}

/** "Finance by Gershon.AI - Gershon Consulting - November 2026 report - $20,000 invoiced · $18,000 collected" */
export function monthlySubject(monthLabel: string, red: number, invoiced: string, collected: string): string {
  return gaSubject('Finance', GC, `${monthLabel} report`, [lateEl(red), `${invoiced} invoiced`, `${collected} collected`]);
}
