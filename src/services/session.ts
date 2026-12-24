// v2.26.0 — server-signed sessions.
//
// A session is `v1.<payload>.<signature>`: base64url JSON plus an HMAC-SHA-256
// made with a key only the server holds. The browser keeps it and sends it back
// in X-Session-Token (or Authorization: Bearer). Anything unsigned, altered or
// past its expiry is refused. (Before this it was plain base64 JSON, so anyone
// could write their own.)
//
// Key: env SESSION_SECRET when set (32+ characters), otherwise 32 random bytes
// created once, at the first sign-in, and kept in GOALS_KV under SESSION_KEY_KV.
// No endpoint may ever return that key. Deleting it, or changing SESSION_SECRET,
// signs everybody out (within KEY_TTL_MS).

export const SESSION_KEY_KV = 'auth:session_key';
export const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // from sign-in; a token refresh does not extend it
const KEY_TTL_MS = 5 * 60 * 1000;      // how long an isolate trusts its copy of the KV key
const KEY_RECHECK_MS = 30 * 1000;      // floor between re-reads caused by bad signatures
const VERSION = 'v1';

export interface SessionData {
  accessToken?: string;
  refreshToken?: string;
  tenantId?: string;
  expiresAt?: number;        // Xero access token
  sessionExpiresAt?: number; // this sign-in
}

export interface SessionEnv { SESSION_SECRET?: string; GOALS_KV?: KVNamespace }

const enc = new TextEncoder();

function toB64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) throw new Error('not base64url');
  return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (ch) => ch.charCodeAt(0));
}

const keyCache = new WeakMap<object, { secret: string; at: number }>();

function envSecret(env: SessionEnv | undefined): string | null {
  const s = env?.SESSION_SECRET?.trim();
  if (!s) return null;
  // "your-..." is the placeholder printed in this public repo's old docs.
  if (s.length < 32 || /^your-/i.test(s)) { console.error('SESSION_SECRET ignored: placeholder or shorter than 32 characters'); return null; }
  return s;
}

// Throws when KV itself fails, so an outage is not mistaken for "no key yet".
async function kvSecret(kv: KVNamespace, maxAge: number): Promise<string | null> {
  const hit = keyCache.get(kv);
  if (hit && Date.now() - hit.at < maxAge) return hit.secret;
  const secret = await kv.get(SESSION_KEY_KV);
  if (secret) keyCache.set(kv, { secret, at: Date.now() }); else keyCache.delete(kv);
  return secret;
}

// KV has no create-if-absent. If two first sign-ins race, the last write wins:
// we adopt whatever reads back, and a session signed with a losing key simply
// stops verifying, so that person signs in once more.
async function signingSecret(env: SessionEnv | undefined): Promise<string> {
  const fromEnv = envSecret(env);
  if (fromEnv) return fromEnv;
  const kv = env?.GOALS_KV;
  if (!kv) throw new Error('Sign-in is not available: no session key storage configured');
  const existing = await kvSecret(kv, KEY_TTL_MS);
  if (existing) return existing;
  const mine = toB64url(crypto.getRandomValues(new Uint8Array(32)));
  await kv.put(SESSION_KEY_KV, mine);
  const secret = (await kv.get(SESSION_KEY_KV)) || mine;
  keyCache.set(kv, { secret, at: Date.now() });
  return secret;
}

const hmacKey = (secret: string) =>
  crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);

/** Signed token for this session. Keeps sessionExpiresAt when the session already has one. */
export async function signSession(env: SessionEnv | undefined, session: SessionData): Promise<string> {
  const data = { ...session, sessionExpiresAt: session.sessionExpiresAt ?? Date.now() + SESSION_MAX_AGE_MS };
  const body = `${VERSION}.${toB64url(enc.encode(JSON.stringify(data)))}`;
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(await signingSecret(env)), enc.encode(body));
  return `${body}.${toB64url(new Uint8Array(sig))}`;
}

/** The session, or null when the token is unsigned, altered, malformed or expired. Throws only if KV is down. */
export async function verifySession(env: SessionEnv | undefined, token: string | null | undefined): Promise<SessionData | null> {
  const parts = (token || '').split('.');
  if (parts.length !== 3 || parts[0] !== VERSION) return null;
  let sig: Uint8Array, payload: Uint8Array;
  try { payload = fromB64url(parts[1]); sig = fromB64url(parts[2]); } catch { return null; }
  const signed = enc.encode(`${parts[0]}.${parts[1]}`);
  // crypto.subtle.verify compares in constant time.
  const check = async (secret: string) => crypto.subtle.verify('HMAC', await hmacKey(secret), sig, signed);

  const fromEnv = envSecret(env);
  if (fromEnv) {
    if (!(await check(fromEnv))) return null;
  } else {
    const kv = env?.GOALS_KV;
    if (!kv) return null;
    const secret = await kvSecret(kv, KEY_TTL_MS);
    if (!secret) return null;
    if (!(await check(secret))) {
      // Our copy may predate a replaced key: look once more before refusing.
      const latest = await kvSecret(kv, KEY_RECHECK_MS);
      if (!latest || latest === secret || !(await check(latest))) return null;
    }
  }

  try {
    const s = JSON.parse(new TextDecoder().decode(payload)) as SessionData;
    if (!s?.accessToken || !s.tenantId) return null;
    if (typeof s.sessionExpiresAt !== 'number' || s.sessionExpiresAt <= Date.now()) return null;
    return s;
  } catch { return null; }
}
