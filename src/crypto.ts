/**
 * Portions copyright (c) 2026 Edvin Kjall, MIT License.
 * Adapted from https://github.com/Edvin-Kjall/grok-bot-whoop-connect (src/crypto.ts).
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const HKDF_SALT = encoder.encode("whoop-mcp-cloudflare:v1");
const AES_INFO = encoder.encode("whoop-token-aes-256-gcm");

export interface Sealed {
  v: 1;
  iv: Uint8Array<ArrayBuffer>;
  data: ArrayBuffer;
}

/** Derives the AES-256-GCM key for WHOOP tokens from the WHOOP client secret. */
export async function deriveTokenKey(clientSecret: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", encoder.encode(clientSecret), "HKDF", false, [
    "deriveKey"
  ]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: HKDF_SALT, info: AES_INFO },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function seal(key: CryptoKey, value: unknown): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(JSON.stringify(value));
  return { v: 1, iv, data: await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext) };
}

export async function unseal<T>(key: CryptoKey, sealed: Sealed): Promise<T> {
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: sealed.iv },
    key,
    sealed.data
  );
  return JSON.parse(decoder.decode(plaintext)) as T;
}

/** A URL-safe random string with 192 bits of entropy. */
export function randomToken(): string {
  return hex(crypto.getRandomValues(new Uint8Array(24)));
}

export async function sha256(value: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
