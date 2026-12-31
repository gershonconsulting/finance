// BUILD TIMESTAMP: 1771032719 - Force rebuild v2.4.4
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { serveStatic } from 'hono/cloudflare-workers';
import { XeroApiService } from './services/xero-api';
import { ExportService } from './services/export-service';
import { XeroOAuthService } from './services/xero-oauth';
import { PaymentTrendsService } from './services/payment-trends';
import { CfoAnalyticsService } from './services/cfo-analytics';
import { upsertSnapshot, getSnapshot, listSnapshots, momSeries, audit as v17audit, SNAPSHOT_COLS } from './services/snapshots';
import { createSwot, listSwot, updateSwot, archiveSwot } from './services/swot';
import { buildReport } from './services/reports';
import { captureBundle } from './services/snapshot-capture';
import { buildClientProfile, marginFromPnL, resolveClientKey } from './services/client-profile';
import { buildOverview, DEFAULT_LEGAL, type LegalSettings } from './services/account-overview';
import { buildWeeklyReport, buildMonthlyReport, parsePnL, parseBankSummary, dueReport, lastMonthPeriod } from './services/email-reports';
import { readServiceToken, writeServiceToken, getServiceAccess, ownerTenantId } from './services/service-token';
import { signSession, verifySession, type SessionData } from './services/session';
import { etHour, addMonths, monthKey, etDay } from './services/account-overview';
import { normalizeQuotes, summarizeQuotes, closingWithoutQuote } from './services/quotes';
import { loadClosing } from './services/closing';
import { dashAuthorized, weekFrom } from './services/dash-auth';
import { financeWeekly } from './services/dash-weekly';
import pkg from '../package.json';

type Bindings = {
  XERO_CLIENT_ID: string;
  XERO_CLIENT_SECRET: string;
  XERO_REDIRECT_URI: string;
  GOALS_KV: KVNamespace;
  RESEND_API_KEY?: string;
  CRON_SECRET?: string;
  SESSION_SECRET?: string; // optional; otherwise a key kept in GOALS_KV signs sessions
  XERO_TENANT_ID?: string; // optional; pins the only Xero organisation allowed to sign in
  STREAK_API_KEY?: string;
  CANONICAL_REDIRECT?: string;
};

const DEFAULT_GOALS = { revenue: null, clients: null, collection: null };

const app = new Hono<{ Bindings: Bindings }>();

const XERO_NOT_CONFIGURED = { error: 'Xero not configured' };

// Redirect-URI helper. Xero client ID/secret are read ONLY from env (Pages variables) — no literals.
const PRODUCTION_CREDENTIALS = {
  // Dynamically set redirect URI based on host
  getRedirectUri: (host: string) => {
    // v2.22.0 — the app moved to finance.gershon.ai. The callback always
    // follows the host the user signed in on, so the session cookie lands on
    // the same domain.
    if (host.includes('finance.gershon.ai')) return 'https://finance.gershon.ai/auth/callback';
    return `https://${host}/auth/callback`;
  }
};

// Returns null when XERO_CLIENT_ID / XERO_CLIENT_SECRET are not set in env.
function getCredentials(c: any) {
  const { env } = c;
  const host = c.req.header('host') || '';
  
  if (!env?.XERO_CLIENT_ID || !env?.XERO_CLIENT_SECRET) return null;
  return {
    clientId: env.XERO_CLIENT_ID as string,
    clientSecret: env.XERO_CLIENT_SECRET as string,
    // An env override only applies when it points at the host in use.
    redirectUri: (env?.XERO_REDIRECT_URI && host && env.XERO_REDIRECT_URI.includes(host.split(':')[0]))
      ? env.XERO_REDIRECT_URI
      : PRODUCTION_CREDENTIALS.getRedirectUri(host)
  };
}

// v2.22.0 — finance.gershon.ai is the canonical address. Pages on the old
// finance.gershoncrm.com host are sent there permanently; /api/* and /auth/*
// keep answering on both hosts so anything still pointing at the old address
// (and a sign-in already in flight) does not break.
const CANONICAL_HOST = 'finance.gershon.ai';
app.use('*', async (c, next) => {
  const url = new URL(c.req.url);
  // Off until finance.gershon.ai is attached to the Pages project: set the
  // Pages variable CANONICAL_REDIRECT=on to switch the old host over.
  if ((c.env as any)?.CANONICAL_REDIRECT === 'on' && url.hostname === 'finance.gershoncrm.com' && !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/auth/')) {
    url.hostname = CANONICAL_HOST; url.port = '';
    return c.redirect(url.toString(), 301);
  }
  return next();
});

// Enable CORS for API routes
app.use('/api/*', cors());

// Serve static files from public directory
app.use('/static/*', serveStatic({ root: './public' }));

// ---------------------------------------------------------------------------
// v2.18.0 — API session gate.
// Nothing under /api/* is served to an anonymous caller. Previously several
// read endpoints (goals, bank inputs, snapshots, MoM, SWOT, role reports and
// the whole /api/demo/* family) answered without a session, which meant real
// figures were reachable before login. Everything now needs a Xero session
// except the handful of routes the login flow itself depends on.
// ---------------------------------------------------------------------------
const PUBLIC_API_PATHS = new Set<string>([
  '/api/health',       // uptime / version probe, carries no ledger data
  '/api/auth/status',  // the login page asks this to decide where to send you
  '/api/auto-connect', // returns only a Xero authorisation URL
  '/api/cron/run',     // v2.21.0 — scheduler ping; sends only to fixed internal recipients, once per period, returns no figures
  '/api/weekly', // weekly board figures; checks the board's signature itself (services/dash-auth.ts)
  '/api/machine/clients', // v2.23.0 — read-only per-client invoice figures for health.gershon.ai; checks a SHA-256 of the matrix secret itself
]);

app.use('/api/*', async (c, next) => {
  const path = new URL(c.req.url).pathname;
  if (PUBLIC_API_PATHS.has(path)) return next();
  if (c.req.method === 'OPTIONS') return next(); // CORS preflight

  let session: SessionData | null;
  try { session = await getSession(c); }
  catch (e) {
    console.error('Session check unavailable:', e);
    return c.json({ error: 'Sign-in check is temporarily unavailable. Please try again.' }, 503);
  }
  if (!session?.accessToken) {
    return c.json({ error: 'Not authenticated', authenticated: false }, 401);
  }
  return next();
});

// Sessions are server-signed tokens held by the browser — see services/session.ts.
// Every reader goes through getSession / getSessionWithRefresh, never the raw header.
async function getSession(c: any): Promise<SessionData | null> {
  return verifySession(c.env, getSessionToken(c));
}

// Helper to get session token from request (for refresh)
function getSessionToken(c: any): string | null {
  const sessionHeader = c.req.header('X-Session-Token');
  if (sessionHeader) {
    return sessionHeader;
  }
  
  const authHeader = c.req.header('Authorization');
  if (authHeader) {
    return authHeader.replace('Bearer ', '');
  }
  
  return null;
}

// Helper to refresh expired token
async function getSessionWithRefresh(c: any): Promise<{ session: SessionData | null, sessionToken: string | null }> {
  const sessionToken = getSessionToken(c);
  if (!sessionToken) {
    return { session: null, sessionToken: null };
  }
  
  const session = await verifySession(c.env, sessionToken);
  if (!session) {
    return { session: null, sessionToken: null };
  }
  
  // Check if token is expired or about to expire (within 5 minutes)
  const now = Date.now();
  const expiresAt = session.expiresAt || 0;
  const fiveMinutes = 5 * 60 * 1000;
  
  if (expiresAt > 0 && expiresAt - now < fiveMinutes) {
    // v2.21.0 — one refresh chain shared with the scheduled reports. Prefer the
    // newest credential held server-side (KV); fall back to the browser's own.
    try {
      const credentials = getCredentials(c);
      if (!credentials) throw new Error('Xero not configured');
      const oauth = new XeroOAuthService(credentials.clientId, credentials.clientSecret, credentials.redirectUri);
      const kv = c.env?.GOALS_KV;
      let fresh: { accessToken: string; refreshToken: string; expiresAt: number } | null = null;
      const stored = await readServiceToken(kv);
      if (stored && stored.tenantId !== session.tenantId) return { session: null, sessionToken: null };
      if (stored) {
        try { fresh = await getServiceAccess(kv, oauth, 'browser'); } catch (e) { console.error('KV chain refresh failed, trying browser token:', e); }
      }
      if (!fresh && session.refreshToken) {
        const t = await oauth.refreshAccessToken(session.refreshToken);
        fresh = { accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt };
        if (session.tenantId) await writeServiceToken(kv, { ...fresh, tenantId: session.tenantId, source: 'browser' });
      }
      if (fresh) {
        session.accessToken = fresh.accessToken;
        session.refreshToken = fresh.refreshToken;
        session.expiresAt = fresh.expiresAt;
        const updatedToken = await signSession(c.env, session);
        try { c.header('X-Session-Refresh', updatedToken); } catch {}
        return { session, sessionToken: updatedToken };
      }
    } catch (error) {
      console.error('Failed to refresh token:', error);
      return { session: null, sessionToken: null };
    }
  } else if (session.refreshToken && session.tenantId && c.env?.GOALS_KV) {
    // Seed the server-side credential the first time we see a live session.
    const stored = await readServiceToken(c.env.GOALS_KV);
    if (!stored) await writeServiceToken(c.env.GOALS_KV, { accessToken: session.accessToken, refreshToken: session.refreshToken, tenantId: session.tenantId, expiresAt: session.expiresAt, source: 'browser-seed' });
  }
  
  return { session, sessionToken: sessionToken };
}

// API Routes

