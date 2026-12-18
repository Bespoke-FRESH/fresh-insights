// POST /api/recipe/report (fresh-assistant-api docs/api/recipe_report_contract.md, PR #521; fresh_app D-2026-12-18-2): "Report a problem with this recipe".
// Forwarded as the recipe routes are, with its own per-account ceiling, a 4 KB body cap, the verified account in X-Account-Id (the upstream's daily count is
// keyed on it) and the app's x-app-version passed on when it is a short version string. Same harness as seen-in-video.test.js.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import worker, {
  RECIPE_REPORT_PER_HOUR, RECIPE_REPORT_PER_HOUR_DEV, RECIPE_REPORT_BODY_BYTES, RECIPE_REPORT_UPSTREAM_TIMEOUT_MS,
} from "../src/index.js";
import { generateTestKeyPair, exportJwks, signTestJWT, makeSqliteDB } from "./helpers.js";

const ISSUER = "https://crisp-scorpion-5272.clerk.accounts.dev";
const JWKS_URL = ISSUER + "/.well-known/jwks.json";
const ASK_UPSTREAM = "https://fresh-assistant-api.fly.dev";
const ENGINE_UPSTREAM = "https://fresh-diet-engine.fly.dev";
const ASK_TOKEN = "svc-ask-token";
const SUB = "user_test_report";
const ROUTE = "/api/recipe/report", LABEL = "/recipe/report";
const BODY = JSON.stringify({ recipe: { catalog_id: "gen:pan-seared-steak-with-mashed-potatoes-and-side-salad" }, reason: "other", note: "the photo is a different dish" });

function baseEnv(overrides = {}) {
  return { ALLOWED_ORIGINS: "https://insights.freshfoodrecs.com", ASK_UPSTREAM, ASK_TOKEN, ENGINE_UPSTREAM, ENGINE_TOKEN: "engine-token", CLERK_ISSUER: ISSUER, CLERK_JWKS_URL: JWKS_URL, DB: makeSqliteDB(), ...overrides };
}

