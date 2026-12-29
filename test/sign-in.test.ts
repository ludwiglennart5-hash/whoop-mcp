import { reset, runDurableObjectAlarm } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tokenStore, type Env } from "../src/config";
import { FakeWhoop, OWNER } from "./fake-whoop";
import {
  authorizePath,
  Browser,
  call,
  CLAUDE,
  connect,
  env,
  handleIn,
  newClient,
  ORIGIN,
  readRpc,
  register,
  requestToken,
  signIn,
  toolRequest,
  whoopCallback
} from "./helpers";

const NO_OWNER: Env = { ...env, OWNER_WHOOP_ID: undefined };
const EVIL = "https://evil.example/callback";

let whoop: FakeWhoop;
beforeEach(async () => {
  await reset();
  whoop = new FakeWhoop().install();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const isConnected = () => tokenStore(env).isConnected();

describe("connecting", () => {
  it("lets the owner sign in and call a tool", async () => {
    const { status, access_token } = await connect();
    expect(status).toBe(200);
    expect(await isConnected()).toBe(true);
    const response = await call(toolRequest("get_recovery", {}, access_token));
    expect(response.status).toBe(200);
    expect((await readRpc(response)).result.isError).toBeUndefined();
  });

  it("asks for a sign-in when there is no token", async () => {
    const response = await call(toolRequest("get_recovery", {}, "nope"));
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain("resource_metadata");
  });

  it("refuses another account, shows its ID and stores nothing", async () => {
    whoop.userId = 2002;
    const response = await signIn(new Browser(env), await newClient());
    expect(response.status).toBe(403);
    expect(response.headers.get("Location")).toBeNull();
    const page = await response.text();
    expect(page).toContain("2002");
    expect(page).not.toContain(String(OWNER));
    expect(await isConnected()).toBe(false);
    expect((await env.OAUTH_KV.list({ prefix: "grant:" })).keys).toEqual([]);
  });

  it("refuses everyone while the owner is unset, and shows the ID to save", async () => {
    const response = await signIn(new Browser(NO_OWNER), await newClient());
    expect(response.status).toBe(403);
    const page = await response.text();
    expect(page).toContain(String(OWNER));
    expect(page).toContain("OWNER_WHOOP_ID");
    expect(await isConnected()).toBe(false);
  });

  it.each([
    ["unset", undefined],
    ["someone else", "2002"],
    ["not a number", "me"]
  ])("refuses existing tokens once the owner is %s", async (_, owner) => {
    const { access_token, refresh_token, clientId } = await connect();
    const changed: Env = { ...env, OWNER_WHOOP_ID: owner };
    whoop.requests = [];
    expect((await call(toolRequest("get_recovery", {}, access_token), changed)).status).toBe(403);
    expect(whoop.requests).toEqual([]);
    const refreshed = await requestToken(
      { grant_type: "refresh_token", refresh_token, client_id: clientId },
      changed
    );
    expect(refreshed.status).toBe(400);
  });
});

describe("approval page", () => {
  it("names the client and its redirect host, escaped, before WHOOP is involved", async () => {
    const response = await register(CLAUDE, "<script>Claude");
    const { client_id } = await response.json<{ client_id: string }>();
    const page = await new Browser(env).fetch(await authorizePath(client_id));
    const text = await page.text();
    expect(page.status).toBe(200);
    expect(text).toContain("&#60;script&#62;Claude");
    expect(text).not.toContain("<script>");
    expect(text).toContain("claude.ai");
    expect(page.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(whoop.requests).toEqual([]);
  });

  it("won't go on to WHOOP without the approval form and its cookie", async () => {
    const browser = new Browser(env);
    const page = await browser.fetch(await authorizePath(await newClient()));
    const form = { handle: handleIn(await page.text()), decision: "approve" };
    expect(form.handle).not.toBe("");
    expect((await new Browser(env).post("/authorize", form)).status).toBe(400);
    expect((await browser.post("/authorize", { decision: "approve" })).status).toBe(400);
    expect((await browser.post("/authorize", form, "https://evil.example")).status).toBe(403);
    expect((await browser.fetch("/callback?code=x&state=made-up")).status).toBe(400);
    expect(await isConnected()).toBe(false);
  });

  it("returns to Claude when declined", async () => {
    const browser = new Browser(env);
    const page = await browser.fetch(await authorizePath(await newClient()));
    const denied = await browser.post("/authorize", { handle: handleIn(await page.text()), decision: "deny" });
    expect(denied.headers.get("Location")).toMatch(/^https:\/\/claude\.ai\/.*error=access_denied/);
  });

  it("accepts a WHOOP login once, and only in the browser that approved", async () => {
    const browser = new Browser(env);
    const page = await browser.fetch(await authorizePath(await newClient()));
    const approved = await browser.post("/authorize", { handle: handleIn(await page.text()), decision: "approve" });
    const callback = whoopCallback(approved);
    expect((await new Browser(env).fetch(callback)).status).toBe(400);
    expect(await isConnected()).toBe(false);
    expect((await browser.fetch(callback)).status).toBe(302);
    expect((await browser.fetch(callback)).status).toBe(400);
  });

  it("refuses redirects that aren't Claude's", async () => {
    expect((await register(EVIL)).status).toBe(400);
    for (const uri of [EVIL, "https://claude.ai/api/mcp/auth_callback/x", "http://localhost/callback"]) {
      // Registered next to a real Claude redirect, to get past registration.
      const response = await call(
        new Request(`${ORIGIN}/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ redirect_uris: [CLAUDE, uri], token_endpoint_auth_method: "none" })
        })
      );
      const { client_id } = await response.json<{ client_id: string }>();
      const page = await new Browser(env).fetch(await authorizePath(client_id, uri));
      expect(page.status).toBe(400);
      expect(page.headers.get("Location")).toBeNull();
      expect(await page.text()).toContain("only works with Claude");
      // Nor may an invalid request bounce the browser there with an error.
      const invalid = (await authorizePath(client_id, uri)).replace("response_type=code", "response_type=token");
      expect((await new Browser(env).fetch(invalid)).headers.get("Location")).toBeNull();
    }
  });

  it("accepts claude.com", async () => {
    const uri = "https://claude.com/api/mcp/auth_callback";
    const { client_id } = await (await register(uri)).json<{ client_id: string }>();
    expect((await new Browser(env).fetch(await authorizePath(client_id, uri))).status).toBe(200);
  });
});

describe("disconnecting", () => {
  async function loginToDisconnect(browser: Browser): Promise<Response> {
    return browser.fetch(whoopCallback(await browser.post("/disconnect")));
  }

  it("revokes at WHOOP, deletes the tokens and signs Claude out", async () => {
    const { access_token, refresh_token, clientId } = await connect();
    const browser = new Browser(env);
    expect((await loginToDisconnect(browser)).status).toBe(200);
    expect(await isConnected()).toBe(true); // Nothing happens before the confirmation.

    const done = await browser.post("/disconnect/confirm");
    expect(await done.text()).toContain("WHOOP confirmed");
    expect(whoop.revocations).toHaveLength(1);
    expect(await isConnected()).toBe(false);
    expect((await call(toolRequest("get_recovery", {}, access_token))).status).toBe(401);
    const refreshed = await requestToken({ grant_type: "refresh_token", refresh_token, client_id: clientId });
    expect(refreshed.status).toBe(400);
    expect((await browser.post("/disconnect/confirm")).status).toBe(403);
  });

  it("refuses anyone but the owner", async () => {
    await connect();
    whoop.userId = 2002;
    const browser = new Browser(env);
    expect((await loginToDisconnect(browser)).status).toBe(403);
    expect((await browser.post("/disconnect/confirm")).status).toBe(403);
    expect((await new Browser(env).post("/disconnect/confirm")).status).toBe(403);
    expect(await isConnected()).toBe(true);
    expect(whoop.revocations).toEqual([]);
  });

  it("refuses forms from other sites and logins from other browsers", async () => {
    await connect();
    const browser = new Browser(env);
    const callback = whoopCallback(await browser.post("/disconnect"));
    expect((await new Browser(env).fetch(callback)).status).toBe(400);
    const owner = new Browser(env);
    await loginToDisconnect(owner);
    expect((await owner.post("/disconnect/confirm", {}, "https://evil.example")).status).toBe(403);
    expect(await isConnected()).toBe(true);
  });

  it("can be confirmed again if removing Claude's access fails", async () => {
    const { access_token } = await connect();
    const browser = new Browser(env);
    await loginToDisconnect(browser);
    const failing = vi.spyOn(env.OAUTH_KV, "delete").mockRejectedValue(new Error("KV limit"));
    expect((await browser.post("/disconnect/confirm")).status).toBe(503);
    expect(await isConnected()).toBe(false);

    failing.mockRestore();
    expect((await browser.post("/disconnect/confirm")).status).toBe(200);
    expect((await call(toolRequest("get_recovery", {}, access_token))).status).toBe(401);
    expect((await browser.post("/disconnect/confirm")).status).toBe(403);
  });

  it("doesn't let an old confirmation undo a new sign-in", async () => {
    await connect();
    const browser = new Browser(env);
    await loginToDisconnect(browser);
    await connect();
    expect((await browser.post("/disconnect/confirm")).status).toBe(403);
    expect(await isConnected()).toBe(true);
  });

  it("deletes nothing for a made-up sign-in", async () => {
    const deleted = vi.spyOn(env.OAUTH_KV, "delete");
    const response = await new Browser(env).fetch("/callback?state=disconnect-made-up&code=x");
    expect(response.status).toBe(400);
    expect(deleted).not.toHaveBeenCalled();
  });

  it("forgets an unconfirmed disconnect", async () => {
    await connect();
    const browser = new Browser(env);
    await loginToDisconnect(browser);
    expect(await runDurableObjectAlarm(tokenStore(env))).toBe(true);
    expect((await browser.post("/disconnect/confirm")).status).toBe(403);
    expect(await isConnected()).toBe(true);
  });

  it("isn't undone by a refresh in progress", async () => {
    await connect();
    const browser = new Browser(env);
    await loginToDisconnect(browser);

    const { promise, resolve } = Promise.withResolvers<void>();
    whoop.holdRefresh = promise;
    const first = await tokenStore(env).getAccessToken();
    const refreshing = tokenStore(env).getAccessToken(first.ok ? first.token : "");
    await expect.poll(() => whoop.refreshes).toBe(1);

    expect((await browser.post("/disconnect/confirm")).status).toBe(200);
    resolve();
    expect(await refreshing).toEqual({ ok: false, reason: "reconnect" });
    expect(await isConnected()).toBe(false);
  });
});

describe("odd requests", () => {
  it("sends plain HTTP to HTTPS", async () => {
    const response = await call(new Request("http://whoop.example.workers.dev/authorize?a=1"));
    expect(response.status).toBe(308);
    expect(response.headers.get("Location")).toBe(`${ORIGIN}/authorize?a=1`);
    expect((await call(new Request("http://localhost:8787/"))).status).toBe(200);
  });

  it("doesn't use up a sign-in when only asked for headers", async () => {
    const browser = new Browser(env);
    const page = await browser.fetch(await authorizePath(await newClient()));
    const approved = await browser.post("/authorize", {
      handle: handleIn(await page.text()),
      decision: "approve"
    });
    const callback = whoopCallback(approved);
    expect((await browser.fetch(callback, { method: "HEAD" })).status).toBe(404);
    expect((await browser.fetch(callback)).headers.get("Location")).toContain(CLAUDE);
  });

  it("refuses an approval that isn't a form", async () => {
    const request = new Request(`${ORIGIN}/authorize`, {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: "{}"
    });
    expect((await call(request)).status).toBe(400);
  });

  it("won't store an oversized registration", async () => {
    expect((await register(CLAUDE, "x".repeat(10_000))).status).toBe(413);
    expect((await env.OAUTH_KV.list()).keys).toEqual([]);
    expect((await register(CLAUDE)).status).toBe(201);
  });
});

describe("home page", () => {
  it("shows the URLs and names missing settings without showing values", async () => {
    const bare: Env = { ...NO_OWNER, WHOOP_CLIENT_ID: "" };
    const page = await (await new Browser(bare).fetch("/")).text();
    expect(page).toContain(`${ORIGIN}/callback`);
    expect(page).toContain(`${ORIGIN}/mcp`);
    expect(page).toContain("<li><code>WHOOP_CLIENT_ID</code>");
    expect(page).toContain("<li><code>OWNER_WHOOP_ID</code>");
    expect(page).not.toContain("<li><code>WHOOP_CLIENT_SECRET</code>");
    expect(page).not.toContain("test-client-secret");
  });

  it("offers to disconnect once set up, without showing the owner", async () => {
    const page = await (await new Browser(env).fetch("/")).text();
    expect(page).toContain("Disconnect WHOOP");
    expect(page).not.toMatch(/1001|test-client/);
  });
});
