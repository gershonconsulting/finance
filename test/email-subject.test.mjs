// v2.24.0 — Gershon.AI subject standard for the weekly / monthly Finance reports. No e-mail is sent.
// Run: node --experimental-strip-types --test test/email-subject.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { weeklySubject, monthlySubject } from '../src/services/finance-subjects.ts';

const SHAPE = /^Finance by Gershon\.AI - Gershon Consulting - [^-]+ - .+$/;

test('weekly subject, no late client', () => {
  const s = weeklySubject('Nov 24–30, 2026', 0, '$5,000', '$12,000');
  assert.equal(s, 'Finance by Gershon.AI - Gershon Consulting - Weekly report Nov 24–30, 2026 - $5,000 collected · $12,000 overdue');
  assert.match(s, SHAPE);
});

test('weekly subject flags 3+ months late with ⚠ first', () => {
  assert.equal(weeklySubject('Nov 24–30, 2026', 2, '$0', '$9,500'),
    'Finance by Gershon.AI - Gershon Consulting - Weekly report Nov 24–30, 2026 - ⚠ 2 clients 3+ months late · $0 collected · $9,500 overdue');
  assert.ok(weeklySubject('Nov 24–30, 2026', 1, '$0', '$1').includes('⚠ 1 client 3+ months late · '));
});

test('monthly subject', () => {
  const s = monthlySubject('November 2026', 0, '$20,000', '$18,000');
  assert.equal(s, 'Finance by Gershon.AI - Gershon Consulting - November 2026 report - $20,000 invoiced · $18,000 collected');
  assert.match(s, SHAPE);
  assert.ok(!/—|Gershon\.AI Finance/.test(s), 'old wording gone');
});