// Health check with version info
app.get('/api/health', (c) => {
  return c.json({ 
    status: 'ok', 
    timestamp: new Date().toISOString(),
    version: pkg.version, // v2.23.2 — single source of truth: package.json
    releaseDate: '2026-11-13T00:00:00Z',
    server: 'cloudflare-workers',
    fixes: [
      'v2.26.1: Invoices — the Draft, Paid and All buttons work again',
      'v2.26.0: Security — sessions are signed by the server and expire after 30 days (everyone signs in to Xero once more); only the Gershon Xero organisation can sign in',
      'v2.23.2: One source of truth for the version (package.json) — /api/health and the home page footer no longer hard-code it (footer was stuck on v2.20.0)',
      'v2.23.1: New brand red #FE1B04 (dark #d11200, tint #fff5f5) replaces the old #CC3333 across the app, login/404 pages and e-mail reports',
      'v2.22.0: Ready for finance.gershon.ai (switch with CANONICAL_REDIRECT=on once the domain is attached); Legal section — long-unpaid cases kept out of collections (owed, overdue, ageing, DSO, collection rate, alerts); Google Sheets + Extract Data integrations removed',
      'v2.21.0: Full-width account dashboard; Invoices open on waiting-for-payment with a summary on top; Clients = active/inactive table (months together, paid, avg/month, how they pay, owed, months late green/orange/red); weekly (Mondays) and monthly (1st) e-mail reports built into the app; one shared Xero refresh chain (X-Session-Refresh)',
      'v2.20.0: Client profile — click any client name to open a full card: client key number, invoices, months with us, averages, estimated profit, payment speed and lateness, on-time rate, overdue list, what we bill them for (and any late/interest fees), an A–D client grade and call-prep talking points',
      'v2.19.1: Demo mode fixes — no more "Running NaN% behind projection"; the status badge always says DEMO in demo mode (and stays "Demo data" once a card falls back to demo data); Invoices, Valuation and Reports tabs no longer log errors in demo mode (sample invoice list, complete valuation figures, old Reports renderer no longer crashes)',
      'v2.19.0: Unified Gershon design — Linalysis-style white sidebar with a red active pill, white 12px cards, Gershon.ai red #FE1B04 for buttons/tabs/focus rings/charts across the home page, session screen, Xero sign-in callback and dashboard; money colours kept (green = paid, orange = aged, red = overdue); phone layout fixes (menu backdrop, demo banner no longer covers the top bar); the sign-in callback no longer prints part of the session token on screen',
      'v2.18.2: Home page hero now shows a real product screenshot of the dashboard (sample data) with key-insight callouts, replacing the abstract three-stage diagram',
      'v2.18.1: Home page no longer hard-redirects signed-in visitors to /app — it always renders, and only relabels its CTAs to point at the dashboard when a session exists',
      'v2.18.0: Public marketing home page at / with Xero sign-in; dashboard moved to /app behind an auth gate; every /api/* route now requires a session (goals, bank-inputs, snapshots, mom, swot, role reports and the demo endpoints were previously open); no data is rendered before login',
      'v2.17.1: Fix CFO report crash (rev undefined); remove Cash & Gross Margin (data not available yet); auto-backfill MoM from Xero history',
      'v2.17.0: Monthly snapshots (KV) + MoM evolution + SWOT + role views (VP Sales, CFO, CEO)',
      'v2.16.0: Bank tab — line of credit simulator with DSCR, borrowing base, multi-bank approval scoring (community/SBA/fintech)',
      'v2.15.1: Lock POST /api/goals behind session auth; return 503 if KV not configured',
      'v2.15.0: Goals stored server-side (Cloudflare KV) — all team members share the same objectives',
      'v2.13.2: Sheets Links — only show active recurring clients (2+ billed months, invoiced last month)',
      'v2.13.1: Google Sheets Links — only show clients with outstanding balance',
      'v2.13.0: Client filters (status + date range), Trends most-recent-first, Monthly Breakdown multi-line chart (revenue, clients, collection rate)',
      'v2.12.1: Fix Goals tab — use correct /api/monthly/trends endpoint, fix month matching',
      'v2.12.0: Revenue Performance Summary chart on Analytics tab — bar chart with 12-month average line, best month highlight, and summary KPI cards',
      'v2.11.0: Split Analytics & Goals into separate tabs; Goals tab with editable revenue/client/collection targets (localStorage), progress bars, pace indicator, monthly tracking table, revenue projection chart, AI Insights for Goals',
      'v2.10.0: Analytics charts (4 types), AI Insights on all 6 tabs, Client LTV analysis for pending-payment clients, universal sortable tables, fix Copy-to-Clipboard on Sheets Links tab',
      'v2.9.1: Group monthly data by DueDate instead of invoice Date; fix per-client Sheets formulas baseUrl',
      'v2.8.0: Fix Avg Revenue/Client (ContactID fallback to Name), move Refresh Data to nav, per-client IMPORTDATA on Sheets tab, period sort by month',
      'v2.6.1: Stability improvements',
      'v2.4.2: CRITICAL - Added /api/sheets endpoints for Google Sheets IMPORTDATA',
      'v2.4.1: Remove ALL alert popups - errors only logged to console',
      'v2.3.3: QA tested - removed duplicate auth endpoint, verified all features',
      'v2.3.0: Built dist with demo endpoints and correct URLs',
      'v2.2.0: Fixed URLs in src/index.tsx',
      'v2.0.0: Node.js conversion',
    ]
  });
});

// Auto-connect endpoint - automatically authenticate using hardcoded credentials
app.get('/api/auto-connect', async (c) => {
  try {
    const { env } = c;
    
    // Check if already authenticated
    const existingSession = await getSession(c);
    if (existingSession?.accessToken && existingSession?.tenantId) {
      return c.json({ 
        success: true, 
        message: 'Already authenticated',
        authenticated: true,
        tenantId: existingSession.tenantId
      });
    }
    
    // Generate auth URL and redirect automatically
    const credentials = getCredentials(c);
    if (!credentials) return c.json(XERO_NOT_CONFIGURED, 500);
    const oauth = new XeroOAuthService(
      credentials.clientId,
      credentials.clientSecret,
      credentials.redirectUri
    );
    
    const state = crypto.randomUUID();
    const authUrl = oauth.getAuthorizationUrl(state);
    
    // Return the auth URL for automatic redirection
    return c.json({ 
      success: true,
      authUrl,
      message: 'Please authorize via Xero (one-time setup)'
    });
  } catch (error: any) {
    console.error('Auto-connect error:', error);
    return c.json({ error: error.message }, 500);
  }
});

// Temporary credential storage for OAuth flow (only used during redirect)
const tempCredentials = new Map<string, any>();

// OAuth: Start authentication with custom credentials
app.post('/auth/login', async (c) => {
  try {
    const body = await c.req.json();
    const { clientId, clientSecret, redirectUri } = body;
    
    if (!clientId || !clientSecret || !redirectUri) {
      return c.json({ error: 'Missing credentials' }, 400);
    }
    
    // Store credentials temporarily (will be cleaned up in callback)
    const state = crypto.randomUUID();
    tempCredentials.set(state, {
      clientId,
      clientSecret,
      redirectUri,
      timestamp: Date.now()
    });
    
    // Clean up old temp credentials (older than 10 minutes)
    const tenMinutesAgo = Date.now() - 10 * 60 * 1000;
    for (const [key, value] of tempCredentials.entries()) {
      if (value.timestamp < tenMinutesAgo) {
        tempCredentials.delete(key);
      }
    }
    
    const oauth = new XeroOAuthService(clientId, clientSecret, redirectUri);
    const authUrl = oauth.getAuthorizationUrl(state);
    
    return c.json({ authUrl, state });
  } catch (error: any) {
    console.error('Login initiation error:', error);
    return c.json({ error: error.message }, 500);
  }
});

// OAuth: Start authentication (fallback to env vars)
app.get('/auth/login', (c) => {
  const credentials = getCredentials(c);
  if (!credentials) return c.json(XERO_NOT_CONFIGURED, 500);
  const oauth = new XeroOAuthService(
    credentials.clientId,
    credentials.clientSecret,
    credentials.redirectUri
  );
  
  const state = crypto.randomUUID();
  const authUrl = oauth.getAuthorizationUrl(state);
  
  return c.redirect(authUrl);
});

// OAuth: Callback handler
app.get('/auth/callback', async (c) => {
  try {
    const credentials = getCredentials(c);
    if (!credentials) return c.json(XERO_NOT_CONFIGURED, 500);
    const code = c.req.query('code');
    const state = c.req.query('state');
    
    if (!code) {
      return c.html('<h1>Error: No authorization code received</h1>');
    }
    
    // Get credentials with fallbacks (already declared above)
    let clientId = credentials.clientId;
    let clientSecret = credentials.clientSecret;
    let redirectUri = credentials.redirectUri;
    
    // Check if we have custom credentials (from POST /auth/login)
    if (state) {
      const tempCreds = tempCredentials.get(state);
      if (tempCreds) {
        clientId = tempCreds.clientId;
        clientSecret = tempCreds.clientSecret;
        redirectUri = tempCreds.redirectUri;
        // Clean up temp credentials
        tempCredentials.delete(state);
      }
    }
    
    const oauth = new XeroOAuthService(clientId, clientSecret, redirectUri);
    
    // Exchange code for tokens
    const tokens = await oauth.exchangeCodeForTokens(code);
    
    // Only the owner's Xero organisation may sign in. Checked before anything
    // is stored, so another organisation can neither read data nor replace the
    // credential the scheduled reports use.
    const tenantId = await oauth.getTenantId(tokens.accessToken, await ownerTenantId(c.env));
    tokens.tenantId = tenantId;
    
    // v2.21.0 — keep a server-side copy so the weekly / monthly reports can run headless.
    await writeServiceToken(c.env?.GOALS_KV, { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, tenantId, expiresAt: tokens.expiresAt, source: 'sign-in' });

    // Create session token
    const sessionToken = await signSession(c.env, {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      tenantId: tenantId,
      expiresAt: tokens.expiresAt,
    });
    
    // Redirect to dashboard with session
    return c.html(`
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <meta name="robots" content="noindex">
        <title>Signing you in · Gershon.AI Finance</title>
        <style>
          body { margin:0; min-height:100vh; display:grid; place-items:center; padding:24px; box-sizing:border-box;
                 font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;
                 color:#1d1d1f; background:linear-gradient(160deg,#ffffff 0%,#fafafa 55%,#fff5f5 100%); }
          .card { background:#fff; border:1px solid #e5e7eb; border-radius:12px; padding:32px 28px; max-width:420px; width:100%; text-align:center; box-shadow:0 18px 50px rgba(29,29,31,.08); }
          .mark { width:52px; height:52px; border-radius:12px; background:#FE1B04; display:inline-grid; place-items:center; margin-bottom:14px; }
          h1 { font-size:20px; margin:0 0 6px; letter-spacing:-0.01em; }
          p { color:#6e6e73; margin:0 0 18px; font-size:14px; }
          .status { font-size:13px; padding:10px 12px; border-radius:8px; margin:0 0 16px; text-align:left; }
          .ok  { background:#ecfdf5; color:#065f46; border:1px solid #a7f3d0; }
          .err { background:#fef2f2; color:#991b1b; border:1px solid #fecaca; }
          button { background:#FE1B04; color:#fff; border:0; padding:11px 20px; border-radius:8px; cursor:pointer; font-size:15px; font-weight:600; width:100%; }
          button:hover { background:#d11200; }
          button:focus-visible { outline:none; box-shadow:0 0 0 3px rgba(254, 27, 4,.3); }
        </style>
      </head>
      <body>
        <div class="card">
          <div class="mark"><svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M20 6L9 17l-5-5" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg></div>
          <h1>Connected to Xero</h1>
          <p>Opening your finance dashboard…</p>
          <div id="status"></div>
          <button onclick="goToDashboard()" id="continueBtn" style="display:none;">Continue to dashboard</button>
        </div>
        <script>
          const statusDiv = document.getElementById('status');
          const sessionToken = '${sessionToken}';

          function addStatus(message, type) {
            const div = document.createElement('div');
            div.className = 'status ' + (type || 'ok');
            div.textContent = message;
            statusDiv.appendChild(div);
          }

          function goToDashboard() {
            window.location.href = '/app';
          }

          try {
            localStorage.setItem('xero_session', sessionToken);
            if (localStorage.getItem('xero_session')) {
              document.getElementById('continueBtn').style.display = 'inline-block';
              setTimeout(goToDashboard, 1200);
            } else {
              addStatus('Your browser did not keep the sign-in. Check that cookies and site data are allowed for this site, then try again.', 'err');
            }
          } catch (error) {
            addStatus('Your browser blocked the sign-in from being saved (' + error.message + '). Allow site data for this site and try again.', 'err');
          }
        </script>
      </body>
      </html>
    `);
  } catch (error: any) {
    console.error('OAuth callback error:', error);
    const safe = String(error?.message || 'Sign-in failed').replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
    return c.html(`<h1>Authentication Error</h1><p>${safe}</p><p><a href="/">Back to home</a></p>`);
  }
});

// Get authentication status
app.get('/api/auth/status', async (c) => {
  const session = await getSession(c);
  return c.json({
    authenticated: session?.accessToken ? true : false,
    tenantId: session?.tenantId || null,
  });
});

// Get invoice summary
app.get('/api/invoices/summary', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken || !session?.tenantId) {
      return c.json({ error: 'Not authenticated' }, 401);
    }

    const xero = new XeroApiService(session.accessToken, session.tenantId);
    const summary = await xero.getInvoiceSummary();
    return c.json(summary);
  } catch (error: any) {
    console.error('Error fetching invoice summary:', error);
    return c.json({ error: error.message || 'Failed to fetch invoice summary' }, 500);
  }
});

// Get invoices
app.get('/api/invoices', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken || !session?.tenantId) {
      return c.json({ error: 'Not authenticated' }, 401);
    }

    const fromDate = c.req.query('fromDate');
    const toDate = c.req.query('toDate');
    const status = c.req.query('status');

    const xero = new XeroApiService(session.accessToken, session.tenantId);
    const invoices = await xero.getInvoices(fromDate, toDate, status);
    return c.json(invoices);
  } catch (error: any) {
    console.error('Error fetching invoices:', error);
    return c.json({ error: error.message || 'Failed to fetch invoices' }, 500);
  }
});

