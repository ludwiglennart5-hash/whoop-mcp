import { abortAllDurableObjects, evictDurableObject, reset } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toolRunner, tokenStore } from "../src/config";
import { ToolRunner } from "../src/tool-runner";
import { FakeWhoop, OWNER } from "./fake-whoop";
import { Browser, call, connect, env, ORIGIN, readRpc, toolRequest, whoopCallback } from "./helpers";

let whoop: FakeWhoop;
beforeEach(async () => {
  await reset();
  whoop = new FakeWhoop().install();
});
afterEach(() => {
  vi.restoreAllMocks();
});

it("checks the owner again inside the object", async () => {
  await connect();
  const before = whoop.requests.length;
  const refused = await toolRunner(env).handleMcp(2002, toolRequest("get_recovery", {}));
  expect(refused.status).toBe(403);
  expect(whoop.requests.length).toBe(before);
  expect((await toolRunner(env).handleMcp(OWNER, toolRequest("get_recovery", {}))).status).toBe(200);
});

it("is reached only with a valid token, and never sees that token", async () => {
  const { access_token } = await connect();
  const handleMcp = vi.spyOn(ToolRunner.prototype, "handleMcp");
  expect((await call(toolRequest("get_recovery", {}, "nope"))).status).toBe(401);
  expect(handleMcp).not.toHaveBeenCalled();

  expect((await call(toolRequest("get_recovery", {}, access_token))).status).toBe(200);
  expect(handleMcp).toHaveBeenCalledOnce();
  const [user, request] = handleMcp.mock.calls[0]!;
  expect(user).toBe(OWNER);
  expect(JSON.stringify([...request.headers])).not.toContain(access_token);
});

it("lets a disconnect through while a tool call is refreshing, and keeps it disconnected", async () => {
  const { access_token } = await connect();
  const browser = new Browser(env);
  await browser.fetch(whoopCallback(await browser.post("/disconnect")));
  whoop.expireAccessTokens();
  const { promise, resolve } = Promise.withResolvers<void>();
  whoop.holdRefresh = promise;
  const calling = call(toolRequest("get_recovery", {}, access_token));
  await expect.poll(() => whoop.refreshes).toBe(1);

  expect((await browser.post("/disconnect/confirm")).status).toBe(200);
  expect(await tokenStore(env).isConnected()).toBe(false);
  resolve();
  const { result } = await readRpc(await calling);
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("reconnected");
  expect(await tokenStore(env).isConnected()).toBe(false);
});

it("keeps working after Cloudflare shuts down or restarts the objects", async () => {
  // Shutting down waits for timers, and WHOOP requests start a 15-second one.
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => new AbortController().signal);
  const { access_token } = await connect();
  const expectReply = async () => {
    const { result } = await readRpc(await call(toolRequest("get_recovery", {}, access_token)));
    expect(result.isError).toBeUndefined();
  };
  await expectReply();
  await evictDurableObject(toolRunner(env));
  await evictDurableObject(tokenStore(env));
  await expectReply();
  await abortAllDurableObjects();
  await expectReply();
});

it("can shut down after refusing a request", async () => {
  const refused = await toolRunner(env).handleMcp(2002, toolRequest("get_recovery", {}));
  expect(refused.status).toBe(403);
  await evictDurableObject(toolRunner(env));

  const tooLarge = toolRequest("get_recovery", { padding: "x".repeat(5_000_000) });
  const response = await toolRunner(env).handleMcp(OWNER, tooLarge);
  expect(response.status).toBe(413);
  await response.text();
  await evictDurableObject(toolRunner(env));
});

it("answers cleanly when the object fails, without giving details", async () => {
  const { access_token } = await connect();
  vi.spyOn(ToolRunner.prototype, "handleMcp").mockRejectedValue(new Error("internal detail"));
  const response = await call(toolRequest("get_recovery", {}, access_token));
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain("internal detail");
});

it("refuses subscriptions, which would hold the object open", async () => {
  const listen = new Request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "subscriptions/listen"
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "subscriptions/listen",
      params: {
        notifications: { toolsListChanged: true },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {}
        }
      }
    })
  });
  const reply = await readRpc(await toolRunner(env).handleMcp(OWNER, listen));
  expect(reply.error.message).toContain("Subscription limit");
  await evictDurableObject(toolRunner(env));
});
