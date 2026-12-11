import { describe, it, expect, beforeAll } from "vitest";
import { createJwksCache, verifyClerkJWT } from "../src/clerkAuth.js";
import { generateTestKeyPair, exportJwks, signTestJWT, makeFakeJwksFetch } from "./helpers.js";

const ISSUER = "https://crisp-scorpion-5272.clerk.accounts.dev";
const JWKS_URL = ISSUER + "/.well-known/jwks.json";
const KID = "test-kid-1";

describe("verifyClerkJWT", () => {
  let keyPair, jwks, nowSec;

  beforeAll(async () => {
    keyPair = await generateTestKeyPair();
    jwks = await exportJwks(keyPair.publicKey, KID);
    nowSec = Math.floor(Date.now() / 1000);
  });

  function baseClaims(overrides = {}) {
    return {
      iss: ISSUER,
      sub: "user_abc123",
      exp: nowSec + 3600,
      nbf: nowSec - 10,
      iat: nowSec - 10,
      ...overrides,
    };
  }

  it("accepts a validly signed, unexpired token from the right issuer", async () => {
    const token = await signTestJWT(keyPair.privateKey, KID, baseClaims());
    const fetchImpl = makeFakeJwksFetch(jwks);
    const cache = createJwksCache();

    const result = await verifyClerkJWT(token, {
      issuer: ISSUER,
      jwksUrl: JWKS_URL,
      jwksCache: cache,
      fetchImpl,
    });

    expect(result.ok).toBe(true);
    expect(result.sub).toBe("user_abc123");
    expect(fetchImpl.calls).toBe(1);
  });

  it("caches the JWKS across calls instead of refetching every time", async () => {
    const token1 = await signTestJWT(keyPair.privateKey, KID, baseClaims());
    const token2 = await signTestJWT(keyPair.privateKey, KID, baseClaims({ sub: "user_other" }));
    const fetchImpl = makeFakeJwksFetch(jwks);
    const cache = createJwksCache();

    await verifyClerkJWT(token1, { issuer: ISSUER, jwksUrl: JWKS_URL, jwksCache: cache, fetchImpl });
    const second = await verifyClerkJWT(token2, { issuer: ISSUER, jwksUrl: JWKS_URL, jwksCache: cache, fetchImpl });

    expect(second.ok).toBe(true);
    expect(fetchImpl.calls).toBe(1); // second call was a cache hit
  });

  it("rejects an expired token", async () => {
    const token = await signTestJWT(keyPair.privateKey, KID, baseClaims({ exp: nowSec - 60 }));
    const cache = createJwksCache();
    const result = await verifyClerkJWT(token, {
      issuer: ISSUER, jwksUrl: JWKS_URL, jwksCache: cache, fetchImpl: makeFakeJwksFetch(jwks),
    });
    expect(result).toEqual({ ok: false, reason: "expired" });
  });

  it("rejects a token not yet valid (nbf in the future)", async () => {
    const token = await signTestJWT(keyPair.privateKey, KID, baseClaims({ nbf: nowSec + 600 }));
    const cache = createJwksCache();
    const result = await verifyClerkJWT(token, {
      issuer: ISSUER, jwksUrl: JWKS_URL, jwksCache: cache, fetchImpl: makeFakeJwksFetch(jwks),
    });
    expect(result).toEqual({ ok: false, reason: "not_yet_valid" });
  });

  it("rejects the wrong issuer", async () => {
    const token = await signTestJWT(keyPair.privateKey, KID, baseClaims({ iss: "https://evil.example" }));
    const cache = createJwksCache();
    const result = await verifyClerkJWT(token, {
      issuer: ISSUER, jwksUrl: JWKS_URL, jwksCache: cache, fetchImpl: makeFakeJwksFetch(jwks),
    });
    expect(result).toEqual({ ok: false, reason: "bad_issuer" });
  });

  it("does not refetch an unknown kid within the throttle window right after a refresh", async () => {
    const token = await signTestJWT(keyPair.privateKey, "some-other-kid", baseClaims());
    let t = 1_000_000;
    const cache = createJwksCache(undefined, { clock: () => t });
    const fetchImpl = makeFakeJwksFetch(jwks); // jwks only has KID, never "some-other-kid"

    // First call is a cold cache: it fetches once, learns the JWKS genuinely doesn't have
    // this kid, and — since that fetch was just now — must not spend a second one chasing it.
    const result = await verifyClerkJWT(token, {
      issuer: ISSUER, jwksUrl: JWKS_URL, jwksCache: cache, fetchImpl,
    });

    expect(result).toEqual({ ok: false, reason: "unknown_kid" });
    expect(fetchImpl.calls).toBe(1); // throttled: no wasted second fetch this soon after one

    // Still within the window a little later: same result, still no extra fetch.
    t += 5_000;
    const second = await verifyClerkJWT(token, {
      issuer: ISSUER, jwksUrl: JWKS_URL, jwksCache: cache, fetchImpl,
    });
    expect(second).toEqual({ ok: false, reason: "unknown_kid" });
    expect(fetchImpl.calls).toBe(1);
  });

  it("refetches an unknown kid once the throttle window has elapsed, picking up a rotated key", async () => {
    const newKeyPair = await generateTestKeyPair();
    const newKid = "rotated-kid";
    const token = await signTestJWT(newKeyPair.privateKey, newKid, baseClaims());

    // Cache starts warm with only the old key (simulating a cache populated before rotation).
    let t = 1_000_000;
    const cache = createJwksCache(undefined, { clock: () => t });
    const staleFetch = makeFakeJwksFetch(jwks);
    await cache.getKey(KID, JWKS_URL, staleFetch); // warm the cache with the old key only

    // Past the throttle window: the fake fetch now serves the *new* JWKS document, so the
    // unknown-kid refetch should find it.
    t += 61_000;
    const rotatedJwks = await exportJwks(newKeyPair.publicKey, newKid);
    const rotatedFetch = makeFakeJwksFetch(rotatedJwks);

    const result = await verifyClerkJWT(token, {
      issuer: ISSUER, jwksUrl: JWKS_URL, jwksCache: cache, fetchImpl: rotatedFetch,
    });

    expect(result.ok).toBe(true);
    expect(rotatedFetch.calls).toBe(1); // the one throttle-window-elapsed refetch
  });

  it("rejects a JWK whose kty is not RSA before ever attempting to import it", async () => {
    const weirdJwks = { keys: [{ kid: KID, kty: "EC", crv: "P-256", x: "abc", y: "def" }] };
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    // Header/payload are well-formed; the signature is garbage, but the kty check must reject
    // before signature verification is ever attempted.
    const token = `${enc({ alg: "RS256", typ: "JWT", kid: KID })}.${enc(baseClaims())}.deadbeef`;
    const cache = createJwksCache();
    const result = await verifyClerkJWT(token, {
      issuer: ISSUER, jwksUrl: JWKS_URL, jwksCache: cache, fetchImpl: makeFakeJwksFetch(weirdJwks),
    });
    expect(result).toEqual({ ok: false, reason: "bad_key" });
  });

  it("rejects a tampered signature", async () => {
    const token = await signTestJWT(keyPair.privateKey, KID, baseClaims());
    const [h, p, s] = token.split(".");
    // Flip the payload without re-signing.
    const tamperedPayload = Buffer.from(JSON.stringify(baseClaims({ sub: "user_hacked" })))
      .toString("base64url");
    const tampered = `${h}.${tamperedPayload}.${s}`;

    const cache = createJwksCache();
    const result = await verifyClerkJWT(tampered, {
      issuer: ISSUER, jwksUrl: JWKS_URL, jwksCache: cache, fetchImpl: makeFakeJwksFetch(jwks),
    });
    expect(result).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("rejects a malformed token", async () => {
    const cache = createJwksCache();
    const result = await verifyClerkJWT("not.a.jwt.at.all", {
      issuer: ISSUER, jwksUrl: JWKS_URL, jwksCache: cache, fetchImpl: makeFakeJwksFetch(jwks),
    });
    expect(result).toEqual({ ok: false, reason: "malformed" });
  });

  it("rejects an unsupported alg", async () => {
    const header = { alg: "none", typ: "JWT", kid: KID };
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const token = `${enc(header)}.${enc(baseClaims())}.`;
    const cache = createJwksCache();
    const result = await verifyClerkJWT(token, {
      issuer: ISSUER, jwksUrl: JWKS_URL, jwksCache: cache, fetchImpl: makeFakeJwksFetch(jwks),
    });
    expect(result).toEqual({ ok: false, reason: "unsupported_alg" });
  });

  it("propagates a JWKS fetch failure as a clean rejection, not a throw", async () => {
    const token = await signTestJWT(keyPair.privateKey, KID, baseClaims());
    const cache = createJwksCache();
    const result = await verifyClerkJWT(token, {
      issuer: ISSUER, jwksUrl: JWKS_URL, jwksCache: cache, fetchImpl: makeFakeJwksFetch(jwks, { fail: true }),
    });
    expect(result).toEqual({ ok: false, reason: "jwks_unavailable" });
  });
});

describe("pinned JWKS fallback (2026-11-26 outage)", () => {
  it("uses the pinned keys when the live fetch fails, and still refuses an unknown kid", async () => {
    const { createJwksCache } = await import("../src/clerkAuth.js");
    const pinned = { keys: [{ kid: "pinned-kid", kty: "RSA", n: "AQAB", e: "AQAB" }] };
    const failing = async () => { throw new Error("network down"); };
    const cache = createJwksCache(undefined, { pinnedJwks: pinned });
    const k = await cache.getKey("pinned-kid", "https://example.invalid/jwks", failing);
    expect(k && k.kid).toBe("pinned-kid");
    await expect(cache.getKey("other-kid", "https://example.invalid/jwks", failing)).rejects.toThrow();
  });
  it("without pinned keys a failed fetch still throws (jwks_unavailable upstream)", async () => {
    const { createJwksCache } = await import("../src/clerkAuth.js");
    const cache = createJwksCache();
    await expect(cache.getKey("k", "https://example.invalid/jwks", async () => ({ ok: false, status: 403 }))).rejects.toThrow();
  });
});

describe("pinned fallback retries the live JWKS soon (Codex on #105)", () => {
  it("refetches live after fallbackRetryMs, not the full TTL", async () => {
    const { createJwksCache } = await import("../src/clerkAuth.js");
    let now = 1_000_000; let calls = 0; let live = false;
    const pinned = { keys: [{ kid: "k1", kty: "RSA", n: "AQAB", e: "AQAB" }] };
    const fetchImpl = async () => { calls++; if (!live) throw new Error("down"); return { ok: true, json: async () => ({ keys: [{ kid: "k1", kty: "RSA", n: "AQAB", e: "AQAB" }] }) }; };
    const cache = createJwksCache(60 * 60 * 1000, { pinnedJwks: pinned, clock: () => now, fallbackRetryMs: 5 * 60 * 1000 });
    await cache.getKey("k1", "u", fetchImpl); expect(calls).toBe(1);
    now += 60 * 1000; await cache.getKey("k1", "u", fetchImpl); expect(calls).toBe(1);
    live = true; now += 5 * 60 * 1000; await cache.getKey("k1", "u", fetchImpl); expect(calls).toBe(2);
    now += 10 * 60 * 1000; await cache.getKey("k1", "u", fetchImpl); expect(calls).toBe(2);
  });
});

describe("last good JWKS kept outside the isolate (fresh-insights#112, 2026-12-11 outage)", () => {
  const key = (kid) => ({ kid, kty: "RSA", n: "AQAB", e: "AQAB" });
  const memStore = () => { let body = null; let saves = 0; return { load: async () => body, save: async (j) => { saves++; body = j; }, saves: () => saves }; };
  it("a live fetch saves the keys once per change of key ids", async () => {
    const { createJwksCache } = await import("../src/clerkAuth.js");
    let now = 1_000_000; let keys = [key("old")];
    const fetchImpl = async () => ({ ok: true, json: async () => ({ keys }) });
    const store = memStore();
    const cache = createJwksCache(60 * 1000, { pinnedJwks: { keys: [key("old")] }, clock: () => now });
    cache.useStore(store);
    await cache.refreshNow("u", fetchImpl); expect(store.saves()).toBe(1);
    now += 2 * 60 * 1000; await cache.refreshNow("u", fetchImpl); expect(store.saves()).toBe(1);
    keys = [key("old"), key("new")]; now += 2 * 60 * 1000; await cache.refreshNow("u", fetchImpl); expect(store.saves()).toBe(2);
    expect(cache.state().source).toBe("live");
  });
  it("a new isolate whose live fetch fails verifies a key held only in the saved copy, not in the pin", async () => {
    const { createJwksCache } = await import("../src/clerkAuth.js");
    const store = memStore(); await store.save({ keys: [key("old"), key("new")] });
    const failing = async () => { throw new Error("jwks_fetch_failed_403"); };
    const cache = createJwksCache(undefined, { pinnedJwks: { keys: [key("old")] } });
    cache.useStore(store);
    const k = await cache.getKey("new", "u", failing);
    expect(k && k.kid).toBe("new");
    expect(cache.state()).toMatchObject({ source: "last_good", kids: ["new", "old"] });
    await expect(cache.getKey("never-published", "u", failing)).rejects.toThrow();
  });
  it("with no saved copy the pin is still the fallback, and a failing store never breaks sign-in", async () => {
    const { createJwksCache } = await import("../src/clerkAuth.js");
    const failing = async () => { throw new Error("down"); };
    const cache = createJwksCache(undefined, { pinnedJwks: { keys: [key("old")] } });
    cache.useStore({ load: async () => { throw new Error("d1 down"); }, save: async () => {} });
    const k = await cache.getKey("old", "u", failing);
    expect(k && k.kid).toBe("old");
    expect(cache.state().source).toBe("pinned");
  });
});

describe("review fixes on #114", () => {
  const key = (kid) => ({ kid, kty: "RSA", n: "AQAB", e: "AQAB" });
  it("a failed save is retried on the next live refresh", async () => {
    const { createJwksCache } = await import("../src/clerkAuth.js");
    let now = 1_000_000; let fail = true; let body = null;
    const store = { load: async () => body, save: async (j) => { if (fail) throw new Error("d1 down"); body = j; } };
    const fetchImpl = async () => ({ ok: true, json: async () => ({ keys: [key("a"), key("b")] }) });
    const cache = createJwksCache(60 * 1000, { clock: () => now });
    cache.useStore(store);
    await cache.refreshNow("u", fetchImpl); expect(body).toBe(null);
    fail = false; now += 2 * 60 * 1000; await cache.refreshNow("u", fetchImpl);
    expect(body && body.keys.map((k) => k.kid)).toEqual(["a", "b"]);
  });
  it("on the fallback, repeated unknown kids make at most one outbound fetch per window", async () => {
    const { createJwksCache } = await import("../src/clerkAuth.js");
    let now = 1_000_000; let calls = 0;
    const failing = async () => { calls++; throw new Error("down"); };
    const cache = createJwksCache(60 * 60 * 1000, { pinnedJwks: { keys: [key("p")] }, clock: () => now });
    for (const kid of ["x1", "x2", "x3"]) await expect(cache.getKey(kid, "u", failing)).rejects.toThrow();
    expect(calls).toBe(1);
    now += 61 * 1000; await expect(cache.getKey("x4", "u", failing)).rejects.toThrow();
    expect(calls).toBe(2);
  });
});