// Get Profit & Loss report
app.get('/api/reports/profit-loss', async (c) => {
  try {
    const session = await getSession(c);
    if (!session?.accessToken || !session?.tenantId) {
      return c.json({ error: 'Not authenticated' }, 401);
    }

    const fromDate = c.req.query('fromDate');
    const toDate = c.req.query('toDate');

    const xero = new XeroApiService(session.accessToken, session.tenantId);
    const report = await xero.getProfitAndLossReport(fromDate, toDate);
    return c.json(report);
  } catch (error: any) {
    console.error('Error fetching P&L report:', error);
    return c.json({ error: error.message || 'Failed to fetch P&L report' }, 500);
  }
});

// Get Balance Sheet report
app.get('/api/reports/balance-sheet', async (c) => {
  try {
    const session = await getSession(c);
    if (!session?.accessToken || !session?.tenantId) {
      return c.json({ error: 'Not authenticated' }, 401);
    }

    const date = c.req.query('date');

    const xero = new XeroApiService(session.accessToken, session.tenantId);
    const report = await xero.getBalanceSheetReport(date);
    return c.json(report);
  } catch (error: any) {
    console.error('Error fetching balance sheet:', error);
    return c.json({ error: error.message || 'Failed to fetch balance sheet' }, 500);
  }
});

// Get Bank Transactions
app.get('/api/transactions', async (c) => {
  try {
    const session = await getSession(c);
    if (!session?.accessToken || !session?.tenantId) {
      return c.json({ error: 'Not authenticated' }, 401);
    }

    const fromDate = c.req.query('fromDate');
    const toDate = c.req.query('toDate');

    const xero = new XeroApiService(session.accessToken, session.tenantId);
    const transactions = await xero.getBankTransactions(fromDate, toDate);
    return c.json(transactions);
  } catch (error: any) {
    console.error('Error fetching transactions:', error);
    return c.json({ error: error.message || 'Failed to fetch transactions' }, 500);
  }
});

// Get clients awaiting payment (grouped by company)
app.get('/api/clients/awaiting-payment', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken || !session?.tenantId) {
      return c.json({ error: 'Not authenticated' }, 401);
    }

    const xero = new XeroApiService(session.accessToken, session.tenantId);
    const clients = await xero.getClientsAwaitingPayment();
    return c.json(clients);
  } catch (error: any) {
    console.error('Error fetching clients awaiting payment:', error);
    return c.json({ error: error.message || 'Failed to fetch clients awaiting payment' }, 500);
  }
});

// Get invoices by aging (Current, Aged, Critical)
app.get('/api/invoices/by-aging', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken || !session?.tenantId) {
      return c.json({ error: 'Not authenticated' }, 401);
    }

    const xero = new XeroApiService(session.accessToken, session.tenantId);
    const aging = await xero.getInvoicesByAging();
    return c.json(aging);
  } catch (error: any) {
    console.error('Error fetching invoices by aging:', error);
    return c.json({ error: error.message || 'Failed to fetch invoices by aging' }, 500);
  }
});

// Get payment trends analysis
app.get('/api/payment-trends', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken || !session?.tenantId) {
      return c.json({ error: 'Not authenticated' }, 401);
    }

    const viewType = c.req.query('view') as 'weekly' | 'monthly' | 'quarterly' || 'monthly';
    const periodsBack = parseInt(c.req.query('periods') || '6');

    const xero = new XeroApiService(session.accessToken, session.tenantId);
    
    // Get all invoices (both paid and outstanding)
    const allInvoices = await xero.getInvoices();
    
    // Calculate trends
    const trends = PaymentTrendsService.calculateTrends(allInvoices, viewType, periodsBack);
    
    return c.json(trends);
  } catch (error: any) {
    console.error('Error fetching payment trends:', error);
    return c.json({ error: error.message || 'Failed to fetch payment trends' }, 500);
  }
});

// Get revenue metrics (ARR/MRR)
app.get('/api/revenue/metrics', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken || !session?.tenantId) {
      return c.json({ error: 'Not authenticated' }, 401);
    }

    const xero = new XeroApiService(session.accessToken, session.tenantId);
    const allInvoices = await xero.getInvoices();

    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth(); // 0-indexed
    const monthsRemaining = 11 - currentMonth;

    // Helper: parse Xero date strings
    const parseDate = (d: any): Date | null => {
      if (!d) return null;
      if (typeof d === 'string' && d.includes('/Date(')) {
        const m = d.match(/\/Date\((\d+)/);
        return m ? new Date(parseInt(m[1])) : null;
      }
      const dt = new Date(d);
      return isNaN(dt.getTime()) ? null : dt;
    };

    const validStatuses = ['PAID', 'AUTHORISED', 'SUBMITTED'];

    // Current month: total invoiced (all non-void invoices due this month)
    const thisMonthInvoices = allInvoices.filter(inv => {
      const d = parseDate(inv.DueDate);
      return d && d.getFullYear() === currentYear && d.getMonth() === currentMonth
        && validStatuses.includes(inv.Status);
    });
    const thisMonthInvoiced = thisMonthInvoices.reduce((s, i) => s + (i.Total || 0), 0);

    // Previous month
    const prevMonth = currentMonth === 0 ? 11 : currentMonth - 1;
    const prevMonthYear = currentMonth === 0 ? currentYear - 1 : currentYear;
    const prevMonthInvoices = allInvoices.filter(inv => {
      const d = parseDate(inv.DueDate);
      return d && d.getFullYear() === prevMonthYear && d.getMonth() === prevMonth
        && validStatuses.includes(inv.Status);
    });
    const prevMonthInvoiced = prevMonthInvoices.reduce((s, i) => s + (i.Total || 0), 0);

    // MRR = actual invoiced this month (Option A: simple actual billing MRR)
    const mrr = thisMonthInvoiced;
    const arr = mrr * 12;

    // YTD Revenue: paid invoices this year
    const ytdPaidInvoices = allInvoices.filter(inv => {
      const d = parseDate(inv.DueDate);
      return d && d.getFullYear() === currentYear && inv.Status === 'PAID';
    });
    const ytdRevenue = ytdPaidInvoices.reduce((s, i) => s + (i.Total || 0), 0);

    // Projected EOY from YTD paid pace
    const monthsElapsed = currentMonth + 1;
    const projectedEOY = monthsElapsed > 0 ? (ytdRevenue / monthsElapsed) * 12 : 0;

    // MoM growth
    const momGrowth = prevMonthInvoiced > 0
      ? ((thisMonthInvoiced - prevMonthInvoiced) / prevMonthInvoiced) * 100 : 0;

    // Active clients this month (unique clients with at least one invoice)
    const activeClientIds = new Set<string>();
    thisMonthInvoices.forEach(inv => {
      if (inv.Contact?.ContactID) activeClientIds.add(inv.Contact.ContactID);
    });
    const activeClients = activeClientIds.size;

    // Paid/unpaid/late this month
    const paidThisMonth = thisMonthInvoices.filter(i => i.Status === 'PAID').length;
    const unpaidThisMonth = thisMonthInvoices.filter(i => i.Status !== 'PAID').length;
    const lateThisMonth = thisMonthInvoices.filter(i => {
      const due = parseDate(i.DueDate);
      return i.Status !== 'PAID' && due && due < now;
    }).length;

    // Collection rate (paid amount / total invoiced this month)
    const paidAmountThisMonth = thisMonthInvoices
      .filter(i => i.Status === 'PAID')
      .reduce((s, i) => s + (i.Total || 0), 0);
    const collectionRate = thisMonthInvoiced > 0
      ? Math.round((paidAmountThisMonth / thisMonthInvoiced) * 1000) / 10 : 0;

    return c.json({
      mrr: Math.round(mrr * 100) / 100,
      arr: Math.round(arr * 100) / 100,
      ytdRevenue: Math.round(ytdRevenue * 100) / 100,
      projectedEOY: Math.round(projectedEOY * 100) / 100,
      thisMonthInvoiced: Math.round(thisMonthInvoiced * 100) / 100,
      prevMonthInvoiced: Math.round(prevMonthInvoiced * 100) / 100,
      momGrowth: Math.round(momGrowth * 10) / 10,
      growthRate: Math.round(momGrowth * 10) / 10,
      activeClients,
      currentMonth: currentMonth + 1,
      monthsRemaining,
      mrrFormula: 'MRR = Total invoiced in current month (actual billing)',
      paidThisMonth,
      unpaidThisMonth,
      lateThisMonth,
      collectionRate,
      calculations: {
        avgRevenuePerClient: activeClients > 0 ? Math.round((mrr / activeClients) * 100) / 100 : 0,
        runRateARR: Math.round(arr * 100) / 100,
        paceVsProjection: projectedEOY > 0 ? Math.round((arr / projectedEOY - 1) * 100 * 10) / 10 : 0,
        invoiceCount2026: allInvoices.filter(i => { const d = parseDate(i.Date); return d && d.getFullYear() === currentYear; }).length,
        ytdInvoiceCount: ytdPaidInvoices.length
      }
    });
  } catch (error: any) {
    console.error('Error calculating revenue metrics:', error);
    return c.json({ error: error.message || 'Failed to calculate revenue metrics' }, 500);
  }
});

// Monthly trends: month-by-month breakdown for the past 12 months
app.get('/api/monthly/trends', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken || !session?.tenantId) {
      return c.json({ error: 'Not authenticated' }, 401);
    }

    const xero = new XeroApiService(session.accessToken, session.tenantId);
    const allInvoices = await xero.getInvoices();
    const now = new Date();

    const parseDate = (d: any): Date | null => {
      if (!d) return null;
      if (typeof d === 'string' && d.includes('/Date(')) {
        const m = d.match(/\/Date\((\d+)/);
        return m ? new Date(parseInt(m[1])) : null;
      }
      const dt = new Date(d);
      return isNaN(dt.getTime()) ? null : dt;
    };

    const months = [];
    for (let i = 11; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const yr = d.getFullYear();
      const mo = d.getMonth();

      const monthInvoices = allInvoices.filter(inv => {
        const id = parseDate(inv.DueDate);
        return id && id.getFullYear() === yr && id.getMonth() === mo
          && ['PAID', 'AUTHORISED', 'SUBMITTED'].includes(inv.Status);
      });

      const totalInvoiced = monthInvoices.reduce((s, i) => s + (i.Total || 0), 0);
      const invoiceCount = monthInvoices.length;

      const activeClientSet = new Set<string>();
      monthInvoices.forEach(inv => {
        if (inv.Contact?.ContactID) activeClientSet.add(inv.Contact.ContactID);
      });
      const activeClients = activeClientSet.size;

      const paidInvoices = monthInvoices.filter(i => i.Status === 'PAID');
      const paidAmount = paidInvoices.reduce((s, i) => s + (i.Total || 0), 0);
      const unpaidInvoices = monthInvoices.filter(i => i.Status !== 'PAID');
      const lateInvoices = monthInvoices.filter(i => {
        const due = parseDate(i.DueDate);
        return i.Status !== 'PAID' && due && due < now;
      });

      const collectionRate = totalInvoiced > 0
        ? Math.round((paidAmount / totalInvoiced) * 1000) / 10 : 0;

      months.push({
        month: d.toLocaleDateString('en-US', { month: 'short', year: '2-digit' }),
        year: yr,
        monthNum: mo + 1,
        totalInvoiced: Math.round(totalInvoiced * 100) / 100,
        invoiceCount,
        activeClients,
        avgPerClient: activeClients > 0 ? Math.round((totalInvoiced / activeClients) * 100) / 100 : 0,
        paidCount: paidInvoices.length,
        paidAmount: Math.round(paidAmount * 100) / 100,
        unpaidCount: unpaidInvoices.length,
        unpaidAmount: Math.round(unpaidInvoices.reduce((s, i) => s + (i.AmountDue || i.Total || 0), 0) * 100) / 100,
        lateCount: lateInvoices.length,
        lateAmount: Math.round(lateInvoices.reduce((s, i) => s + (i.AmountDue || i.Total || 0), 0) * 100) / 100,
        collectionRate,
      });
    }

    return c.json({ months, lastRefresh: now.toISOString() });
  } catch (error: any) {
    console.error('Monthly trends error:', error);
    return c.json({ error: error.message }, 500);
  }
});

