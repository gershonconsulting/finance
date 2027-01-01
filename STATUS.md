# finance.gershon.ai — status
Last updated: 2026-12-26 · v2.26.1

## Current state
- Hono on Cloudflare Pages (project gershon-finance). Xero-backed accounts receivable.
- Headless access: server-side Xero credential in GOALS_KV (service token), renewed by every signed-in visit; expires if unused for 60 days.
- Deploy route: merge to main → .github/workflows/deploy.yml deploys.

## ✅ Done
- v2.27.0 ✅ 2027-01-01 (Olivier: Campaign's dashboard display is "the norm for ALL dashboard of ALL our platform dashboards and summaries"): raised tiles, numbers that count up, dials next to percentages, bars that grow. Shared file ga-dash.js, copied unchanged from gershonconsulting/campaign docs/dashboard-standard. Display only, no figure changes. ❌ Not yet seen on the live site with real data.
- ✅ 2026-12-31: GET /api/weekly: read-only weekly figures for the board at dash.gershon.ai. Only the board's own signature opens it (public key at gershon-dash.pages.dev/.well-known/dash-jwks.json); no shared key exists. Same definitions as the weekly e-mail. src/services/dash-auth.ts, dash-weekly.ts; test/dash-weekly.test.mjs.
- ✅ v2.21.0 weekly/monthly e-mail reports run headless (/api/cron/run).
- ✅ v2.22.0 Legal section; Sheets/Extract integrations removed.
- ✅ v2.23.0 (2026-11-10): POST /api/machine/clients — read-only per-client invoice figures (invoiced, paid, owed, overdue, months late, grade) for health.gershon.ai's Business tab. Auth = SHA-256 of the client-platform-matrix secret; no new secret.

- ✅ v2.23.1 (PR #14, not merged): brand red #FE1B04 / dark #d11200 / tint #fff5f5 replaces #CC3333 in app, login/404, emails; derived shades retuned. Semantic error reds kept. Awaiting visual test.
- ✅ v2.23.1 (2026-11-14): brand red #FE1B04 (dark #d11200, tint #fff5f5) (PR #14).
- ✅ v2.23.2 (2026-11-14): version single source = package.json; /api/health and home footer read it (PR #15).

- ✅ v2.23.3 (2026-11-18, HELD, not merged): Xero client ID/secret fallbacks removed from src/index.tsx and server.js; env only (XERO_CLIENT_ID, XERO_CLIENT_SECRET); missing -> 500 JSON 'Xero not configured'.

- ✅ v2.23.4 (2026-11-19): naming "Finance by Gershon.AI" — /app title + sidebar wordmark, home title/og:title; applied at build by scripts/inject-timestamp.mjs (public/index.html untouched). 404/sign-in titles in src/index.tsx left as is (avoid touching auth code while PR #19 is held).

- ✅ v2.24.0 (2026-12-02): e-mail subject standard. Weekly: "Finance by Gershon.AI - Gershon Consulting - Weekly report Nov 24–30, 2026 - ⚠ 2 clients 3+ months late · $5,000 collected · $12,000 overdue"; monthly: "Finance by Gershon.AI - Gershon Consulting - November 2026 report - $20,000 invoiced · $18,000 collected". src/services/finance-subjects.ts + ga-subject.js (copy of radar's helper); test/email-subject.test.mjs. Recipients, sender, body, schedule unchanged.

- ✅ v2.25.0 (2026-12-08): Quotes page (read-only). GET /api/quotes lists Xero quotes (contact, number, date, expiry, status, total, currency), tiles for quotes out (SENT) and count/value per status, and "Closing without a quote" (companies in Streak GC Pipeline › 8. Closing with no SENT/ACCEPTED/INVOICED quote; names matched case/punctuation/legal-suffix insensitively). Scope accounting.transactions.read already covers quotes. Closing list = dated snapshot (6 companies, 2026-12-08) until STREAK_API_KEY is set in Pages. Nothing is created or sent in Xero. test/quotes.test.mjs.

- ✅ v2.26.0 (2026-12-24, PR not merged): sessions are HMAC-signed by the server (src/services/session.ts), valid 30 days from sign-in; unsigned/altered/expired ones get 401. Key = env SESSION_SECRET (32+ chars) or generated once in GOALS_KV `auth:session_key`. Only the stored Xero organisation (or env XERO_TENANT_ID) can sign in. hono updated (advisories incl. a middleware bypass). Xero IDs/secrets removed from docs and public/static. `npm test` runs all tests; deploy.yml runs it before deploying. Everyone signs in to Xero once more after deploy.
- ✅ v2.26.1 (2026-12-26): Invoices tab — Draft, Paid and All buttons work again (window.loadInvoices called itself); a failed load now shows a message. test/invoice-filters.test.mjs.

## ❌ Open
- ❌ Rotate the Xero client secret: three values were published in this public repo (git history keeps them) and one was served in /static/app.js.
- ❌ Live Closing list: set STREAK_API_KEY (Pages, Production) so the Closing list is live instead of the 2026-12-08 snapshot (secret — needs Olivier OK / Charles).
- ❌ "Create draft quote in Xero" (write to Xero, needs accounting.transactions write scope + Olivier OK) — NOT built; only proposed.
- ❌ HELD: secrets. Before merging v2.23.3 Charles must confirm XERO_CLIENT_ID + XERO_CLIENT_SECRET exist in Pages (Production), then rotate the Xero client secret in the Xero developer portal and update the env var; then Olivier says OK. Old values remain in git history and some legacy docs/public/static files (client ID).
- ❌ ~90 legacy status docs at the root — archive into /docs.

## Known issues
- If the server-side Xero credential is missing or older than 60 days, /api/machine/clients returns 503 until someone signs in once.
