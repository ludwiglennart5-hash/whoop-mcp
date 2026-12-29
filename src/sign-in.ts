/**
 * Everything a browser visits: the approval page, WHOOP's callback and disconnecting.
 *
 * Portions copyright (c) 2026 Edvin Kjall, MIT License. The disconnect login's cookie-bound,
 * single-use state is adapted from
 * https://github.com/Edvin-Kjall/grok-bot-whoop-connect (src/auth.ts).
 * Claude's sign-in gets the same protection from workers-oauth-provider's own helpers.
 */

import {
  AuthorizationError,
  authorizationErrorRedirect,
  CimdFetchError
} from "@cloudflare/workers-oauth-provider";
import { isOwner, ownerId, tokenStore, whoopApp, type Env, type EnvWithOAuth } from "./config";
import { randomToken, sha256 } from "./crypto";
import { homePage } from "./home";
import {
  approvalPage,
  confirmDisconnectPage,
  disconnectedPage,
  disconnectPage,
  messagePage,
  refusedPage
} from "./pages";
import { DISCONNECT_TTL_MS } from "./token-store";
import {
  authorizeUrl,
  exchangeCode,
  fetchUserId,
  type WhoopApp,
  type WhoopTokens
} from "./whoop-auth";

const CLAUDE_REDIRECTS: readonly unknown[] = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback"
];

export function isClaudeRedirect(uri: unknown): boolean {
  return CLAUDE_REDIRECTS.includes(uri);
}

const DISCONNECT_STATE = "disconnect-";
const STATE_COOKIE = "__Host-whoop-disconnect-state";
const TICKET_COOKIE = "__Host-whoop-disconnect-ticket";
const STATE_TTL_SECONDS = 600;

export const signInHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      return await route(request, url, env as EnvWithOAuth);
    } catch (error) {
      if (error instanceof AuthorizationError) {
        return error.redirectTo && isClaudeRedirect(error.redirectUri)
          ? redirect(error.redirectTo)
          : messagePage("Start again from Claude", error.description, 400);
      }
      if (error instanceof CimdFetchError) {
        return messagePage("Couldn't verify this app", "The app's details couldn't be loaded. Try connecting again from Claude in a minute.", 502);
      }
      throw error;
    }
  }
} satisfies ExportedHandler<Env>;

async function route(request: Request, url: URL, env: EnvWithOAuth): Promise<Response> {
  const { method } = request;
  // Only these two answer HEAD. The others start or finish a sign-in, which looking mustn't do.
  const target = `${method} ${url.pathname}`;
  if (target === "GET /" || target === "HEAD /") return homePage(url.origin, env);
  if (target === "GET /disconnect" || target === "HEAD /disconnect") return disconnectPage();

  if (method === "POST" && request.headers.get("Origin") !== url.origin) {
    return messagePage("Request refused", "This form was sent from another site.", 403);
  }
  if (target === "POST /disconnect/confirm") return confirmDisconnect(request, env);

  const app = whoopApp(env);
  switch (target) {
    case "GET /authorize":
      return app ? showApproval(request, env) : notConfigured();
    case "POST /authorize":
      return app ? decideApproval(request, url, env, app) : notConfigured();
    case "GET /callback":
      return app ? finishLogin(request, url, env, app) : notConfigured();
    case "POST /disconnect":
      return app ? startDisconnectLogin(url, env, app) : notConfigured();
    default:
      return messagePage("Page not found", "There's nothing at this address.", 404);
  }
}

function notConfigured(): Response {
  return messagePage(
    "Setup isn't finished",
    "WHOOP_CLIENT_ID or WHOOP_CLIENT_SECRET is missing. Add both in Cloudflare, then try again.",
    503
  );
}

function redirect(location: string, headers = new Headers()): Response {
  headers.set("Location", location);
  headers.set("Cache-Control", "no-store");
  return new Response(null, { status: 302, headers });
}