// Client lifetime: retention metrics per client
app.get('/api/clients/lifetime', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken || !session?.tenantId) {
      return c.json({ error: 'Not authenticated' }, 401);
    }

    const xero = new XeroApiService(session.accessToken, session.tenantId);
    const allInvoices = await xero.getInvoices();
    const now = new Date();

    const parseDate = (d: any): Date | null => {
      if (!d) return null;
      if (typeof d === 'string' && d.includes('/Date(')) {
        const m = d.match(/\/Date\((\d+)/);
        return m ? new Date(parseInt(m[1])) : null;
      }
      const dt = new Date(d);
      return isNaN(dt.getTime()) ? null : dt;
    };

    const clientMap = new Map<string, any>();

    for (const inv of allInvoices) {
      if (!['PAID', 'AUTHORISED', 'SUBMITTED'].includes(inv.Status)) continue;
      const contactId = inv.Contact?.ContactID;
      const contactName = inv.Contact?.Name || 'Unknown';
      if (!contactId) continue;

      const invDate = parseDate(inv.Date);
      if (!invDate) continue;

      const monthKey = `${invDate.getFullYear()}-${String(invDate.getMonth() + 1).padStart(2, '0')}`;

      if (!clientMap.has(contactId)) {
        clientMap.set(contactId, {
          contactId,
          contactName,
          firstInvoiceDate: invDate,
          latestInvoiceDate: invDate,
          billedMonths: new Set([monthKey]),
          totalInvoiced: 0,
          latestInvoiceAmount: 0,
          invoiceCount: 0,
        });
      }

      const client = clientMap.get(contactId);
      if (invDate < client.firstInvoiceDate) client.firstInvoiceDate = invDate;
      if (invDate >= client.latestInvoiceDate) {
        client.latestInvoiceDate = invDate;
        client.latestInvoiceAmount = inv.Total || 0;
      }
      client.billedMonths.add(monthKey);
      client.totalInvoiced += inv.Total || 0;
      client.invoiceCount += 1;
    }

    const clients = Array.from(clientMap.values()).map(c => {
      const firstDate = c.firstInvoiceDate as Date;
      const latestDate = c.latestInvoiceDate as Date;
      // Elapsed lifetime: months between first and latest, inclusive
      const elapsedMonths = (latestDate.getFullYear() - firstDate.getFullYear()) * 12
        + (latestDate.getMonth() - firstDate.getMonth()) + 1;
      return {
        contactName: c.contactName,
        contactId: c.contactId,
        firstInvoiceDate: firstDate.toISOString().split('T')[0],
        latestInvoiceDate: latestDate.toISOString().split('T')[0],
        elapsedMonths,
        billedMonths: c.billedMonths.size,
        totalInvoiced: Math.round(c.totalInvoiced * 100) / 100,
        latestInvoiceAmount: Math.round(c.latestInvoiceAmount * 100) / 100,
        invoiceCount: c.invoiceCount,
      };
    }).sort((a, b) => b.totalInvoiced - a.totalInvoiced);

    return c.json({ clients, lastRefresh: now.toISOString() });
  } catch (error: any) {
    console.error('Client lifetime error:', error);
    return c.json({ error: error.message }, 500);
  }
});

// v2.20.0 — Client profile: one client, everything, for call prep.
// GET /api/client-profile?contactId=<Xero ContactID>   (or ?name=<contact name>)
app.get('/api/client-profile', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken || !session?.tenantId) {
      return c.json({ error: 'Not authenticated' }, 401);
    }
    const xero = new XeroApiService(session.accessToken, session.tenantId);
    const now = new Date();
    const wantedId = (c.req.query('contactId') || '').trim();
    const wantedName = (c.req.query('name') || '').trim();
    if (!wantedId && !wantedName) return c.json({ error: 'contactId or name is required' }, 400);

    // All receivable invoices: resolves name -> ContactID and ranks the client.
    const allInvoices = await xero.getInvoices();
    const norm = (s: string) => (s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const byContact = new Map<string, { name: string; total: number }>();
    for (const inv of allInvoices as any[]) {
      if (!['PAID', 'AUTHORISED', 'SUBMITTED'].includes(inv.Status)) continue;
      const id = inv.Contact?.ContactID; if (!id) continue;
      const cur = byContact.get(id) || { name: inv.Contact?.Name || '', total: 0 };
      cur.total += inv.Total || 0;
      byContact.set(id, cur);
    }
    let contactId = wantedId;
    if (!contactId) {
      const n = norm(wantedName);
      const hit = (allInvoices as any[]).find(i => norm(i.Contact?.Name) === n)
        || (allInvoices as any[]).find(i => norm(i.Contact?.Name).includes(n) || n.includes(norm(i.Contact?.Name)));
      contactId = hit?.Contact?.ContactID || '';
    }
    if (!contactId) return c.json({ error: `No invoices found for "${wantedName}"` }, 404);

    const ranked = [...byContact.entries()].sort((a, b) => b[1].total - a[1].total);
    const rankIdx = ranked.findIndex(([id]) => id === contactId);
    const totalRevenueAllClients = ranked.reduce((s, [, v]) => s + v.total, 0);

    // Company net margin over the trailing 12 months (Xero has no cost per client).
    let netMarginPct: number | null = null;
    let marginSource = 'Xero has no cost per client, and the company P&L could not be read';
    try {
      const to = new Date(now.getFullYear(), now.getMonth(), 0);
      const from = new Date(to.getFullYear(), to.getMonth() - 11, 1);
      const pnl = await xero.getProfitAndLossReport(from.toISOString().split('T')[0], to.toISOString().split('T')[0]);
      netMarginPct = marginFromPnL(pnl);
      if (netMarginPct != null) marginSource = `Company net margin from the Xero P&L, ${from.toISOString().slice(0, 7)} to ${to.toISOString().slice(0, 7)}, applied to this client's billing. Xero does not track cost per client, so this is an estimate.`;
    } catch (e) { console.error('client-profile P&L:', e); }

    const [invoices, contact] = await Promise.all([
      xero.getInvoicesForContact(contactId),
      xero.getContact(contactId),
    ]);

    const profile = buildClientProfile(invoices as any, contact, {
      netMarginPct, marginSource, totalRevenueAllClients,
      clientRank: rankIdx >= 0 ? rankIdx + 1 : null, clientCount: ranked.length,
    }, now);
    return c.json(profile);
  } catch (error: any) {
    console.error('client-profile error:', error);
    return c.json({ error: error.message || 'Failed to build client profile' }, 500);
  }
});

// Executive Dashboard: combined KPI summary
app.get('/api/executive/summary', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken || !session?.tenantId) {
      return c.json({ error: 'Not authenticated' }, 401);
    }
    const xero = new XeroApiService(session.accessToken, session.tenantId);
    const [invoices, plReport, bankTransactions] = await Promise.all([
      xero.getInvoices(),
      xero.getProfitAndLossReport(),
      xero.getBankTransactions(),
    ]);

    const dso = CfoAnalyticsService.calculateDSO(invoices);
    const grossMargin = CfoAnalyticsService.calculateGrossMargin(plReport);
    const cashPosition = CfoAnalyticsService.calculateCashPosition(bankTransactions);
    const revenueGrowth = CfoAnalyticsService.calculateRevenueGrowth(invoices);

    const activeInvoices = invoices.filter(inv => inv.Status === 'AUTHORISED').length;
    const overdueAmount = invoices
      .filter(inv => inv.Status === 'AUTHORISED' && inv.DueDate && new Date(inv.DueDate) < new Date())
      .reduce((sum, inv) => sum + (inv.AmountDue || 0), 0);

    return c.json({
      dso,
      grossMarginPct: grossMargin.grossMarginPct,
      revenue: grossMargin.revenue,
      cogs: grossMargin.cogs,
      cashPosition: Math.round(cashPosition * 100) / 100,
      revenueGrowth,
      activeInvoices,
      overdueAmount: Math.round(overdueAmount * 100) / 100,
    });
  } catch (error: any) {
    console.error('Error fetching executive summary:', error);
    return c.json({ error: error.message || 'Failed to fetch executive summary' }, 500);
  }
});

// Executive Dashboard: monthly revenue chart data
app.get('/api/executive/revenue-chart', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken || !session?.tenantId) {
      return c.json({ error: 'Not authenticated' }, 401);
    }
    const xero = new XeroApiService(session.accessToken, session.tenantId);
    const invoices = await xero.getInvoices();
    return c.json(CfoAnalyticsService.buildRevenueChart(invoices));
  } catch (error: any) {
    console.error('Error fetching revenue chart:', error);
    return c.json({ error: error.message || 'Failed to fetch revenue chart' }, 500);
  }
});

// Cash Flow: 13-week forecast
app.get('/api/cashflow/forecast', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken || !session?.tenantId) {
      return c.json({ error: 'Not authenticated' }, 401);
    }
    const xero = new XeroApiService(session.accessToken, session.tenantId);
    const [invoices, bankTransactions] = await Promise.all([
      xero.getInvoices(),
      xero.getBankTransactions(),
    ]);
    return c.json(CfoAnalyticsService.build13WeekForecast(invoices, bankTransactions));
  } catch (error: any) {
    console.error('Error fetching cash flow forecast:', error);
    return c.json({ error: error.message || 'Failed to fetch cash flow forecast' }, 500);
  }
});

// Cash Flow: trailing 12-week operating cash flow
app.get('/api/cashflow/operating', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken || !session?.tenantId) {
      return c.json({ error: 'Not authenticated' }, 401);
    }
    const xero = new XeroApiService(session.accessToken, session.tenantId);
    const bankTransactions = await xero.getBankTransactions();
    return c.json(CfoAnalyticsService.buildOperatingCashFlow(bankTransactions, 12));
  } catch (error: any) {
    console.error('Error fetching operating cash flow:', error);
    return c.json({ error: error.message || 'Failed to fetch operating cash flow' }, 500);
  }
});

// Demo: executive summary
app.get('/api/demo/executive-summary', (c) => {
  return c.json({
    dso: 47,
    grossMarginPct: 68.5,
    revenue: 124500,
    cogs: 39217,
    cashPosition: 45200,
    revenueGrowth: {
      momGrowth: 12.3,
      yoyGrowth: 28.7,
      currentMonthRevenue: 24500,
      priorMonthRevenue: 21815,
    },
    activeInvoices: 38,
    overdueAmount: 63313,
  });
});

// Demo: executive revenue chart
app.get('/api/demo/executive-revenue-chart', (c) => {
  const now = new Date();
  const labels = [];
  const data = [];
  const base = [18200, 21500, 19800, 23100, 20400, 22900, 24100, 21700, 25300, 23800, 21815, 24500];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    labels.push(d.toLocaleDateString('en-US', { month: 'short', year: '2-digit' }));
    data.push(base[11 - i]);
  }
  return c.json({
    labels,
    datasets: [{ label: 'Revenue', data, backgroundColor: 'rgba(59, 130, 246, 0.6)' }],
  });
});

// Demo: 13-week cash flow forecast
app.get('/api/demo/cashflow-forecast', (c) => {
  const now = new Date();
  let balance = 45200;
  const inflows = [12400, 8900, 15200, 6800, 11300, 9700, 13500, 7200, 10800, 14100, 8300, 11900, 9500];
  const outflows = [8200, 8200, 8200, 8200, 8200, 8200, 8200, 8200, 8200, 8200, 8200, 8200, 8200];
  const weeks = inflows.map((inflow, i) => {
    const weekStart = new Date(now.getTime() + i * 7 * 24 * 60 * 60 * 1000);
    balance = balance + inflow - outflows[i];
    return {
      weekLabel: `Week ${i + 1} (${weekStart.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })})`,
      weekStart: weekStart.toISOString().split('T')[0],
      expectedInflows: inflow,
      expectedOutflows: outflows[i],
      projectedBalance: Math.round(balance * 100) / 100,
    };
  });
  return c.json(weeks);
});

// Demo mode endpoint - for testing without Xero auth
app.get('/api/demo/summary', (c) => {
  return c.json({
    draftCount: 16,
    draftAmount: 30017.87,
    awaitingCount: 38,
    awaitingAmount: 63313.81,
    overdueCount: 38,
    overdueAmount: 63313.81,
    totalInvoices: 92,
  });
});

