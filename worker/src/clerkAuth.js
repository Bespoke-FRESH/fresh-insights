// Clerk JWT verification for the engine proxy (/api/engine/*).
//
// Deliberately hand-rolled on Web Crypto rather than a library (e.g. `jose`): RS256 + JWKS
// verification is directly supported by `crypto.subtle.importKey('jwk', ...)` — no PEM
// conversion, no ASN.1 handling — so the extra dependency would buy nothing here. Revisit if
// a later route needs EdDSA/ES256 or refresh-token handling, where a library earns its keep.
//
// Cache shape: an in-memory Map of kid -> JWK, refreshed on a TTL and, separately, refetched
// on a presented kid that is not in the cache (handles Clerk rotating its signing key without
// us shipping a redeploy). That unknown-kid refetch is itself throttled to once per short
// window: without a throttle, a caller sending tokens with random kids forces one outbound
// JWKS fetch per request — an amplification path against Clerk's endpoint and a latency hole
// for us. Within the window an unknown kid just fails immediately; the TTL-stale refresh above
// is unaffected by this throttle.

const DEFAULT_TTL_MS = 60 * 60 * 1000; // 1 hour
const DEFAULT_UNKNOWN_KID_REFETCH_WINDOW_MS = 60 * 1000; // 60s

export function createJwksCache(ttlMs = DEFAULT_TTL_MS, opts = {}) {
  const {
    clock = () => Date.now(), // injectable for tests; never mock global timers around crypto
    unknownKidRefetchWindowMs = DEFAULT_UNKNOWN_KID_REFETCH_WINDOW_MS,
    pinnedJwks = null, // parsed CLERK_JWKS_JSON, the fallback when the live fetch fails
    fallbackRetryMs = 5 * 60 * 1000, // on the pinned fallback, try the live JWKS again after this, not after the full TTL
    stepTimeoutMs = 4000, // the most one fetch or D1 step may take before it counts as failed
  } = opts;
  // fresh-insights#112: the last JWKS fetched live, kept outside the isolate (D1), so a failed live fetch falls back to keys at most one
  // scheduled refresh old (15 min) instead of only the hand-pinned set, which misses any key Clerk adds after the pin was written.
  let store = null; // { load(): Promise<jwks|null>, save(jwks): Promise<void> }
  let source = 'none'; // 'live' | 'last_good' | 'pinned' | 'none'
  let savedKids = '';
  let lastAttemptAt = -Infinity; // when a refresh last started, live or not: bounds the unknown-kid refetch even on the fallback
  let keys = new Map();
  let fetchedAt = 0;
  // fresh-insights 2026-12-12: no refresh promise is shared between requests. A Worker request may not wait on I/O another
  // request (or the scheduled refresh) started; a shared, never-settling refresh left every signed-in route answering 503
  // jwks_unavailable with /health stuck at source 'live', no kids, fetched_at null. Each call refreshes on its own, and every
  // network or D1 step is bounded by stepTimeoutMs, so a hang becomes the fallback instead of a stuck isolate.
  let onFallback = false; // the keys in hand are the pinned ones, because the live fetch failed

  const bounded = (p, what) => {
    let t;
    return Promise.race([p, new Promise((_, reject) => { t = setTimeout(() => reject(new Error(`${what}_timeout`)), stepTimeoutMs); })]).finally(() => clearTimeout(t));
  };

  async function refresh(jwksUrl, fetchImpl) {
    lastAttemptAt = clock();
    await (async () => {
      let data;
      try {
        // A plain fetch with no headers started failing from the Worker on 2026-11-26 (every
        // signed-in route answered 503 jwks_unavailable). Send the headers a well-behaved client sends.
        const res = await bounded(fetchImpl(jwksUrl, { headers: { accept: "application/json", "user-agent": "fresh-insights-worker/1 (+jwks)" } }), "jwks_fetch");
        if (!res.ok) throw new Error(`jwks_fetch_failed_${res.status}`);
        data = await bounded(res.json(), "jwks_json");
        source = 'live';
        const kids = (Array.isArray(data.keys) ? data.keys : []).map((k) => k && k.kid).filter(Boolean).sort().join(',');
        if (store && kids && kids !== savedKids) {
          // savedKids moves only after the write lands, so a failed save is retried on the next refresh (Codex on #114)
          try { await bounded(store.save({ keys: data.keys }), "jwks_save"); savedKids = kids; } catch (e) { console.error('jwks_save_error', String(e && e.message || e)); }
        }
      } catch (err) {
        // Pinned fallback: the instance's public signing keys, set as CLERK_JWKS_JSON. Public keys only;
        // used when the live fetch fails, so sign-in keeps working through a JWKS outage. A rotated key
        // that is not pinned still fails (unknown kid), which is the safe direction.
        console.error("jwks_fetch_error", String(err && err.message || err));
        let lastGood = null;
        if (store) {
          try { lastGood = await bounded(store.load(), "jwks_load"); } catch (e) { console.error('jwks_load_error', String(e && e.message || e)); }
        }
        const merged = [...(lastGood && Array.isArray(lastGood.keys) ? lastGood.keys : []), ...(pinnedJwks && Array.isArray(pinnedJwks.keys) ? pinnedJwks.keys : [])];
        if (!merged.length) throw err;
        data = { keys: merged };
        source = lastGood && Array.isArray(lastGood.keys) && lastGood.keys.length ? 'last_good' : 'pinned';
        onFallback = true;
      }
      if (source === 'live') onFallback = false;
      const next = new Map();
      for (const jwk of Array.isArray(data.keys) ? data.keys : []) {
        if (jwk && jwk.kid) next.set(jwk.kid, jwk);
      }
      keys = next;
      // On the fallback, count the keys as stale again after fallbackRetryMs, so a recovered endpoint is retried soon.
      fetchedAt = onFallback ? clock() - ttlMs + fallbackRetryMs : clock();
    })();
  }

  return {
    async getKey(kid, jwksUrl, fetchImpl = fetch) {
      const stale = clock() - fetchedAt > ttlMs;
      if (keys.size === 0 || stale) {
        await refresh(jwksUrl, fetchImpl);
      }
      if (!keys.has(kid) && clock() - fetchedAt > unknownKidRefetchWindowMs && clock() - lastAttemptAt > unknownKidRefetchWindowMs) {
        // Unknown kid and our data isn't fresh-fresh: could be rotation. Refetch once, then
        // give up — never loop. If we *just* refreshed, skip straight to giving up instead —
        // the kid genuinely isn't ours, and refetching again this soon would only be free
        // amplification for whoever is sending it.
        await refresh(jwksUrl, fetchImpl);
      }
      const found = keys.get(kid) || null;
      // On the pinned fallback a kid we don't hold is not proof the token is bad (the live keys may have
      // rotated): answer "unavailable" (503, try later), never "unauthorized".
      if (!found && onFallback) throw new Error("jwks_unavailable_pinned_miss");
      return found;
    },
    /** Where the keys in hand came from and their ids (public), for /health. */
    state: () => ({ source, kids: [...keys.keys()].sort(), fetched_at: fetchedAt ? new Date(fetchedAt).toISOString() : null }),
    /** The out-of-isolate copy of the last live JWKS (set once per isolate from the Worker's env). */
    useStore(s) { if (!store && s) store = s; },
    /** Fetch the live JWKS now (the scheduled refresh); saves it when its key ids changed. */
    async refreshNow(jwksUrl, fetchImpl = fetch) { await refresh(jwksUrl, fetchImpl); return { source, kids: [...keys.keys()].sort() }; },
    // test/debug only
    _size: () => keys.size,
  };
}

