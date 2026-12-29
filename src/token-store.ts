/**
 * Portions copyright (c) 2026 Edvin Kjall, MIT License.
 * Adapted from https://github.com/Edvin-Kjall/grok-bot-whoop-connect (src/token-manager.ts).
 *
 * The only place WHOOP tokens are kept. WHOOP replaces the refresh token on every refresh and
 * fails the second of two concurrent refreshes, so every refresh goes through this one object.
 */

import { DurableObject } from "cloudflare:workers";
import { isOwner, whoopApp, type Env } from "./config";
import { deriveTokenKey, randomToken, seal, sha256, unseal, type Sealed } from "./crypto";
import { refreshTokens, revokeAccess, type TokenFailure, type WhoopTokens } from "./whoop-auth";

export type AccessToken = { ok: true; token: string } | TokenFailure;

interface StoredTokens extends WhoopTokens {
  whoopUserId: number;
}

interface PendingDisconnect {
  ticketHash: string;
  expiresAt: number;
  accessToken: Sealed;
}

const TOKENS = "tokens";
const PENDING = "pending_disconnect";
const EXPIRY_MARGIN_MS = 60_000;
export const DISCONNECT_TTL_MS = 10 * 60_000;

const RECONNECT: AccessToken = { ok: false, reason: "reconnect" };

export class TokenStore extends DurableObject<Env> {
  #refresh: Promise<AccessToken> | null = null;
  #key: Promise<CryptoKey> | null = null;
  /** Goes up whenever stored tokens change, so work started earlier can tell it is out of date. */
  #generation = 0;

  /** Saves a login's tokens. Returns false, saving nothing, for anyone but the owner. */
  async storeTokens(whoopUserId: number, tokens: WhoopTokens): Promise<boolean> {
    if (!isOwner(this.env, whoopUserId)) return false;
    const sealed = await this.#seal({ ...tokens, whoopUserId } satisfies StoredTokens);
    this.#put(sealed);
    // An unfinished disconnect was for the login this one replaces.
    this.ctx.storage.kv.delete(PENDING);
    return true;
  }

  async isConnected(): Promise<boolean> {
    return (await this.#read()) !== null;
  }

  /**
   * A usable access token, refreshed if needed. After a 401, pass the token WHOOP rejected: it is
   * refreshed only if nobody else has replaced it already.
   */
  async getAccessToken(rejected?: string): Promise<AccessToken> {
    if (this.#refresh) return this.#refresh;
    const generation = this.#generation;
    const stored = await this.#read();
    // Another call may have started or finished a refresh while this one was decrypting.
    if (this.#refresh) return this.#refresh;
    if (generation !== this.#generation) return this.getAccessToken(rejected);
    if (!stored) return RECONNECT;

    const fresh = Date.now() < stored.expiresAt - EXPIRY_MARGIN_MS;
    if (fresh && stored.accessToken !== rejected) return { ok: true, token: stored.accessToken };

    this.#refresh = this.#runRefresh(stored).finally(() => {
      this.#refresh = null;
    });
    return this.#refresh;
  }

  async #runRefresh(stored: StoredTokens): Promise<AccessToken> {
    const app = whoopApp(this.env);
    if (!app) return { ok: false, reason: "misconfigured" };
    const generation = this.#generation;
    const result = await refreshTokens(app, stored.refreshToken);

    if (result.ok) {
      const sealed = await this.#seal({ ...result.tokens, whoopUserId: stored.whoopUserId });
      // No await between this check and the write, so a disconnect can't slip in between.
      if (generation === this.#generation) {
        this.#put(sealed);
        return { ok: true, token: result.tokens.accessToken };
      }
    } else if (generation === this.#generation) {
      if (result.reason === "reconnect") this.#delete();
      return result;
    }

    // A disconnect or a new login happened meanwhile. Drop this result and use what is stored.
    const current = await this.#read();
    return current ? { ok: true, token: current.accessToken } : RECONNECT;
  }

  /** Remembers that the owner just logged in to disconnect. The ticket goes in their cookie. */
  async startDisconnect(whoopUserId: number, accessToken: string): Promise<string | null> {
    if (!isOwner(this.env, whoopUserId)) return null;
    const ticket = randomToken();
    const pending: PendingDisconnect = {
      ticketHash: await sha256(ticket),
      expiresAt: Date.now() + DISCONNECT_TTL_MS,
      accessToken: await this.#seal(accessToken)
    };
    this.ctx.storage.kv.put(PENDING, pending);
    await this.ctx.storage.setAlarm(pending.expiresAt);
    return ticket;
  }

  /** Forgets a disconnect the owner never confirmed. */
  override async alarm(): Promise<void> {
    this.ctx.storage.kv.delete(PENDING);
  }

  /** Call once Claude's access is gone too. Until then the same ticket can finish the job. */
  async forgetDisconnect(): Promise<void> {
    this.ctx.storage.kv.delete(PENDING);
  }

  /** Deletes the tokens, then revokes access at WHOOP. */
  async finishDisconnect(ticket: string): Promise<{ ok: false } | { ok: true; revoked: boolean }> {
    const ticketHash = await sha256(ticket);
    const pending = this.ctx.storage.kv.get<PendingDisconnect>(PENDING);
    if (!pending || pending.ticketHash !== ticketHash || Date.now() >= pending.expiresAt) {
      return { ok: false };
    }
    const stored = this.ctx.storage.kv.get<Sealed>(TOKENS);
    this.#delete();

    // The login's own token is the newest, and a refresh in progress can't have replaced it.
    const loginToken = await this.#unseal<string>(pending.accessToken);
    if (loginToken && (await revokeAccess(loginToken))) return { ok: true, revoked: true };
    const old = stored && (await this.#unseal<StoredTokens>(stored));
    return { ok: true, revoked: old ? await revokeAccess(old.accessToken) : false };
  }

  #put(sealed: Sealed): void {
    this.ctx.storage.kv.put(TOKENS, sealed);
    this.#generation++;
  }

  #delete(): void {
    this.ctx.storage.kv.delete(TOKENS);
    this.#generation++;
  }

  /** The owner's stored tokens. Tokens left by a previous owner don't count. */
  async #read(): Promise<StoredTokens | null> {
    const sealed = this.ctx.storage.kv.get<Sealed>(TOKENS);
    const stored = sealed && (await this.#unseal<StoredTokens>(sealed));
    return stored && isOwner(this.env, stored.whoopUserId) ? stored : null;
  }

  async #seal(value: unknown): Promise<Sealed> {
    return seal(await this.#tokenKey(), value);
  }

  /** Null if WHOOP_CLIENT_SECRET changed since the value was sealed; the owner must reconnect. */
  async #unseal<T>(sealed: Sealed): Promise<T | null> {
    try {
      return await unseal<T>(await this.#tokenKey(), sealed);
    } catch {
      return null;
    }
  }

  #tokenKey(): Promise<CryptoKey> {
    const app = whoopApp(this.env);
    if (!app) throw new Error("WHOOP_CLIENT_ID or WHOOP_CLIENT_SECRET is not set");
    return (this.#key ??= deriveTokenKey(app.secret));
  }
}