// Demo endpoint for revenue metrics
app.get('/api/demo/revenue/metrics', (c) => {
  const currentMonth = new Date().getMonth() + 1;
  // Demo: this month invoiced (realistic — NOT averaged with prior months)
  const thisMonthInvoiced = 18200;
  const prevMonthInvoiced = 21500;
  const mrr = thisMonthInvoiced;
  const arr = mrr * 12;
  const ytdRevenue = 62954.73;
  const monthsElapsed = currentMonth;
  const projectedEOY = (ytdRevenue / monthsElapsed) * 12;
  const momGrowth = prevMonthInvoiced > 0
    ? ((thisMonthInvoiced - prevMonthInvoiced) / prevMonthInvoiced) * 100 : 0;
  const activeClients = 8;

  return c.json({
    mrr: Math.round(mrr * 100) / 100,
    arr: Math.round(arr * 100) / 100,
    ytdRevenue: Math.round(ytdRevenue * 100) / 100,
    projectedEOY: Math.round(projectedEOY * 100) / 100,
    thisMonthInvoiced,
    prevMonthInvoiced,
    momGrowth: Math.round(momGrowth * 10) / 10,
    growthRate: Math.round(momGrowth * 10) / 10,
    activeClients,
    currentMonth,
    monthsRemaining: 12 - currentMonth,
    mrrFormula: 'MRR = Total invoiced in current month (actual billing)',
    paidThisMonth: 5,
    unpaidThisMonth: 3,
    lateThisMonth: 1,
    collectionRate: 62.5,
    calculations: {
      avgRevenuePerClient: Math.round((mrr / activeClients) * 100) / 100,
      runRateARR: Math.round(arr * 100) / 100,
      paceVsProjection: projectedEOY > 0 ? Math.round((arr / projectedEOY - 1) * 100 * 10) / 10 : 0,
      invoiceCount2026: 92,
      ytdInvoiceCount: 72
    }
  });
});

// Demo endpoint for clients awaiting payment
app.get('/api/demo/clients-awaiting-payment', (c) => {
  // Simulated demo data based on real invoice structure
  // In production, this would come from actual Xero API
  const demoClients = [
    {
      contactName: 'ABC Corporation',
      contactId: 'c1',
      invoiceCount: 3,
      totalOutstanding: 24500.00,
      averagePaymentDelay: 65,
      totalPaid: 45000.00,
    },
    {
      contactName: 'XYZ Industries Ltd',
      contactId: 'c2',
      invoiceCount: 2,
      totalOutstanding: 18750.00,
      averagePaymentDelay: 72,
      totalPaid: 38000.00,
    },
    {
      contactName: 'Tech Solutions Inc',
      contactId: 'c3',
      invoiceCount: 2,
      totalOutstanding: 15200.00,
      averagePaymentDelay: 45,
      totalPaid: 52000.00,
    },
    {
      contactName: 'Global Services Co',
      contactId: 'c4',
      invoiceCount: 1,
      totalOutstanding: 12800.00,
      averagePaymentDelay: 90,
      totalPaid: 28000.00,
    },
    {
      contactName: 'Prime Consulting',
      contactId: 'c5',
      invoiceCount: 3,
      totalOutstanding: 9500.00,
      averagePaymentDelay: 55,
      totalPaid: 61000.00,
    },
  ];
  
  // Return demo clients (already sorted by outstanding amount)
  return c.json(demoClients);
});

// Export endpoints for Google Sheets

// Export invoice summary to CSV
app.get('/api/export/summary', async (c) => {
  try {
    const session = await getSession(c);
    let summary;
    
    if (!session?.accessToken || !session?.tenantId) {
      // Use demo data
      summary = {
        draftCount: 16,
        draftAmount: 30017.87,
        awaitingCount: 38,
        awaitingAmount: 63313.81,
        overdueCount: 38,
        overdueAmount: 63313.81,
        totalInvoices: 92,
      };
    } else {
      const xero = new XeroApiService(session.accessToken, session.tenantId);
      summary = await xero.getInvoiceSummary();
    }
    
    const csv = ExportService.invoiceSummaryToCSV(summary);
    
    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv',
        'Content-Disposition': 'attachment; filename="invoice-summary.csv"',
      },
    });
  } catch (error: any) {
    console.error('Error exporting summary:', error);
    return c.json({ error: error.message || 'Failed to export summary' }, 500);
  }
});

// Export invoices to CSV
app.get('/api/export/invoices', async (c) => {
  try {
    const session = await getSession(c);
    let invoices;
    
    if (!session?.accessToken || !session?.tenantId) {
      // Use demo data
      invoices = [
        {
          InvoiceNumber: 'INV-2024-001',
          Contact: { Name: 'ABC Company' },
          Date: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString(),
          DueDate: new Date(Date.now() + 25 * 24 * 60 * 60 * 1000).toISOString(),
          Total: 15000.00,
          AmountDue: 15000.00,
          Status: 'AUTHORISED'
        },
        {
          InvoiceNumber: 'INV-2024-002',
          Contact: { Name: 'XYZ Corporation' },
          Date: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString(),
          DueDate: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString(),
          Total: 8500.00,
          AmountDue: 0.00,
          Status: 'PAID'
        },
        {
          InvoiceNumber: 'INV-2024-003',
          Contact: { Name: 'Tech Solutions Ltd' },
          Date: new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString(),
          DueDate: new Date(Date.now() + 15 * 24 * 60 * 60 * 1000).toISOString(),
          Total: 12000.00,
          AmountDue: 12000.00,
          Status: 'DRAFT'
        }
      ];
    } else {
      const status = c.req.query('status');
      const xero = new XeroApiService(session.accessToken, session.tenantId);
      invoices = await xero.getInvoices(undefined, undefined, status);
    }
    
    const csv = ExportService.invoicesToCSV(invoices as any);
    
    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv',
        'Content-Disposition': 'attachment; filename="invoices.csv"',
      },
    });
  } catch (error: any) {
    console.error('Error exporting invoices:', error);
    return c.json({ error: error.message || 'Failed to export invoices' }, 500);
  }
});

// Export transactions to CSV
app.get('/api/export/transactions', async (c) => {
  try {
    const session = await getSession(c);
    let transactions;
    
    if (!session?.accessToken || !session?.tenantId) {
      // Use demo data
      transactions = [
        {
          Date: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
          Contact: { Name: 'Office Supplies Co' },
          Type: 'SPEND',
          Total: -1500.00,
          Reference: 'Office supplies purchase'
        },
        {
          Date: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString(),
          Contact: { Name: 'Client Payment' },
          Type: 'RECEIVE',
          Total: 8500.00,
          Reference: 'Invoice payment'
        },
        {
          Date: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString(),
          Contact: { Name: 'Utility Company' },
          Type: 'SPEND',
          Total: -450.00,
          Reference: 'Monthly utilities'
        }
      ];
    } else {
      const xero = new XeroApiService(session.accessToken, session.tenantId);
      transactions = await xero.getBankTransactions();
    }
    
    const csv = ExportService.transactionsToCSV(transactions as any);
    
    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv',
        'Content-Disposition': 'attachment; filename="transactions.csv"',
      },
    });
  } catch (error: any) {
    console.error('Error exporting transactions:', error);
    return c.json({ error: error.message || 'Failed to export transactions' }, 500);
  }
});

// Export Profit & Loss report to CSV
app.get('/api/export/profit-loss', async (c) => {
  try {
    const session = await getSession(c);
    let report;
    
    if (!session?.accessToken || !session?.tenantId) {
      // Use demo data structure
      report = {
        ReportName: 'Profit and Loss (Demo)',
        ReportDate: new Date().toISOString(),
        Rows: []
      };
    } else {
      const xero = new XeroApiService(session.accessToken, session.tenantId);
      report = await xero.getProfitAndLossReport();
    }
    
    const csv = ExportService.profitLossToCSV(report);
    
    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv',
        'Content-Disposition': 'attachment; filename="profit-loss.csv"',
      },
    });
  } catch (error: any) {
    console.error('Error exporting P&L:', error);
    return c.json({ error: error.message || 'Failed to export P&L report' }, 500);
  }
});

// Export Balance Sheet to CSV
app.get('/api/export/balance-sheet', async (c) => {
  try {
    const session = await getSession(c);
    let report;
    
    if (!session?.accessToken || !session?.tenantId) {
      // Use demo data structure
      report = {
        ReportName: 'Balance Sheet (Demo)',
        ReportDate: new Date().toISOString(),
        Rows: []
      };
    } else {
      const xero = new XeroApiService(session.accessToken, session.tenantId);
      report = await xero.getBalanceSheetReport();
    }
    
    const csv = ExportService.balanceSheetToCSV(report);
    
    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv',
        'Content-Disposition': 'attachment; filename="balance-sheet.csv"',
      },
    });
  } catch (error: any) {
    console.error('Error exporting balance sheet:', error);
    return c.json({ error: error.message || 'Failed to export balance sheet' }, 500);
  }
});

// Export clients awaiting payment to CSV
app.get('/api/export/clients-awaiting-payment', async (c) => {
  try {
    const session = await getSession(c);
    let clients;
    
    if (!session?.accessToken || !session?.tenantId) {
      // Use realistic demo data - matching the demo endpoint logic
      clients = [
        {
          contactName: 'ABC Corporation',
          contactId: 'c1',
          invoiceCount: 3,
          totalOutstanding: 24500.00,
          averagePaymentDelay: 65,
          totalPaid: 45000.00,
        },
        {
          contactName: 'XYZ Industries Ltd',
          contactId: 'c2',
          invoiceCount: 2,
          totalOutstanding: 18750.00,
          averagePaymentDelay: 72,
          totalPaid: 38000.00,
        },
        {
          contactName: 'Tech Solutions Inc',
          contactId: 'c3',
          invoiceCount: 2,
          totalOutstanding: 15200.00,
          averagePaymentDelay: 45,
          totalPaid: 52000.00,
        },
        {
          contactName: 'Global Services Co',
          contactId: 'c4',
          invoiceCount: 1,
          totalOutstanding: 12800.00,
          averagePaymentDelay: 90,
          totalPaid: 28000.00,
        },
        {
          contactName: 'Prime Consulting',
          contactId: 'c5',
          invoiceCount: 3,
          totalOutstanding: 9500.00,
          averagePaymentDelay: 55,
          totalPaid: 61000.00,
        }
      ];
    } else {
      const xero = new XeroApiService(session.accessToken, session.tenantId);
      clients = await xero.getClientsAwaitingPayment();
    }
    
    const csv = ExportService.clientsAwaitingPaymentToCSV(clients);
    
    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv',
        'Content-Disposition': 'attachment; filename="clients-awaiting-payment.csv"',
      },
    });
  } catch (error: any) {
    console.error('Error exporting clients awaiting payment:', error);
    return c.json({ error: error.message || 'Failed to export clients awaiting payment' }, 500);
  }
});

// Export invoices by aging to CSV
app.get('/api/export/invoices-by-aging', async (c) => {
  try {
    const session = await getSession(c);
    let aging;
    
    if (!session?.accessToken || !session?.tenantId) {
      // Use demo data
      aging = {
        current: { count: 15, total: 25000.00, invoices: [] },
        aged: { count: 20, total: 35000.00, invoices: [] },
        critical: { count: 13, total: 23239.41, invoices: [] },
      };
    } else {
      const xero = new XeroApiService(session.accessToken, session.tenantId);
      aging = await xero.getInvoicesByAging();
    }
    
    // Generate CSV with aging breakdown
    let csv = 'Category,Age Range,Invoice Count,Total Outstanding\n';
    csv += `CURRENT,0-99 days,${aging.current.count},${aging.current.total.toFixed(2)}\n`;
    csv += `AGED,100-199 days,${aging.aged.count},${aging.aged.total.toFixed(2)}\n`;
    csv += `CRITICAL,200+ days (Legal),${aging.critical.count},${aging.critical.total.toFixed(2)}\n`;
    csv += `TOTAL,All Ages,${aging.current.count + aging.aged.count + aging.critical.count},${(aging.current.total + aging.aged.total + aging.critical.total).toFixed(2)}\n`;
    
    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv',
        'Content-Disposition': 'attachment; filename="invoices-by-aging.csv"',
      },
    });
  } catch (error: any) {
    console.error('Error exporting invoices by aging:', error);
    return c.json({ error: error.message || 'Failed to export invoices by aging' }, 500);
  }
});

