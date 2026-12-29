Build a read-only WHOOP connector for Claude: a remote MCP server on Cloudflare Workers. Each person deploys their own copy for one WHOOP account and adds it to claude.ai as a custom connector.

Work on a branch and open a draft PR. Start by committing this prompt as SPEC.md. If current docs contradict it, follow the docs and explain in the PR. Don't deploy anything or ask me for secrets.

REFERENCE
Read https://github.com/Edvin-Kjall/grok-bot-whoop-connect (MIT), but don't run it. Borrow its token store design, key derivation, cookie-bound single-use login state and deploy button setup. Keep Edvin Kjall's copyright notice on any code you copy. Don't copy these flaws: no owner check, no approval page, unrestricted redirects, plain dates treated as UTC, raw paginated output, static bearer token mode.

STACK
- Strict TypeScript, Wrangler, Vitest, MIT license, few dependencies
- @cloudflare/workers-oauth-provider for Claude's sign-in, with its records in KV
- createMcpHandler for tools, not the deprecated McpAgent
- One SQLite-backed Durable Object for WHOOP tokens
- Must run on Cloudflare's free plan: 10 ms CPU and 50 subrequests per request
- Check current docs for these libraries instead of relying on memory

SETUP FLOW (write the README around this)
1. Create a WHOOP app with https://example.com/callback as a temporary redirect.
2. Click Deploy to Cloudflare and enter WHOOP_CLIENT_ID and WHOOP_CLIENT_SECRET.
3. Open the Worker's home page, copy its callback URL into the WHOOP app. The page also shows the connector URL and missing settings, never secret values.
4. Add https://<worker>/mcp to Claude and sign in with WHOOP.
5. That login is refused and shows your WHOOP user ID. Save it as OWNER_WHOOP_ID in Cloudflare.
6. Connect again.

WHOOP API
- Data: https://api.prod.whoop.com/developer/v2
- OAuth: https://api.prod.whoop.com/oauth/oauth2/auth and /token
- Endpoints: /cycle, /recovery, /activity/sleep, /activity/workout, /user/profile/basic, DELETE /user/access
- Scopes: read:profile read:recovery read:cycles read:sleep read:workout offline
- Lists return at most 25 records per page, with start, end and nextToken
- Limits: 100 requests a minute, 10,000 a day
- Each refresh replaces the refresh token. If two run at once, the second fails.

SECURITY
- Check OWNER_WHOOP_ID before issuing a token and on every tool call. If it's unset, refuse everyone. Discard tokens from any other account.
- Before redirecting to WHOOP, show an approval page naming the client and its redirect host, with CSRF protection.
- Only allow redirects to https://claude.ai/api/mcp/auth_callback and https://claude.com/api/mcp/auth_callback.
- Encrypt WHOOP tokens with AES-256-GCM, using a key derived from WHOOP_CLIENT_SECRET.
- Never store or log health data, tokens or secrets.
- Disconnect button: owner login and confirmation, then revoke at WHOOP, delete tokens and revoke Claude's access. A refresh in progress must not bring the tokens back.

TOOLS (all marked read-only)
- get_daily_summary(date = today): recovery, sleep, strain and workouts for one WHOOP day
- get_recovery(start, end; default last 7 days): score, HRV, resting HR, SpO2, skin temp
- get_sleep(start, end, include_naps): stages, sleep needed, efficiency, consistency, respiratory rate
- get_activity(start, end): daily strain, plus each workout's sport, duration, strain, HR and zones
- get_trends(metrics, days 7-90): daily values, weekly averages, low and high

Tool rules:
- 90-day maximum, with a clear error beyond that
- Handle pagination internally
- Readable units: hours and minutes, kcal, ms
- Days follow WHOOP cycles. Plain dates mean the owner's local day, using WHOOP's recorded offset.
- Unfinished scores return "pending", never zero. List missing days and leave them out of averages.
- Errors say what to do next: reconnect, retry after N seconds, or WHOOP is down.

OUT OF SCOPE
Multiple users, writes, body measurements, webhooks, caching, exports, Claude Code support.

TESTS (mock WHOOP, no real health data)
- Non-owner refused and tokens not stored; unset owner refuses everyone
- Non-Claude redirect refused; no connection without approval
- Two calls with an expired token cause one refresh
- Disconnect works only for the owner, including during a refresh
- Pending and missing data never appear as zero
- Plain dates resolve correctly in Pacific time, including across a DST change
- Pagination works across 90 days

Build in this order: sign-in and token store, WHOOP client, tools, home page, README. Run the typecheck and tests before opening the PR. In the PR, list what you tested, what still needs a real WHOOP account, and the measured or estimated CPU cost of a 90-day trend.

Clone it into a new folder with https://github.com/joshuayoes/whoop-mcp-cloudflare
