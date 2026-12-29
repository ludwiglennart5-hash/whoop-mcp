import { reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { tokenStore } from "../src/config";
import { FakeWhoop, OWNER } from "./fake-whoop";
import { env } from "./helpers";

let whoop: FakeWhoop;
beforeEach(async () => {
  await reset();
  whoop = new FakeWhoop().install();
});

async function store(expiresIn = 3_600_000) {
  const grant = whoop.grant();
  const tokens = {
    accessToken: grant.access,
    refreshToken: grant.refresh,
    expiresAt: Date.now() + expiresIn
  };
  expect(await tokenStore(env).storeTokens(OWNER, tokens)).toBe(true);
  return tokens;
}

function rawStorage(): Promise<string> {
  return runInDurableObject(tokenStore(env), (_, state) =>
    [...state.storage.kv.list()]
      .map(([key, value]) => {
        const { data } = value as { data?: ArrayBuffer };
        return key + (data ? new TextDecoder().decode(data) : JSON.stringify(value));
      })
      .join()
  );
}

describe("token store", () => {
  it("refreshes once for two calls with an expired token", async () => {
    await store(0);
    whoop.holdRefresh = scheduler.wait(50); // Long enough for both calls to be waiting.
    const results = await Promise.all([
      tokenStore(env).getAccessToken(),
      tokenStore(env).getAccessToken()
    ]);
    expect(whoop.refreshes).toBe(1);
    expect(results).toEqual([
      { ok: true, token: "access-2" },
      { ok: true, token: "access-2" }
    ]);
  });

  it("refreshes once when WHOOP rejects the same token twice", async () => {
    const { accessToken } = await store();
    await tokenStore(env).getAccessToken(accessToken);
    expect(await tokenStore(env).getAccessToken(accessToken)).toEqual({ ok: true, token: "access-2" });
    expect(whoop.refreshes).toBe(1);
  });

  it("encrypts what it stores", async () => {
    await store();
    const raw = await rawStorage();
    expect(raw).toContain("tokens");
    expect(raw).not.toMatch(/access-1|refresh-1/);
  });

  it("refuses to store anyone else's tokens", async () => {
    const stored = await tokenStore(env).storeTokens(2002, {
      accessToken: "a",
      refreshToken: "r",
      expiresAt: Date.now() + 3_600_000
    });
    expect(stored).toBe(false);
    expect(await rawStorage()).toBe("");
  });

  it("deletes tokens WHOOP says are dead", async () => {
    await store(0);
    whoop.refreshFailure = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    expect(await tokenStore(env).getAccessToken()).toEqual({ ok: false, reason: "reconnect" });
    expect(await rawStorage()).toBe("");
  });

  it.each([
    ["an outage", () => new Response(null, { status: 503 }), { ok: false, reason: "unavailable" }],
    [
      "a rate limit",
      () => new Response(null, { status: 429, headers: { "X-RateLimit-Reset": "7" } }),
      { ok: false, reason: "rate_limited", retryAfter: 7 }
    ],
    [
      "a wrong client secret",
      () => Response.json({ error: "invalid_client" }, { status: 401 }),
      { ok: false, reason: "misconfigured" }
    ]
  ])("keeps tokens through %s", async (_, failure, expected) => {
    await store(0);
    whoop.refreshFailure = failure;
    expect(await tokenStore(env).getAccessToken()).toEqual(expected);
    whoop.refreshFailure = null;
    expect(await tokenStore(env).getAccessToken()).toEqual({ ok: true, token: "access-2" });
  });

  it("keeps a new login when an older refresh finishes after it", async () => {
    await store(0);
    const { promise, resolve } = Promise.withResolvers<void>();
    whoop.holdRefresh = promise;
    const refreshing = tokenStore(env).getAccessToken();
    await expect.poll(() => whoop.refreshes).toBe(1);
    const login = await store();
    resolve();
    expect(await refreshing).toEqual({ ok: true, token: login.accessToken });
    expect(await tokenStore(env).getAccessToken()).toEqual({ ok: true, token: login.accessToken });
  });
});