// Export payment trends to CSV
app.get('/api/export/payment-trends', async (c) => {
  try {
    const session = await getSession(c);
    
    if (!session?.accessToken || !session?.tenantId) {
      return c.json({ error: 'Not authenticated' }, 401);
    }

    const viewType = c.req.query('view') as 'weekly' | 'monthly' | 'quarterly' || 'monthly';
    const periodsBack = parseInt(c.req.query('periods') || '6');

    const xero = new XeroApiService(session.accessToken, session.tenantId);
    const allInvoices = await xero.getInvoices();
    const trends = PaymentTrendsService.calculateTrends(allInvoices, viewType, periodsBack);
    
    // Generate CSV
    let csv = 'Period,Total Outstanding,Overdue Amount,Overdue Count,Payments Received,Payment Count,Current (0-99d),Aged (100-199d),Critical (200+d),Overdue Reduction,Payment Velocity (days),Collection Rate (%)\n';
    
    for (const period of trends.periods) {
      csv += `${period.periodLabel},`;
      csv += `${period.totalOutstanding.toFixed(2)},`;
      csv += `${period.overdueAmount.toFixed(2)},`;
      csv += `${period.overdueCount},`;
      csv += `${period.paymentsReceived.toFixed(2)},`;
      csv += `${period.paymentsCount},`;
      csv += `${period.currentAmount.toFixed(2)},`;
      csv += `${period.agedAmount.toFixed(2)},`;
      csv += `${period.criticalAmount.toFixed(2)},`;
      csv += `${period.overdueReduction.toFixed(2)},`;
      csv += `${period.paymentVelocity},`;
      csv += `${period.collectionRate.toFixed(2)}\n`;
    }
    
    const filename = `payment-trends-${viewType}.csv`;
    
    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv',
        'Content-Disposition': `attachment; filename="${filename}"`,
      },
    });
  } catch (error: any) {
    console.error('Error exporting payment trends:', error);
    return c.json({ error: error.message || 'Failed to export payment trends' }, 500);
  }
});

// Company Valuation — ARR multiples adjusted for churn, growth, NRR
app.get('/api/valuation', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken || !session?.tenantId) {
      return c.json({ error: 'Not authenticated' }, 401);
    }

    const xero = new XeroApiService(session.accessToken, session.tenantId);
    const allInvoices = await xero.getInvoices();
    const now = new Date();

    const parseDate = (d: any): Date | null => {
      if (!d) return null;
      if (typeof d === 'string' && d.includes('/Date(')) {
        const m = d.match(/\/Date\((\d+)/);
        return m ? new Date(parseInt(m[1])) : null;
      }
      const dt = new Date(d);
      return isNaN(dt.getTime()) ? null : dt;
    };

    // Build 12-month series (oldest → newest)
    const monthlyData: Array<{ revenue: number; clients: Set<string>; paid: number }> = [];
    for (let i = 11; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const yr = d.getFullYear(), mo = d.getMonth();
      const invoices = allInvoices.filter(inv => {
        const dt = parseDate(inv.DueDate);
        return dt && dt.getFullYear() === yr && dt.getMonth() === mo
          && ['PAID', 'AUTHORISED', 'SUBMITTED'].includes(inv.Status);
      });
      const clients = new Set<string>();
      invoices.forEach(inv => { if (inv.Contact?.ContactID) clients.add(inv.Contact.ContactID); });
      const paid = invoices.filter(i => i.Status === 'PAID').reduce((s, i) => s + (i.Total || 0), 0);
      monthlyData.push({ revenue: invoices.reduce((s, i) => s + (i.Total || 0), 0), clients, paid });
    }

    const current = monthlyData[11];
    const prev = monthlyData[10];
    const yearAgo = monthlyData[0];

    const mrr = current.revenue;
    const arr = mrr * 12;

    // MoM and YoY growth
    const momGrowth = prev.revenue > 0 ? ((mrr - prev.revenue) / prev.revenue) * 100 : 0;
    const yoyGrowth = yearAgo.revenue > 0 ? ((mrr - yearAgo.revenue) / yearAgo.revenue) * 100 : 0;

    // Monthly churn: clients in prev month who don't appear in current month
    let totalChurnedClients = 0, totalPrevClients = 0;
    for (let i = 1; i < 12; i++) {
      const prev = monthlyData[i - 1].clients;
      const curr = monthlyData[i].clients;
      const churned = [...prev].filter(id => !curr.has(id)).length;
      totalChurnedClients += churned;
      totalPrevClients += prev.size;
    }
    const monthlyChurnRate = totalPrevClients > 0 ? (totalChurnedClients / totalPrevClients) * 100 : 0;

    // NRR: revenue retained + expansion from clients who existed 12 months ago
    const retainedClients = [...yearAgo.clients].filter(id => current.clients.has(id));
    const retainedRevenue = allInvoices
      .filter(inv => {
        const dt = parseDate(inv.DueDate);
        return dt && dt.getFullYear() === now.getFullYear() && dt.getMonth() === now.getMonth()
          && retainedClients.includes(inv.Contact?.ContactID)
          && ['PAID', 'AUTHORISED', 'SUBMITTED'].includes(inv.Status);
      })
      .reduce((s, i) => s + (i.Total || 0), 0);
    const nrr = yearAgo.revenue > 0 ? Math.round((retainedRevenue / yearAgo.revenue) * 1000) / 10 : 100;

    // Collection rate (12-month avg)
    const totalInvoiced12 = monthlyData.reduce((s, m) => s + m.revenue, 0);
    const totalPaid12 = monthlyData.reduce((s, m) => s + m.paid, 0);
    const collectionRate = totalInvoiced12 > 0 ? (totalPaid12 / totalInvoiced12) * 100 : 0;

    // LTV per client = MRR per client / monthly churn
    const avgClientsPerMonth = monthlyData.reduce((s, m) => s + m.clients.size, 0) / 12;
    const mrrPerClient = avgClientsPerMonth > 0 ? mrr / avgClientsPerMonth : 0;
    const ltv = monthlyChurnRate > 0 ? mrrPerClient / (monthlyChurnRate / 100) : mrrPerClient * 24;

    // Rule of 40 = revenue growth % + collection rate as proxy for margin
    const rule40 = Math.round(momGrowth + collectionRate) ;

    // Valuation multiple — base 4x ARR, adjusted for growth, churn, NRR
    let baseMultiple = 4;
    if (momGrowth > 20) baseMultiple += 3;
    else if (momGrowth > 10) baseMultiple += 1.5;
    else if (momGrowth < -5) baseMultiple -= 1;
    if (monthlyChurnRate < 2) baseMultiple += 1.5;
    else if (monthlyChurnRate < 5) baseMultiple += 0.5;
    else if (monthlyChurnRate > 8) baseMultiple -= 1;
    if (nrr > 110) baseMultiple += 1;
    else if (nrr < 80) baseMultiple -= 0.5;
    baseMultiple = Math.max(1, baseMultiple);

    return c.json({
      mrr: Math.round(mrr * 100) / 100,
      arr: Math.round(arr * 100) / 100,
      momGrowth: Math.round(momGrowth * 10) / 10,
      yoyGrowth: Math.round(yoyGrowth * 10) / 10,
      monthlyChurnRate: Math.round(monthlyChurnRate * 100) / 100,
      nrr: Math.round(nrr * 10) / 10,
      collectionRate: Math.round(collectionRate * 10) / 10,
      ltv: Math.round(ltv * 100) / 100,
      rule40,
      multiple: Math.round(baseMultiple * 10) / 10,
      valuationLow: Math.round(arr * (baseMultiple - 1) * 100) / 100,
      valuationMid: Math.round(arr * baseMultiple * 100) / 100,
      valuationHigh: Math.round(arr * (baseMultiple + 2) * 100) / 100,
    });
  } catch (error: any) {
    console.error('Valuation error:', error);
    return c.json({ error: error.message }, 500);
  }
});

app.get('/api/demo/valuation', (c) => {
  return c.json({
    mrr: 18200, arr: 218400,
    momGrowth: 12.4, yoyGrowth: 34.2,
    monthlyChurnRate: 3.1, nrr: 108.5,
    collectionRate: 82.3, ltv: 18700,
    rule40: 94, multiple: 5.5,
    valuationLow: 982800, valuationMid: 1201200, valuationHigh: 1638000,
  });
});

// Shared team goals — server-side so all users see the same targets
app.get('/api/goals', async (c) => {
  try {
    if (c.env?.GOALS_KV) {
      const stored = await c.env.GOALS_KV.get('goals');
      if (stored) return c.json(JSON.parse(stored));
    }
  } catch {}
  return c.json(DEFAULT_GOALS);
});

app.post('/api/goals', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken || !session?.tenantId) {
      return c.json({ ok: false, error: 'Not authenticated' }, 401);
    }

    const body = await c.req.json();
    const goals = {
      revenue: body.revenue != null ? Number(body.revenue) : null,
      clients: body.clients != null ? Number(body.clients) : null,
      collection: body.collection != null ? Number(body.collection) : null,
    };
    if (!c.env?.GOALS_KV) {
      return c.json({ ok: false, error: 'GOALS_KV not configured' }, 503);
    }
    await c.env.GOALS_KV.put('goals', JSON.stringify(goals));
    return c.json({ ok: true, goals });
  } catch (e: any) {
    return c.json({ ok: false, error: e.message }, 500);
  }
});

// Bank inputs — manual data not in Xero (opex, existing debt, years)
app.get('/api/bank-inputs', async (c) => {
  try {
    if (c.env?.GOALS_KV) {
      const stored = await c.env.GOALS_KV.get('bank_inputs');
      if (stored) return c.json(JSON.parse(stored));
    }
  } catch {}
  return c.json({ opex: null, existingDebt: null, yearsInBusiness: null });
});

app.post('/api/bank-inputs', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken || !session?.tenantId) {
      return c.json({ ok: false, error: 'Not authenticated' }, 401);
    }
    const body = await c.req.json();
    const inputs = {
      opex: body.opex != null ? Number(body.opex) : null,
      existingDebt: body.existingDebt != null ? Number(body.existingDebt) : null,
      yearsInBusiness: body.yearsInBusiness != null ? Number(body.yearsInBusiness) : null,
    };
    if (!c.env?.GOALS_KV) {
      return c.json({ ok: false, error: 'GOALS_KV not configured' }, 503);
    }
    await c.env.GOALS_KV.put('bank_inputs', JSON.stringify(inputs));
    return c.json({ ok: true, inputs });
  } catch (e: any) {
    return c.json({ ok: false, error: e.message }, 500);
  }
});

// ===========================================================================
// v2.21.0 — Account overview (Dashboard / Invoices / Clients) and the weekly +
// monthly e-mail reports.
// ===========================================================================
const REPORT_FROM = 'GC Finance <finance@gershon.ai>';
const DEFAULT_RECIPIENTS = ['report@gershonconsulting.com', 'billing@gershonconsulting.com'];

function isoDaysAgo(n: number) { return new Date(Date.now() - n * 86400000).toISOString().slice(0, 10); }

async function loadLedger(xero: XeroApiService) {
  const [invoices, payments] = await Promise.all([
    xero.getInvoices(),
    xero.getPayments(isoDaysAgo(430)).catch((e: any) => { console.error('payments:', e); return null; }),
  ]);
  return { invoices: invoices as any[], payments: payments as any[] | null };
}

const clientKeyFor = (name: string, accountNumber?: string) => resolveClientKey(accountNumber ? { AccountNumber: accountNumber } : null, name).key;