function base64UrlToBytes(str) {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/");
  const pad = padded.length % 4 === 0 ? "" : "=".repeat(4 - (padded.length % 4));
  const bin = atob(padded + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function base64UrlToString(str) {
  return new TextDecoder().decode(base64UrlToBytes(str));
}

async function importVerifyKey(jwk) {
  return crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );
}

/**
 * Verify a Clerk session JWT (RS256) against the instance JWKS.
 *
 * @param {string} token - the raw JWT (no "Bearer " prefix)
 * @param {object} opts
 * @param {string} opts.issuer - expected `iss` claim
 * @param {string} opts.jwksUrl
 * @param {ReturnType<typeof createJwksCache>} opts.jwksCache
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {number} [opts.now] - ms epoch, for tests
 * @returns {Promise<{ok: true, sub: string, claims: object} | {ok: false, reason: string}>}
 */
export async function verifyClerkJWT(token, opts) {
  const { issuer, jwksUrl, jwksCache, fetchImpl = fetch, now = Date.now() } = opts;

  if (typeof token !== "string" || !token) return { ok: false, reason: "missing_token" };
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed" };
  const [headerB64, payloadB64, sigB64] = parts;

  let header, payload;
  try {
    header = JSON.parse(base64UrlToString(headerB64));
    payload = JSON.parse(base64UrlToString(payloadB64));
  } catch {
    return { ok: false, reason: "malformed" };
  }

  if (header.alg !== "RS256") return { ok: false, reason: "unsupported_alg" };
  if (!header.kid) return { ok: false, reason: "no_kid" };

  let jwk;
  try {
    jwk = await jwksCache.getKey(header.kid, jwksUrl, fetchImpl);
  } catch {
    return { ok: false, reason: "jwks_unavailable" };
  }
  if (!jwk) return { ok: false, reason: "unknown_kid" };
  if (jwk.kty !== "RSA") return { ok: false, reason: "bad_key" };

  let key;
  try {
    key = await importVerifyKey(jwk);
  } catch {
    return { ok: false, reason: "bad_key" };
  }

  let valid = false;
  try {
    valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      base64UrlToBytes(sigB64),
      new TextEncoder().encode(`${headerB64}.${payloadB64}`)
    );
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: "bad_signature" };

  const nowSec = Math.floor(now / 1000);
  if (typeof payload.exp !== "number" || nowSec >= payload.exp) return { ok: false, reason: "expired" };
  if (typeof payload.nbf === "number" && nowSec < payload.nbf) return { ok: false, reason: "not_yet_valid" };
  if (payload.iss !== issuer) return { ok: false, reason: "bad_issuer" };
  if (typeof payload.sub !== "string" || !payload.sub) return { ok: false, reason: "no_sub" };

  return { ok: true, sub: payload.sub, claims: payload };
}
