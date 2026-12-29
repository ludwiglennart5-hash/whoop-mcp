/** WHOOP's OAuth endpoints, plus the two API calls made with a token fresh from a login. */

export const WHOOP_API = "https://api.prod.whoop.com/developer/v2";
const AUTHORIZE_URL = "https://api.prod.whoop.com/oauth/oauth2/auth";
const TOKEN_URL = "https://api.prod.whoop.com/oauth/oauth2/token";
const SCOPES = "read:profile read:recovery read:cycles read:sleep read:workout offline";
const TIMEOUT_MS = 20_000;

export interface WhoopApp {
  id: string;
  secret: string;
}

export interface WhoopTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

export type TokenFailure =
  | { ok: false; reason: "reconnect" | "misconfigured" | "unavailable" }
  | { ok: false; reason: "rate_limited"; retryAfter: number };

export type TokenGrant = { ok: true; tokens: WhoopTokens } | TokenFailure;

export function authorizeUrl(app: WhoopApp, redirectUri: string, state: string): string {
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: app.id,
    redirect_uri: redirectUri,
    scope: SCOPES,
    state
  }).toString();
  return url.toString();
}

export function exchangeCode(app: WhoopApp, redirectUri: string, code: string): Promise<TokenGrant> {
  return requestTokens(app, { grant_type: "authorization_code", code, redirect_uri: redirectUri });
}

export function refreshTokens(app: WhoopApp, refreshToken: string): Promise<TokenGrant> {
  // WHOOP only returns a new refresh token when the offline scope is asked for again.
  return requestTokens(app, {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    scope: "offline"
  });
}

async function requestTokens(app: WhoopApp, params: Record<string, string>): Promise<TokenGrant> {
  try {
    const response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...params, client_id: app.id, client_secret: app.secret }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (response.status === 429) {
      return { ok: false, reason: "rate_limited", retryAfter: retryAfterSeconds(response) };
    }
    const body = await response.json<Record<string, unknown>>().catch(() => null);
    if (body?.error === "invalid_client" || body?.error === "unauthorized_client") {
      return { ok: false, reason: "misconfigured" };
    }
    if (response.status === 400 || response.status === 401) {
      return { ok: false, reason: "reconnect" };
    }
    const { access_token, refresh_token, expires_in } = body ?? {};
    if (!response.ok || typeof access_token !== "string" || typeof refresh_token !== "string") {
      return { ok: false, reason: "unavailable" };
    }
    const lifetime = typeof expires_in === "number" && expires_in > 0 ? expires_in : 3600;
    return {
      ok: true,
      tokens: {
        accessToken: access_token,
        refreshToken: refresh_token,
        expiresAt: Date.now() + lifetime * 1000
      }
    };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}

/** The WHOOP user ID behind an access token, or null if WHOOP didn't answer with one. */
export async function fetchUserId(accessToken: string): Promise<number | null> {
  try {
    const response = await fetch(`${WHOOP_API}/user/profile/basic`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (!response.ok) return null;
    const { user_id } = await response.json<{ user_id?: unknown }>();
    return typeof user_id === "number" ? user_id : null;
  } catch {
    return null;
  }
}

/** Revokes this app's access to the account at WHOOP. */
export async function revokeAccess(accessToken: string): Promise<boolean> {
  try {
    const response = await fetch(`${WHOOP_API}/user/access`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** WHOOP documents X-RateLimit-Reset (in seconds); Retry-After is read in case it is ever sent. */
export function retryAfterSeconds(response: Response): number {
  const value = Number(
    response.headers.get("Retry-After") ?? response.headers.get("X-RateLimit-Reset")
  );
  return Number.isFinite(value) && value > 0 ? Math.ceil(value) : 60;
}