// v2.25.0 — read-only Xero quotes + Closing companies without a quote. Never writes to Xero.
app.get('/api/quotes', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken || !session?.tenantId) return c.json({ error: 'Not authenticated' }, 401);
    const xero = new XeroApiService(session.accessToken, session.tenantId);
    const today = new Date().toISOString().slice(0, 10);
    let raw: any[];
    try { raw = await xero.getQuotes(); }
    catch (e: any) {
      const m = String(e.message || '');
      if (/\((401|403)\)/.test(m)) return c.json({ ok: false, needsScope: true, error: 'Xero refused the quotes request. Sign out and sign in to Xero again to grant the accounting.transactions permission.' });
      throw e;
    }
    const quotes = normalizeQuotes(raw, today);
    const closing = await loadClosing(c.env);
    return c.json({ ok: true, generatedAt: new Date().toISOString(), today, quotes, summary: summarizeQuotes(quotes),
      closing: { source: closing.source, asOf: closing.asOf, note: closing.note || null, total: closing.companies.length, withoutQuote: closingWithoutQuote(closing.companies, quotes) } });
  } catch (e: any) {
    console.error('quotes error:', e);
    return c.json({ error: e.message || 'Failed to load quotes' }, 500);
  }
});

// v2.22.0 — legal cases (long unpaid, handed to legal). Settings in KV.
async function legalSettings(kv: KVNamespace | undefined): Promise<LegalSettings> {
  try { const v = kv ? await kv.get('legal_settings') : null; if (v) return { ...DEFAULT_LEGAL, ...JSON.parse(v) }; } catch {}
  return { ...DEFAULT_LEGAL };
}

app.get('/api/legal/settings', async (c) => c.json(await legalSettings(c.env?.GOALS_KV)));

app.post('/api/legal/settings', async (c) => {
  const { session } = await getSessionWithRefresh(c);
  if (!session?.accessToken || !session?.tenantId) return c.json({ ok: false, error: 'Not authenticated' }, 401);
  const kv = c.env?.GOALS_KV;
  if (!kv) return c.json({ ok: false, error: 'GOALS_KV not configured' }, 503);
  const body: any = await c.req.json().catch(() => ({}));
  const cur = await legalSettings(kv);
  const clean = (xs: any) => Array.isArray(xs) ? [...new Set(xs.map((x: any) => String(x).trim()).filter(Boolean))].slice(0, 200) as string[] : null;
  const days = Number(body.thresholdDays);
  const next: LegalSettings = {
    thresholdDays: days >= 30 && days <= 3650 ? Math.round(days) : cur.thresholdDays,
    include: clean(body.include) ?? cur.include,
    exclude: clean(body.exclude) ?? cur.exclude,
  };
  await kv.put('legal_settings', JSON.stringify(next));
  return c.json({ ok: true, settings: next });
});

app.get('/api/overview', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken || !session?.tenantId) return c.json({ error: 'Not authenticated' }, 401);
    const xero = new XeroApiService(session.accessToken, session.tenantId);
    const { invoices, payments } = await loadLedger(xero);
    return c.json(buildOverview(invoices, payments, new Date(), { clientKeys: clientKeyFor, legal: await legalSettings(c.env?.GOALS_KV) }));
  } catch (e: any) {
    console.error('overview error:', e);
    return c.json({ error: e.message || 'Failed to build overview' }, 500);
  }
});

async function reportSettings(kv: KVNamespace | undefined): Promise<{ recipients: string[]; resendKey?: string }> {
  try { const v = kv ? await kv.get('report_settings') : null; if (v) { const s = JSON.parse(v); return { recipients: s.recipients?.length ? s.recipients : DEFAULT_RECIPIENTS, resendKey: s.resendKey }; } } catch {}
  return { recipients: DEFAULT_RECIPIENTS };
}

async function logRun(kv: KVNamespace | undefined, entry: Record<string, any>) {
  if (!kv) return;
  try {
    const cur = JSON.parse((await kv.get('report_runlog')) || '[]');
    cur.unshift({ at: new Date().toISOString(), ...entry });
    await kv.put('report_runlog', JSON.stringify(cur.slice(0, 60)));
  } catch (e) { console.error('logRun', e); }
}

async function buildEmailReport(xero: XeroApiService, type: 'weekly' | 'monthly', kv: KVNamespace | undefined, now = new Date()) {
  const { invoices, payments } = await loadLedger(xero);
  const legal = await legalSettings(kv);
  if (type === 'weekly') return buildWeeklyReport(invoices, payments, now, legal);
  const mp = lastMonthPeriod(now);
  const prevYm = addMonths(mp.key, -1);
  const [py, pm] = prevYm.split('-').map(Number);
  const prevEnd = `${prevYm}-${String(new Date(Date.UTC(py, pm, 0)).getUTCDate()).padStart(2, '0')}`;
  const safe = async <T,>(f: () => Promise<T>) => { try { return await f(); } catch (e) { console.error('monthly extra:', e); return null; } };
  const [pnl, pnlPrev, pnlYtd, bank] = await Promise.all([
    safe(async () => parsePnL(await xero.getProfitAndLossReport(mp.start, mp.end))),
    safe(async () => parsePnL(await xero.getProfitAndLossReport(`${prevYm}-01`, prevEnd))),
    safe(async () => parsePnL(await xero.getProfitAndLossReport(`${mp.key.slice(0, 4)}-01-01`, mp.end))),
    safe(async () => parseBankSummary(await xero.getBankSummary(mp.start, mp.end))),
  ]);
  let goals: any = null;
  try { const g = kv ? await kv.get('goals') : null; goals = g ? JSON.parse(g) : null; } catch {}
  return buildMonthlyReport(invoices, payments, now, { pnl, pnlPrev, pnlYtd, bank, goals, legal });
}

async function sendReportEmail(c: any, rep: { subject: string; html: string; text: string; type: string; period: { key: string } }, recipients: string[], idem: string) {
  const settings = await reportSettings(c.env?.GOALS_KV);
  const key = c.env?.RESEND_API_KEY || settings.resendKey;
  if (!key) return { ok: false, error: 'No Resend API key configured' };
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Idempotency-Key': idem.slice(0, 250) },
    body: JSON.stringify({ from: REPORT_FROM, to: recipients, subject: rep.subject, html: rep.html, text: rep.text, tags: [{ name: 'report', value: rep.type }] }),
  });
  const body: any = await r.json().catch(() => ({}));
  return r.ok ? { ok: true, id: body.id } : { ok: false, error: body?.message || `Resend HTTP ${r.status}` };
}

async function serviceXero(c: any): Promise<XeroApiService | null> {
  const credentials = getCredentials(c);
  if (!credentials) throw new Error('Xero not configured');
  const oauth = new XeroOAuthService(credentials.clientId, credentials.clientSecret, credentials.redirectUri);
  const access = await getServiceAccess(c.env?.GOALS_KV, oauth, 'cron');
  return access ? new XeroApiService(access.accessToken, access.tenantId) : null;
}

// v2.23.0 — read-only per-client invoice figures for health.gershon.ai (Business tab).
// POST {secret}. Auth: SHA-256 of the client-platform-matrix secret (no new secret,
// nothing stored here). Uses the same server-side Xero credential as the reports.
const MACHINE_SECRET_SHA = 'a0bd24f14ca4d279b49b83bd43efad23545ba720156bdbb33c043392e9d33982';
async function sha256Hex(s: string) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
app.post('/api/machine/clients', async (c) => {
  const b: any = await c.req.json().catch(() => ({}));
  if (typeof b.secret !== 'string' || (await sha256Hex(b.secret)) !== MACHINE_SECRET_SHA) return c.json({ ok: false, error: 'unauthorized' }, 401);
  try {
    const xero = await serviceXero(c);
    if (!xero) return c.json({ ok: false, error: 'no-credential: open finance.gershon.ai once while signed in to Xero' }, 503);
    const { invoices, payments } = await loadLedger(xero);
    const ov = buildOverview(invoices, payments, new Date(), { clientKeys: clientKeyFor, legal: await legalSettings(c.env?.GOALS_KV) });
    const k = ov.kpis || {};
    return c.json({
      ok: true, generated_at: ov.generatedAt, currency: ov.currency,
      totals: { outstanding: k.outstanding ?? null, overdue: k.overdue ?? null, invoicedLastMonth: k.invoicedLastMonth ?? null, collectedLastMonth: k.collectedLastMonth ?? null, recurringMonthly: k.recurringMonthly ?? null, activeClients: k.activeClients ?? null, clientsRed: k.clientsRed ?? null, clientsOrange: k.clientsOrange ?? null },
      clients: ov.clients.map((r) => ({
        name: r.name, clientKey: r.clientKey, active: r.active, monthsTogether: r.monthsTogether, monthsBilled: r.monthsBilled,
        totalInvoiced: r.totalInvoiced, totalPaid: r.totalPaid, avgPerMonth: r.avgPerMonth, owed: r.owed, overdue: r.overdue,
        overdueCount: r.overdueCount, monthsLate: r.monthsLate, lateLevel: r.lateLevel, paymentGrade: r.paymentGrade,
        lastPayment: r.lastPayment, inLegal: r.inLegal,
      })),
    });
  } catch (e: any) {
    console.error('machine/clients error:', e);
    return c.json({ ok: false, error: e.message || 'failed' }, 500);
  }
});

// One week's figures for the weekly board. Read-only; only the board's signature opens it.
app.get('/api/weekly', async (c) => {
  if (!(await dashAuthorized(c.req.header('Authorization'), 'finance'))) return c.json({ error: 'Unauthorized' }, 401);
  const w = weekFrom(c.req.url);
  if (!w) return c.json({ error: 'start and end must be a Monday-to-Sunday week' }, 400);
  try {
    const xero = await serviceXero(c);
    if (!xero) return c.json({ error: 'Xero sign-in needed' }, 503);
    const { invoices, payments } = await loadLedger(xero);
    c.header('Cache-Control', 'no-store');
    return c.json(financeWeekly(invoices, payments, w, new Date(), await legalSettings(c.env?.GOALS_KV)));
  } catch (e: any) {
    console.error('weekly board error:', e);
    return c.json({ error: 'failed' }, 500);
  }
});

// Scheduler ping. Public on purpose (no figures in the response, fixed internal
// recipients, at most one send per period), so any scheduler — GitHub Actions,
// a Cloudflare cron, or simply the dashboard being opened — can trigger it.
app.all('/api/cron/run', async (c) => {
  const kv = c.env?.GOALS_KV;
  if (c.env?.CRON_SECRET) {
    const given = c.req.header('X-Cron-Key') || c.req.query('key') || '';
    if (given !== c.env.CRON_SECRET && c.req.query('job') !== 'auto') return c.json({ ok: false, error: 'bad key' }, 401);
  }
  const want = (c.req.query('job') || 'auto').toLowerCase();
  const jobs: Array<'weekly' | 'monthly'> = want === 'weekly' ? ['weekly'] : want === 'monthly' ? ['monthly'] : ['monthly', 'weekly'];
  const now = new Date();
  const results: any[] = [];
  for (const job of jobs) {
    const due = dueReport(job, now, etHour(now));
    if (!due.due) { results.push({ job, status: 'not-due', reason: due.reason }); continue; }
    const sentKey = `report_sent:${job}:${due.key}`, lockKey = `report_lock:${job}:${due.key}`;
    if (kv && await kv.get(sentKey)) { results.push({ job, status: 'already-sent', period: due.key }); continue; }
    if (kv && await kv.get(lockKey)) { results.push({ job, status: 'in-progress', period: due.key }); continue; }
    if (kv) await kv.put(lockKey, now.toISOString(), { expirationTtl: 300 });
    try {
      const xero = await serviceXero(c);
      if (!xero) {
        await logRun(kv, { job, period: due.key, trigger: 'cron', ok: false, error: 'No server-side Xero credential yet — open the dashboard once while signed in' });
        results.push({ job, status: 'no-credential', period: due.key });
        continue;
      }
      const rep = await buildEmailReport(xero, job, kv, now);
      const { recipients } = await reportSettings(kv);
      const sent = await sendReportEmail(c, rep, recipients, `gc-finance-${job}-${due.key}`);
      await logRun(kv, { job, period: due.key, trigger: 'cron', ok: sent.ok, id: (sent as any).id, error: (sent as any).error, to: recipients, subject: rep.subject });
      if (sent.ok && kv) await kv.put(sentKey, JSON.stringify({ at: now.toISOString(), id: (sent as any).id }), { expirationTtl: 60 * 60 * 24 * 120 });
      results.push({ job, status: sent.ok ? 'sent' : 'send-failed', period: due.key });
    } catch (e: any) {
      await logRun(kv, { job, period: due.key, trigger: 'cron', ok: false, error: e.message });
      results.push({ job, status: 'error', period: due.key });
    } finally {
      if (kv) { try { await kv.delete(lockKey); } catch {} }
    }
  }
  return c.json({ ok: true, results });
});