// --- Connecting from Claude ---

async function showApproval(request: Request, env: EnvWithOAuth): Promise<Response> {
  const authRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request);
  if (!isClaudeRedirect(authRequest.redirectUri)) return notClaude();
  const details = await env.OAUTH_PROVIDER.describeConsent(authRequest);
  const consent = await env.OAUTH_PROVIDER.beginConsent(authRequest);
  return approvalPage(details, consent.handle, consent.headers);
}

function notClaude(): Response {
  return messagePage("App not allowed", "This connector only works with Claude on claude.ai or claude.com.", 400);
}

async function decideApproval(
  request: Request,
  url: URL,
  env: EnvWithOAuth,
  app: WhoopApp
): Promise<Response> {
  const form = await request.formData().catch(() => null);
  if (!form) return messagePage("Request refused", "That wasn't the approval form. Start again from Claude.", 400);
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") !== "approve") {
    const denied = await env.OAUTH_PROVIDER.denyConsent(request, handle);
    return redirect(denied.redirectTo, denied.headers);
  }
  const approved = await env.OAUTH_PROVIDER.approveConsent(request, handle);
  const { state, headers } = await env.OAUTH_PROVIDER.beginUpstream(approved.request, {
    headers: approved.headers
  });
  return redirect(authorizeUrl(app, callbackUrl(url), state), headers);
}

function callbackUrl(url: URL): string {
  return `${url.origin}/callback`;
}

async function finishLogin(
  request: Request,
  url: URL,
  env: EnvWithOAuth,
  app: WhoopApp
): Promise<Response> {
  if (url.searchParams.get("state")?.startsWith(DISCONNECT_STATE)) {
    return finishDisconnectLogin(request, url, env, app);
  }
  // Only succeeds after approval, once, in the browser that approved.
  const { request: authRequest, headers } = await env.OAUTH_PROVIDER.finishUpstream(request);
  if (!isClaudeRedirect(authRequest.redirectUri)) return notClaude();
  if (url.searchParams.has("error")) {
    return redirect(authorizationErrorRedirect(authRequest, "access_denied"), headers);
  }

  const login = await readLogin(url, app);
  if (login instanceof Response) return login;
  const { whoopUserId, tokens } = login;
  if (!isOwner(env, whoopUserId) || !(await tokenStore(env).storeTokens(whoopUserId, tokens))) {
    return refusedPage(whoopUserId, ownerId(env) !== null, headers);
  }

  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: authRequest,
    userId: String(whoopUserId),
    metadata: {},
    scope: authRequest.scope,
    props: { whoopUserId }
  });
  return redirect(redirectTo, headers);
}

/** Swaps WHOOP's login code for tokens and finds out whose they are. Saves nothing. */
async function readLogin(
  url: URL,
  app: WhoopApp
): Promise<{ whoopUserId: number; tokens: WhoopTokens } | Response> {
  const grant = await exchangeCode(app, callbackUrl(url), url.searchParams.get("code") ?? "");
  if (!grant.ok) {
    switch (grant.reason) {
      case "misconfigured":
        return messagePage("WHOOP rejected this app", "Check that WHOOP_CLIENT_ID and WHOOP_CLIENT_SECRET in Cloudflare match your WHOOP app, then try again.", 502);
      case "reconnect":
        return messagePage("WHOOP sign-in didn't work", "WHOOP didn't accept the login. Check that your WHOOP app's redirect URL is this Worker's callback URL, then try again.", 502);
      case "rate_limited":
        return messagePage("WHOOP is busy", `Try again in ${grant.retryAfter} seconds.`, 503);
      case "unavailable":
        return messagePage("WHOOP isn't responding", "WHOOP may be down. Try again in a few minutes.", 502);
    }
  }
  const whoopUserId = await fetchUserId(grant.tokens.accessToken);
  return whoopUserId === null
    ? messagePage("WHOOP isn't responding", "WHOOP didn't say which account signed in. Try again in a few minutes.", 502)
    : { whoopUserId, tokens: grant.tokens };
}

