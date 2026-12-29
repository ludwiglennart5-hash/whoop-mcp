/**
 * Runs the tools. The free plan allows a Worker request only 10 ms of CPU time, but a Durable Object
 * has its own, larger limit. This one keeps nothing: WHOOP tokens stay in the token store.
 */

import { createMcpHandler } from "@modelcontextprotocol/server";
import { DurableObject } from "cloudflare:workers";
import { isOwner, type Env } from "./config";
import { createServer } from "./tools";

export class ToolRunner extends DurableObject<Env> {
  /** Answers one MCP request. The Worker has already checked the owner; this checks again. */
  async handleMcp(whoopUserId: number, request: Request): Promise<Response> {
    // Always read the whole body: one left unread, as in a refused request, keeps the object awake.
    const body = await request.arrayBuffer();
    if (!isOwner(this.env, whoopUserId)) return new Response(null, { status: 403 });
    // The tools never change, so there's nothing to subscribe to, and an open stream uses up free time.
    const handler = createMcpHandler(() => createServer(this.env), { maxSubscriptions: 0 });
    return handler.fetch(new Request(request, { body: body.byteLength ? body : null }));
  }
}
