import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import type { Env } from "../src/config";
import worker from "../src/index";

export const env = testEnv as unknown as Env;
export const ORIGIN = "https://whoop.example.workers.dev";
export const CLAUDE = "https://claude.ai/api/mcp/auth_callback";

/** One browser: keeps cookies and doesn't follow redirects. */
export class Browser {
  #cookies = new Map<string, string>();

  constructor(readonly env: Env) {}

  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.#cookies.size) {
      headers.set("Cookie", [...this.#cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    }
    const response = await call(new Request(new URL(path, ORIGIN), { ...init, headers }), this.env);
    for (const cookie of response.headers.getSetCookie()) {
      const [pair = "", ...attributes] = cookie.split(";");
      const [name = "", value = ""] = pair.split("=", 2);
      const expired = attributes.some((item) => item.trim().toLowerCase() === "max-age=0");
      if (expired || !value) this.#cookies.delete(name);
      else this.#cookies.set(name, value);
    }
    return response;
  }

  post(path: string, form: Record<string, string> = {}, origin = ORIGIN): Promise<Response> {
    return this.fetch(path, {
      method: "POST",
      headers: { Origin: origin },
      body: new URLSearchParams(form)
    });
  }
}

export async function call(request: Request, withEnv: Env = env): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, withEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

export function register(redirectUri: string, name = "Claude"): Promise<Response> {
  return call(
    new Request(`${ORIGIN}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: name,
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none"
      })
    })
  );
}

const VERIFIER = "test-verifier-test-verifier-test-verifier-test";

export async function authorizePath(clientId: string, redirectUri = CLAUDE): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
  return `/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state: "claude-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${ORIGIN}/mcp`
  })}`;
}

export async function newClient(): Promise<string> {
  const { client_id } = await (await register(CLAUDE)).json<{ client_id: string }>();
  return client_id;
}

export function handleIn(page: string): string {
  return /name="handle" value="([^"]+)"/.exec(page)?.[1] ?? "";
}

/** Approves and signs in with WHOOP. Returns the response to WHOOP's callback. */
export async function signIn(browser: Browser, clientId: string): Promise<Response> {
  const page = await browser.fetch(await authorizePath(clientId));
  const approved = await browser.post("/authorize", {
    handle: handleIn(await page.text()),
    decision: "approve"
  });
  return browser.fetch(whoopCallback(approved));
}

export function whoopCallback(response: Response): string {
  const state = new URL(response.headers.get("Location") ?? "").searchParams.get("state") ?? "";
  return `/callback?${new URLSearchParams({ code: "whoop-code", state })}`;
}

export function requestToken(form: Record<string, string>, withEnv: Env = env): Promise<Response> {
  return call(
    new Request(`${ORIGIN}/token`, { method: "POST", body: new URLSearchParams(form) }),
    withEnv
  );
}

export async function connect(browser = new Browser(env)) {
  const clientId = await newClient();
  const callback = await signIn(browser, clientId);
  const code = new URL(callback.headers.get("Location") ?? "").searchParams.get("code") ?? "";
  const response = await requestToken({
    grant_type: "authorization_code",
    code,
    client_id: clientId,
    redirect_uri: CLAUDE,
    code_verifier: VERIFIER
  });
  const tokens = await response.json<{ access_token: string; refresh_token: string }>();
  return { clientId, code, status: response.status, ...tokens };
}

export function toolRequest(name: string, args: object, accessToken = ""): Request {
  return new Request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${accessToken}`
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args }
    })
  });
}

export async function readRpc(response: Response): Promise<any> {
  const text = await response.text();
  const data = /^data: (.+)$/m.exec(text)?.[1] ?? text;
  return JSON.parse(data);
}
