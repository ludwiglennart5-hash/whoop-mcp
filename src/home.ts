import { ownerId, whoopApp, type Env } from "./config";
import { html, page } from "./pages";

/** The setup page. It names settings that are missing but never shows a value. */
export function homePage(origin: string, env: Env): Response {
  const missing: string[] = [];
  if (!env.WHOOP_CLIENT_ID?.trim()) missing.push("WHOOP_CLIENT_ID");
  if (!env.WHOOP_CLIENT_SECRET?.trim()) missing.push("WHOOP_CLIENT_SECRET");
  const owner = env.OWNER_WHOOP_ID?.trim();
  if (!owner) missing.push("OWNER_WHOOP_ID");

  const status = missing.length
    ? html`<div class="notice"><strong>Missing settings</strong>
<ul>${missing.map((name) => html`<li><code>${name}</code>${name === "OWNER_WHOOP_ID" ? ": your first sign-in shows you this number" : ""}</li>`)}</ul>
Add them in Cloudflare under this Worker's <strong>Settings → Variables and Secrets</strong>.</div>`
    : ownerId(env) === null
      ? html`<p class="notice"><code>OWNER_WHOOP_ID</code> isn't valid. It should be only the number shown when you signed in.</p>`
      : html`<p>All settings are in place.</p>`;

  return page(
    "WHOOP connector for Claude",
    html`${status}
<h2>1. Callback URL</h2>
<p>In your WHOOP app, replace the temporary redirect URL with this one.</p>
<code class="copy">${origin}/callback</code>
<h2>2. Connector URL</h2>
<p>In Claude, add a custom connector with this URL, then connect and sign in with WHOOP.</p>
<code class="copy">${origin}/mcp</code>
<h2>3. Owner</h2>
<p>Your first sign-in is refused and shows your WHOOP user ID. Save it as <code>OWNER_WHOOP_ID</code> in Cloudflare, then connect again.</p>
${
  whoopApp(env) && ownerId(env) !== null
    ? html`<h2>Disconnect</h2>
<p>Revoke access at WHOOP, delete the saved tokens and sign Claude out.</p>
<form action="/disconnect"><button>Disconnect WHOOP</button></form>`
    : ""
}`
  );
}