let keyPair, kid, jwksDoc, upstreamCalls, upstreamStatus, upstreamBody;
beforeAll(async () => {
  keyPair = await generateTestKeyPair();
  kid = "report-test-kid";
  jwksDoc = await exportJwks(keyPair.publicKey, kid);
});
beforeEach(() => {
  upstreamCalls = [];
  upstreamStatus = 200;
  upstreamBody = JSON.stringify({ ok: true });
  vi.stubGlobal("fetch", vi.fn(async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith(JWKS_URL)) return new Response(JSON.stringify(jwksDoc), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url.startsWith(ASK_UPSTREAM)) {
      upstreamCalls.push({ url, init });
      return new Response(upstreamBody, { status: upstreamStatus, headers: { "Content-Type": "application/json" } });
    }
    if (url.startsWith(ENGINE_UPSTREAM)) return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    throw new Error("unexpected fetch in test: " + url);
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

async function validToken(claims = {}) {
  const now = Math.floor(Date.now() / 1000);
  return signTestJWT(keyPair.privateKey, kid, { iss: ISSUER, sub: SUB, exp: now + 3600, nbf: now - 10, iat: now - 10, ...claims });
}
const post = (route, body, headers = {}) => {
  const bytes = new TextEncoder().encode(body);
  return new Request("https://worker.example" + route, { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": String(bytes.byteLength), ...headers }, body: bytes });
};
const auth = async (claims) => ({ Authorization: `Bearer ${await validToken(claims)}` });
const rows = db => db.sqlite.prepare("SELECT path, status FROM engine_log ORDER BY id").all();
async function hashOf(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 24);
}
const day = () => new Date().toISOString().slice(0, 10);
const acctOf = sub => hashOf("acct:" + sub + "|" + day());
const callerIp = () => hashOf("0.0.0.0|" + day());
async function seed(db, path, n, { sub = SUB, ip } = {}) {
  const ins = db.sqlite.prepare("INSERT INTO engine_log (path, ip_hash, status, acct_hash, created_at) VALUES (?, ?, 200, ?, datetime('now'))");
  const address = ip ?? await callerIp();
  const key = await acctOf(sub);
  for (let i = 0; i < n; i++) ins.run(path, address, key);
}

describe("/api/recipe/report", () => {
  it("is 401 without a bearer or with a wrong one, and calls nothing upstream", async () => {
    const env = baseEnv();
    expect((await worker.fetch(post(ROUTE, BODY), env)).status).toBe(401);
    expect((await worker.fetch(post(ROUTE, BODY, { Authorization: "Bearer nope" }), env)).status).toBe(401);
    expect(upstreamCalls.length).toBe(0);
    expect(rows(env.DB)).toEqual([]);
  });

  it("forwards to the same path with the service bearer, the verified account in X-Account-Id and the app version, and logs its own label", async () => {
    const env = baseEnv();
    const res = await worker.fetch(post(ROUTE, BODY, { ...(await auth()), "x-app-version": "1.2.0" }), env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(upstreamCalls[0].url).toBe(ASK_UPSTREAM + ROUTE);
    expect(upstreamCalls[0].init.headers.get("Authorization")).toBe(`Bearer ${ASK_TOKEN}`);
    expect(upstreamCalls[0].init.headers.get("X-Account-Id")).toBe(SUB);
    expect(upstreamCalls[0].init.headers.get("x-app-version")).toBe("1.2.0");
    expect(upstreamCalls[0].init.headers.get("X-User-Token")).toBeNull();
    expect(rows(env.DB)).toEqual([{ path: LABEL, status: 200 }]);
    expect(RECIPE_REPORT_UPSTREAM_TIMEOUT_MS).toBe(15000);
  });

  it("drops an x-app-version that is not a short version string", async () => {
    for (const v of ["1.2.0; drop table", "x".repeat(40), ""]) {
      upstreamCalls = [];
      await worker.fetch(post(ROUTE, BODY, { ...(await auth()), "x-app-version": v }), baseEnv());
      expect(upstreamCalls[0].init.headers.get("x-app-version")).toBeNull();
    }
  });

  it("passes the upstream's status and body through (400, 429, 503)", async () => {
    for (const [status, body] of [[400, { error: "reason must be one of ...", code: "bad_request" }], [429, { error: "that is all the reports for today", code: "daily_limit" }], [503, { error: "reports are not being kept right now; try again later", code: "not_ready" }]]) {
      upstreamStatus = status; upstreamBody = JSON.stringify(body);
      const res = await worker.fetch(post(ROUTE, BODY, await auth()), baseEnv());
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual(body);
    }
  });

  it("refuses a body over the 4 KB cap with a 413 before claiming a slot or forwarding", async () => {
    const env = baseEnv();
    const over = JSON.stringify({ recipe: { catalog_id: "gen:x" }, reason: "other", note: "x".repeat(RECIPE_REPORT_BODY_BYTES) });
    const res = await worker.fetch(post(ROUTE, over, await auth()), env);
    expect(res.status).toBe(413);
    expect(upstreamCalls.length).toBe(0);
    expect(rows(env.DB)).toEqual([]);
  });

  it("has its own per-account ceiling (20 an hour, 100 for a listed tester)", async () => {
    expect(RECIPE_REPORT_PER_HOUR).toBe(20);
    expect(RECIPE_REPORT_PER_HOUR_DEV).toBe(100);
    const env = baseEnv();
    await seed(env.DB, LABEL, RECIPE_REPORT_PER_HOUR);
    const res = await worker.fetch(post(ROUTE, BODY, await auth()), env);
    expect(res.status).toBe(429);
    expect(upstreamCalls.length).toBe(0);
    const dev = baseEnv({ ASK_DEV_SUBS: SUB });
    await seed(dev.DB, LABEL, RECIPE_REPORT_PER_HOUR);
    expect((await worker.fetch(post(ROUTE, BODY, await auth()), dev)).status).toBe(200);
  });

  it("allows x-app-version in a preflight and does not forward a neighbouring path", async () => {
    const res = await worker.fetch(new Request("https://worker.example" + ROUTE, { method: "OPTIONS", headers: { Origin: "https://insights.freshfoodrecs.com", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "x-app-version" } }), baseEnv());
    expect(res.status).toBeLessThan(300);
    expect((res.headers.get("Access-Control-Allow-Headers") || "").toLowerCase()).toContain("x-app-version");
    for (const route of ["/api/recipe/reports", "/api/recipe/report/x"]) {
      expect((await worker.fetch(post(route, "{}", await auth()), baseEnv())).status).toBe(404);
    }
  });
});