app.get('/api/reports/email/status', async (c) => {
  const kv = c.env?.GOALS_KV;
  const t = await readServiceToken(kv);
  const settings = await reportSettings(kv);
  let runlog: any[] = [];
  try { runlog = JSON.parse((kv && await kv.get('report_runlog')) || '[]'); } catch {}
  const now = new Date();
  const ageDays = t?.updatedAt ? Math.floor((now.getTime() - Date.parse(t.updatedAt)) / 86400000) : null;
  const sentW = kv ? await kv.get(`report_sent:weekly:${dueReport('weekly', now, 12).key}`) : null;
  const sentM = kv ? await kv.get(`report_sent:monthly:${dueReport('monthly', now, 12).key}`) : null;
  return c.json({
    credential: t ? { present: true, updatedAt: t.updatedAt, source: t.source, ageDays, warning: ageDays != null && ageDays >= 45 ? 'Xero expires an unused credential after 60 days — open the dashboard to renew it' : null } : { present: false },
    resendConfigured: !!(c.env?.RESEND_API_KEY || settings.resendKey),
    recipients: settings.recipients,
    from: REPORT_FROM,
    schedule: { weekly: 'Mondays from 6am New York time — the Monday-to-Sunday week just ended', monthly: '1st of the month from 6am New York time — the month just ended' },
    lastWeekSent: sentW ? JSON.parse(sentW) : null,
    lastMonthSent: sentM ? JSON.parse(sentM) : null,
    runlog: runlog.slice(0, 20),
  });
});

app.get('/api/reports/email/preview', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken || !session?.tenantId) return c.json({ error: 'Not authenticated' }, 401);
    const type = c.req.query('type') === 'monthly' ? 'monthly' : 'weekly';
    const rep = await buildEmailReport(new XeroApiService(session.accessToken, session.tenantId), type, c.env?.GOALS_KV);
    if (c.req.query('format') === 'json') return c.json({ subject: rep.subject, data: rep.data, period: rep.period });
    return c.html(rep.html);
  } catch (e: any) {
    return c.json({ error: e.message }, 500);
  }
});

app.post('/api/reports/email/send', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken || !session?.tenantId) return c.json({ error: 'Not authenticated' }, 401);
    const type = c.req.query('type') === 'monthly' ? 'monthly' : 'weekly';
    const kv = c.env?.GOALS_KV;
    const rep = await buildEmailReport(new XeroApiService(session.accessToken, session.tenantId), type, kv);
    const { recipients } = await reportSettings(kv);
    const sent = await sendReportEmail(c, rep, recipients, `gc-finance-manual-${type}-${Date.now()}`);
    await logRun(kv, { job: type, period: rep.period.key, trigger: 'manual', ok: sent.ok, id: (sent as any).id, error: (sent as any).error, to: recipients, subject: rep.subject });
    return c.json({ ...sent, subject: rep.subject, to: recipients }, sent.ok ? 200 : 502);
  } catch (e: any) {
    return c.json({ ok: false, error: e.message }, 500);
  }
});

app.post('/api/reports/email/settings', async (c) => {
  const { session } = await getSessionWithRefresh(c);
  if (!session?.accessToken || !session?.tenantId) return c.json({ error: 'Not authenticated' }, 401);
  const kv = c.env?.GOALS_KV;
  if (!kv) return c.json({ ok: false, error: 'GOALS_KV not configured' }, 503);
  const body: any = await c.req.json().catch(() => ({}));
  const cur = JSON.parse((await kv.get('report_settings')) || '{}');
  if (Array.isArray(body.recipients)) {
    const list = body.recipients.map((x: any) => String(x).trim()).filter((x: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x));
    if (list.length) cur.recipients = list.slice(0, 10);
  }
  if (typeof body.resendKey === 'string' && /^re_[A-Za-z0-9_]{10,}$/.test(body.resendKey.trim())) cur.resendKey = body.resendKey.trim();
  await kv.put('report_settings', JSON.stringify(cur));
  return c.json({ ok: true, recipients: cur.recipients || DEFAULT_RECIPIENTS, resendConfigured: !!(c.env?.RESEND_API_KEY || cur.resendKey) });
});

// Helper: serve a file out of the Pages asset bucket
async function serveAsset(c: any, pathname: string) {
  const url = new URL(c.req.url);
  url.pathname = pathname;
  url.search = '';
  return (c.env as any).ASSETS.fetch(new Request(url.toString()));
}

// v2.18.0 — Public marketing home page. No ledger data is rendered here.
// Visitors land on /, sign in with Xero, and are sent on to /app.
app.get('/', async (c) => serveAsset(c, '/home.html'));

// The dashboard itself. The page runs its own client-side session check and
// bounces back to / when there is no Xero session.
app.get('/app', async (c) => serveAsset(c, '/index.html'));

// Legacy deep link — the dashboard used to be served at /index.html
app.get('/index.html', async (c) => c.redirect('/app', 302));

// NOTE: the fallback for unmatched paths is registered as a catch-all at the
// very bottom of this file — it has to come after every other route.


// =============================================================================
// v2.17.0 — Monthly snapshots, SWOT, role-based reports, MoM evolution.
// All persistence is on Cloudflare KV (binding GOALS_KV); see services/{snapshots,swot,reports}.ts.
// =============================================================================

// ---- SNAPSHOTS ----
app.get('/api/snapshots', async (c) => {
  try {
    const from = c.req.query('from') || undefined;
    const to   = c.req.query('to')   || undefined;
    const rows = await listSnapshots(c.env.GOALS_KV, { from, to });
    return c.json({ snapshots: rows });
  } catch (e: any) { return c.json({ error: e.message }, 500); }
});

app.get('/api/snapshots/:period', async (c) => {
  try {
    const row = await getSnapshot(c.env.GOALS_KV, c.req.param('period'));
    if (!row) return c.json({ error: 'Not found' }, 404);
    return c.json(row);
  } catch (e: any) { return c.json({ error: e.message }, 500); }
});

app.post('/api/snapshots', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const body = await c.req.json();
    const row = await upsertSnapshot(c.env.GOALS_KV, body);
    await v17audit(c.env.GOALS_KV, 'snapshot.upsert', body.period, body);
    return c.json(row);
  } catch (e: any) { return c.json({ error: e.message }, 400); }
});

app.get('/api/mom', async (c) => {
  try {
    const metric = c.req.query('metric') || 'revenue_paid';
    const months = Number(c.req.query('months') || 12);
    const out = await momSeries(c.env.GOALS_KV, metric, months);
    return c.json(out);
  } catch (e: any) { return c.json({ error: e.message }, 400); }
});

// ---- SNAPSHOT CAPTURE (compute KPI bundle from Xero) ----
app.get('/api/snapshot/capture', async (c) => {
  try {
    const period = c.req.query('period') || (() => {
      const d = new Date(); d.setUTCDate(0);
      return d.toISOString().slice(0, 7);
    })();
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken || !session?.tenantId) {
      return c.json({ error: 'Xero session required to capture' }, 401);
    }
    const bundle: any = await captureBundle(period, session);
    try {
      const rawGoals = await c.env.GOALS_KV.get('goals');
      if (rawGoals) {
        const g = JSON.parse(rawGoals);
        bundle.goal_revenue_target = g?.revenue ?? null;
        bundle.goal_clients_target = g?.clients ?? null;
        bundle.goal_collection_pct = g?.collection ?? null;
      }
    } catch {}
    return c.json(bundle);
  } catch (e: any) { return c.json({ error: e.message }, 500); }
});

// ---- SWOT ----
app.get('/api/swot', async (c) => {
  try {
    const period          = c.req.query('period') || undefined;
    const tag             = c.req.query('tag')    || undefined;
    const includeArchived = c.req.query('include_archived') === '1';
    const entries = await listSwot(c.env.GOALS_KV, { period, tag, includeArchived });
    return c.json({ entries });
  } catch (e: any) { return c.json({ error: e.message }, 500); }
});

app.post('/api/swot', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const body = await c.req.json();
    const row = await createSwot(c.env.GOALS_KV, body);
    await v17audit(c.env.GOALS_KV, 'swot.create', String(row.id), body);
    return c.json(row, 201);
  } catch (e: any) { return c.json({ error: e.message }, 400); }
});

app.patch('/api/swot/:id', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken) return c.json({ error: 'Unauthorized' }, 401);
    const body = await c.req.json();
    const row = await updateSwot(c.env.GOALS_KV, Number(c.req.param('id')), body);
    return c.json(row);
  } catch (e: any) { return c.json({ error: e.message }, 400); }
});

app.delete('/api/swot/:id', async (c) => {
  try {
    const { session } = await getSessionWithRefresh(c);
    if (!session?.accessToken) return c.json({ error: 'Unauthorized' }, 401);
    await archiveSwot(c.env.GOALS_KV, Number(c.req.param('id')));
    return c.body(null, 204);
  } catch (e: any) { return c.json({ error: e.message }, 400); }
});

// ---- ROLE REPORTS ----
app.get('/api/reports/role/:role', async (c) => {
  try {
    const role = c.req.param('role');
    const bundle = await buildReport(c.env.GOALS_KV, role);
    return c.json(bundle);
  } catch (e: any) {
    return c.json({ error: e.message }, e.message?.includes('No view') ? 404 : 500);
  }
});


// ---------------------------------------------------------------------------
// v2.18.0 — Catch-all. Must stay the LAST route in this file.
// Unmatched paths previously threw "Context is not finalized" and returned a
// 500 — every /favicon.ico request did it. Try the static asset bucket first,
// then answer with a proper 404 (JSON for /api/*, a branded page otherwise).
// ---------------------------------------------------------------------------
const NOT_FOUND_PAGE =
  `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">` +
  `<meta name="viewport" content="width=device-width,initial-scale=1">` +
  `<meta name="robots" content="noindex"><title>Not found · Gershon.AI Finance</title></head>` +
  `<body style="margin:0;min-height:100vh;display:grid;place-items:center;` +
  `font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;` +
  `background:linear-gradient(160deg,#ffffff 0%,#fafafa 55%,#fff5f5 100%);color:#1d1d1f;text-align:center">` +
  `<div><p style="font-size:3.2rem;font-weight:800;margin:0;letter-spacing:-.03em;color:#FE1B04">404</p>` +
  `<p style="color:#6e6e73;margin:.4rem 0 1.5rem">That page doesn't exist.</p>` +
  `<a href="/" style="color:#FE1B04;font-weight:600;text-decoration:none">&larr; Back to home</a>` +
  `</div></body></html>`;

// Browsers ask for /favicon.ico unprompted; we ship an SVG mark.
app.get('/favicon.ico', async (c) => c.redirect('/favicon.svg', 301));

const STATIC_FILE = /\.(css|js|mjs|map|json|txt|xml|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|pdf|csv|webmanifest)$/i;

app.all('*', async (c) => {
  const pathname = new URL(c.req.url).pathname;

  // Real static files (fonts, images, extra scripts) still come from the
  // asset bucket. Everything else gets a 404 — note that Cloudflare Pages
  // answers unknown paths with a 200 + index.html SPA fallback, so we only
  // accept a non-HTML response here. Otherwise every typo'd URL would quietly
  // serve the dashboard shell.
  if (!pathname.startsWith('/api/') && STATIC_FILE.test(pathname)) {
    try {
      const assets = (c.env as any)?.ASSETS;
      if (assets) {
        const res = await assets.fetch(c.req.raw);
        const type = res?.headers?.get('content-type') || '';
        if (res && res.status === 200 && !type.includes('text/html')) return res;
      }
    } catch (e) { /* no asset bucket bound — fall through to the 404 below */ }
  }

  if (pathname.startsWith('/api/')) {
    return c.json({ error: 'Not found', path: pathname }, 404);
  }
  return c.html(NOT_FOUND_PAGE, 404);
});

export default app;