// --- Disconnecting ---

async function startDisconnectLogin(url: URL, env: Env, app: WhoopApp): Promise<Response> {
  const state = DISCONNECT_STATE + randomToken();
  const nonce = randomToken();
  await env.OAUTH_KV.put(await stateKey(state), await sha256(nonce), {
    expirationTtl: STATE_TTL_SECONDS
  });
  const headers = new Headers({ "Set-Cookie": cookie(STATE_COOKIE, nonce, STATE_TTL_SECONDS) });
  return redirect(authorizeUrl(app, callbackUrl(url), state), headers);
}

async function stateKey(state: string): Promise<string> {
  return `disconnect_state:${await sha256(state)}`;
}

async function finishDisconnectLogin(
  request: Request,
  url: URL,
  env: Env,
  app: WhoopApp
): Promise<Response> {
  const key = await stateKey(url.searchParams.get("state") ?? "");
  const nonce = readCookie(request, STATE_COOKIE);
  const expected = nonce && (await env.OAUTH_KV.get(key));
  if (!expected || (await sha256(nonce)) !== expected) {
    return messagePage("Start again", "This sign-in expired, was already used, or began in another browser.", 400);
  }
  // Only after the check: deletes are limited each day, so strangers mustn't be able to cause them.
  await env.OAUTH_KV.delete(key);
  if (url.searchParams.has("error")) {
    return messagePage("Still connected", "The WHOOP sign-in was cancelled, so nothing changed.", 200);
  }

  const headers = new Headers({ "Set-Cookie": cookie(STATE_COOKIE, "", 0) });
  const login = await readLogin(url, app);
  if (login instanceof Response) return login;
  const ticket = isOwner(env, login.whoopUserId)
    ? await tokenStore(env).startDisconnect(login.whoopUserId, login.tokens.accessToken)
    : null;
  if (!ticket) {
    return messagePage("Only the owner can disconnect", "That WHOOP account doesn't own this connector, so nothing changed.", 403, headers);
  }
  headers.append("Set-Cookie", cookie(TICKET_COOKIE, ticket, DISCONNECT_TTL_MS / 1000));
  return confirmDisconnectPage(headers);
}

async function confirmDisconnect(request: Request, env: EnvWithOAuth): Promise<Response> {
  const owner = ownerId(env);
  const ticket = readCookie(request, TICKET_COOKIE);
  const result = owner && ticket ? await tokenStore(env).finishDisconnect(ticket) : { ok: false as const };
  if (!result.ok) {
    return messagePage("Sign in again to disconnect", "Your confirmation expired or was already used. Nothing changed just now.", 403);
  }
  try {
    await revokeClaude(env, String(owner));
  } catch {
    return messagePage("Almost disconnected", "WHOOP is disconnected, but Claude's access couldn't be removed. Go back and confirm again within 10 minutes.", 503);
  }
  await tokenStore(env).forgetDisconnect();
  const headers = new Headers({ "Set-Cookie": cookie(TICKET_COOKIE, "", 0) });
  return disconnectedPage(result.revoked, headers);
}

async function revokeClaude(env: EnvWithOAuth, userId: string): Promise<void> {
  let cursor: string | undefined;
  do {
    const grants = await env.OAUTH_PROVIDER.listUserGrants(userId, { cursor });
    await Promise.all(grants.items.map((grant) => env.OAUTH_PROVIDER.revokeGrant(grant.id, userId)));
    cursor = grants.cursor;
  } while (cursor);
}

// --- Cookies ---

function cookie(name: string, value: string, maxAge: number): string {
  // Lax, not Strict: the state cookie must survive the redirect back from WHOOP.
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}

function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [key, value] = part.trim().split("=", 2);
    if (key === name && value) return value;
  }
  return null;
}
