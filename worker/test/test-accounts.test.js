// TEST_ACCOUNT_SUBS: the Worker's test accounts (the signed-in seed walk's) write no engine_log row and no ceiling_count counter, on every
// signed-in route, so test traffic stops spending D1's free daily writes. Only a VERIFIED Clerk sub named in the var is skipped; an unlisted
// sub, and any request with no verified sub, is written exactly as before. D1 is a real in-memory SQLite (makeSqliteDB), the upstreams are stubs.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import worker from "../src/index.js";
import { generateTestKeyPair, exportJwks, signTestJWT, makeSqliteDB } from "./helpers.js";

const ISSUER = "https://crisp-scorpion-5272.clerk.accounts.dev";
const JWKS_URL = ISSUER + "/.well-known/jwks.json";
const ENGINE_UPSTREAM = "https://fresh-diet-engine.fly.dev";
const ASK_UPSTREAM = "https://fresh-assistant-api.fly.dev";
const TEST_SUB = "user_test_account_1";
const OTHER_SUB = "user_ordinary_1";

function baseEnv(overrides = {}) {
  return {
    ALLOWED_ORIGINS: "https://insights.freshfoodrecs.com",
    ENGINE_UPSTREAM, ENGINE_TOKEN: "svc-secret-token", ASK_UPSTREAM, ASK_TOKEN: "svc-ask-token",
    CLERK_ISSUER: ISSUER, CLERK_JWKS_URL: JWKS_URL, DB: makeSqliteDB(), ...overrides,
  };
}

let keyPair, kid, jwksDoc;
beforeAll(async () => {
  keyPair = await generateTestKeyPair();
  kid = "test-accounts-kid";
  jwksDoc = await exportJwks(keyPair.publicKey, kid);
});
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async (input) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith(JWKS_URL)) return new Response(JSON.stringify(jwksDoc), { status: 200, headers: { "Content-Type": "application/json" } });
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

async function auth(sub) {
  const now = Math.floor(Date.now() / 1000);
  const token = await signTestJWT(keyPair.privateKey, kid, { iss: ISSUER, sub, exp: now + 3600, nbf: now - 10, iat: now - 10 });
  return { Authorization: `Bearer ${token}` };
}
const post = async (route, body, sub) => new Request("https://worker.example" + route, {
  method: "POST", headers: { "Content-Type": "application/json", ...(await auth(sub)) }, body: JSON.stringify(body),
});
const get = async (route, sub) => new Request("https://worker.example" + route, { headers: await auth(sub) });

const HASH = "a".repeat(64);
// Every signed-in route family that writes a row or a counter: engine (acct + address), dish summary and allergy check (recipe, per account),
// an import route counted by address alone, and the food, record and scan reads.
const ROUTES = {
  "engine simulate": sub => post("/api/engine/simulate", { changes: [] }, sub),
  "dish summary": sub => post("/api/recipe/dish/summary", { ids: [HASH], mine: [] }, sub),
  "allergy check": sub => post("/api/recipe/allergy-check", { lines: ["1 tbsp soy sauce"] }, sub),
  "recipe rate (address-keyed claim)": sub => post("/api/recipe/rate", { title: "x", ingredients: ["1 egg"] }, sub),
  "food attributes": sub => get("/api/food/fndds/51101000/attributes", sub),
  "scan": sub => get("/api/scan/012345678905", sub),
};
const writes = db => db.calls.filter(c => /^\s*(INSERT INTO|UPDATE|DELETE FROM)\s+(engine_log|ceiling_count)\b/i.test(c.sql));
const logRows = db => db.sqlite.prepare("SELECT COUNT(*) AS n FROM engine_log").get().n;
const counters = db => db.sqlite.prepare("SELECT COUNT(*) AS n FROM ceiling_count").get().n;

describe("TEST_ACCOUNT_SUBS", () => {
  for (const [name, make] of Object.entries(ROUTES)) {
    it(`${name}: a listed sub writes no engine_log row and no ceiling_count counter, and is answered as before`, async () => {
      const env = baseEnv({ TEST_ACCOUNT_SUBS: `user_nobody, ${TEST_SUB}` });
      const res = await worker.fetch(await make(TEST_SUB), env);
      expect(res.status).toBeLessThan(500);
      expect(res.status).not.toBe(401);
      expect(writes(env.DB)).toEqual([]);
      expect(logRows(env.DB)).toBe(0);
      expect(counters(env.DB)).toBe(0);
    });

    it(`${name}: an unlisted sub is written exactly as before (a row, a counter)`, async () => {
      const env = baseEnv({ TEST_ACCOUNT_SUBS: TEST_SUB });
      const res = await worker.fetch(await make(OTHER_SUB), env);
      expect(res.status).toBeLessThan(500);
      expect(res.status).not.toBe(401);
      expect(logRows(env.DB)).toBeGreaterThan(0);
      expect(counters(env.DB)).toBeGreaterThan(0);
    });

    it(`${name}: with the var unset every sub is written as before`, async () => {
      const env = baseEnv();
      await worker.fetch(await make(TEST_SUB), env);
      expect(logRows(env.DB)).toBeGreaterThan(0);
      expect(counters(env.DB)).toBeGreaterThan(0);
    });
  }

  it("a listed sub's call skips only its own writes: an ordinary account right after still gets its row and its counter, and the same ceiling", async () => {
    const env = baseEnv({ TEST_ACCOUNT_SUBS: TEST_SUB });
    await worker.fetch(await ROUTES["dish summary"](TEST_SUB), env);
    expect(logRows(env.DB)).toBe(0);
    await worker.fetch(await ROUTES["dish summary"](OTHER_SUB), env);
    expect(logRows(env.DB)).toBe(1);
    const row = env.DB.sqlite.prepare("SELECT path, status FROM engine_log").get();
    expect(row).toEqual({ path: "/recipe/dish/summary", status: 200 });
  });

  it("a sub that merely contains a listed one is not skipped (exact match, trimmed, comma-separated)", async () => {
    const env = baseEnv({ TEST_ACCOUNT_SUBS: " user_test_account_1 ,user_x" });
    await worker.fetch(await ROUTES["dish summary"](TEST_SUB + "_2"), env);
    expect(logRows(env.DB)).toBe(1);
    await worker.fetch(await ROUTES["dish summary"](TEST_SUB), env);
    expect(logRows(env.DB)).toBe(1);
  });

  it("an unverified request is never skipped: a forged sub in the body or headers does not reach the list", async () => {
    const env = baseEnv({ TEST_ACCOUNT_SUBS: TEST_SUB });
    const req = new Request("https://worker.example/api/recipe/dish/summary", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Account-Id": TEST_SUB, Authorization: "Bearer not-a-jwt" },
      body: JSON.stringify({ ids: [HASH], mine: [], account_id: TEST_SUB }),
    });
    expect((await worker.fetch(req, env)).status).toBe(401);
    expect(logRows(env.DB)).toBe(0);
    // a verified ordinary sub with the listed sub forged in the body still writes
    const forged = new Request("https://worker.example/api/recipe/dish/summary", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Account-Id": TEST_SUB, ...(await auth(OTHER_SUB)) },
      body: JSON.stringify({ ids: [HASH], mine: [], account_id: TEST_SUB }),
    });
    await worker.fetch(forged, env);
    expect(logRows(env.DB)).toBe(1);
  });
});
