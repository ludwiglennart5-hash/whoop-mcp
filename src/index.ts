import OAuthProvider, { GrantType, OAuthError } from "@cloudflare/workers-oauth-provider";
import { isOwner, tokenStore, toolRunner, type Env, type SessionProps } from "./config";
import { isClaudeRedirect, signInHandler } from "./sign-in";
import { warmUp } from "./warm";

export { TokenStore } from "./token-store";
export { ToolRunner } from "./tool-runner";

const DAY_SECONDS = 86_400;
/** Claude's registration is well under this. Each one is kept for 90 days, so big ones add up. */
const MAX_REGISTRATION_BYTES = 8 * 1024;

const mcpHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext<Partial<SessionProps>>) {
    // Every tool call is its own request, so this runs on each one.
    const whoopUserId = ctx.props?.whoopUserId;
    if (whoopUserId === undefined || !isOwner(env, whoopUserId)) {
      return Response.json(
        { error: "forbidden", error_description: "This connector's OWNER_WHOOP_ID is missing or is a different WHOOP account." },
        { status: 403 }
      );
    }
    // Claude's token has done its job, so it goes no further.
    const headers = new Headers(request.headers);
    headers.delete("Authorization");
    try {
      return await toolRunner(env).handleMcp(whoopUserId, new Request(request, { headers }));
    } catch {
      // Cloudflare can restart the object at any time, such as during a deploy.
      return Response.json(
        { error: "temporarily_unavailable", error_description: "The connector was interrupted. Try again." },
        { status: 503 }
      );
    }
  }
} satisfies ExportedHandler<Env, unknown, unknown, Partial<SessionProps>>;

function createProvider(origin: string): OAuthProvider<Env> {
  return new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: mcpHandler as ExportedHandler<Env> & { fetch: ExportedHandlerFetchHandler<Env> },
    defaultHandler: signInHandler,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    clientIdMetadataDocumentEnabled: true,
    resourceMetadata: { resource: `${origin}/mcp`, resource_name: "WHOOP" },
    // Claude stays signed in as long as it is used at least once a month.
    refreshTokenTTL: 30 * DAY_SECONDS,
    refreshTokenIdleTTL: 30 * DAY_SECONDS,
    clientRegistrationCallback({ clientMetadata }) {
      const uris = clientMetadata.redirect_uris;
      if (Array.isArray(uris) && uris.some(isClaudeRedirect)) return;
      return { code: "invalid_redirect_uri", description: "Only Claude can use this connector." };
    },
    async tokenExchangeCallback({ grantType, props, env }) {
      if (!isOwner(env, (props as Partial<SessionProps>).whoopUserId)) {
        throw new OAuthError("invalid_grant", { description: "This WHOOP account isn't the owner." });
      }
      // Makes Claude ask for a new sign-in once WHOOP access is gone.
      if (grantType === GrantType.REFRESH_TOKEN && !(await tokenStore(env).isConnected())) {
        throw new OAuthError("invalid_grant", { description: "WHOOP is disconnected." });
      }
    }
  });
}

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

// The resource URL must match the address in use, which isn't known until a request arrives.
const providers = new Map<string, OAuthProvider<Env>>();

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    // The sign-in library only works over HTTPS, except on this computer.
    if (url.protocol === "http:" && !LOCAL_HOSTS.includes(url.hostname)) {
      url.protocol = "https:";
      return Response.redirect(url.toString(), 308);
    }
    if (url.pathname === "/register" && request.method === "POST") {
      const body = await request.arrayBuffer();
      if (body.byteLength > MAX_REGISTRATION_BYTES) {
        return Response.json(
          { error: "invalid_client_metadata", error_description: "That registration is too large." },
          { status: 413 }
        );
      }
      request = new Request(request, { body });
    }
    const { origin } = url;
    let provider = providers.get(origin);
    if (!provider) {
      provider = createProvider(origin);
      providers.set(origin, provider);
    }
    return provider.fetch(request, env, ctx);
  }
} satisfies ExportedHandler<Env>;

// Only makes the first request faster, so a failure here must not stop the Worker from starting.
// Don't await it: a top-level await that fails or never settles does stop it.
warmUp().catch(() => {});
