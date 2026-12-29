import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { TokenStore } from "./token-store";
import type { ToolRunner } from "./tool-runner";

export interface Env {
  OAUTH_KV: KVNamespace;
  TOKEN_STORE: DurableObjectNamespace<TokenStore>;
  TOOL_RUNNER: DurableObjectNamespace<ToolRunner>;
  WHOOP_CLIENT_ID?: string;
  WHOOP_CLIENT_SECRET?: string;
  OWNER_WHOOP_ID?: string;
}

export type EnvWithOAuth = Env & { OAUTH_PROVIDER: OAuthHelpers };

/** Sealed inside each token Claude holds. */
export interface SessionProps {
  whoopUserId: number;
}

/** The one WHOOP account allowed to use this Worker, or null if unset or not a number. */
export function ownerId(env: Env): number | null {
  const value = env.OWNER_WHOOP_ID?.trim() ?? "";
  return /^[1-9]\d{0,14}$/.test(value) ? Number(value) : null;
}

export function isOwner(env: Env, whoopUserId: unknown): boolean {
  const owner = ownerId(env);
  return owner !== null && whoopUserId === owner;
}

export function whoopApp(env: Env): { id: string; secret: string } | null {
  const id = env.WHOOP_CLIENT_ID?.trim();
  const secret = env.WHOOP_CLIENT_SECRET?.trim();
  return id && secret ? { id, secret } : null;
}

export function tokenStore(env: Env): DurableObjectStub<TokenStore> {
  return env.TOKEN_STORE.get(env.TOKEN_STORE.idFromName("owner"));
}

export function toolRunner(env: Env): DurableObjectStub<ToolRunner> {
  return env.TOOL_RUNNER.get(env.TOOL_RUNNER.idFromName("owner"));
}
