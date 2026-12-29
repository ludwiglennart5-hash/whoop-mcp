/** Every HTML page. Values are escaped by the `html` tag unless they are already Html. */

import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";

class Html {
  constructor(readonly value: string) {}
}

function escape(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

export function html(strings: TemplateStringsArray, ...values: (string | Html | Html[])[]): Html {
  const render = (value: string | Html | Html[]): string =>
    typeof value === "string"
      ? escape(value)
      : Array.isArray(value)
        ? value.map((item) => item.value).join("")
        : value.value;
  return new Html(strings.reduce((out, part, i) => out + render(values[i - 1] ?? "") + part));
}

const STYLE = `
:root { color-scheme: light dark; --line: #8885; --soft: #8881; }
* { box-sizing: border-box; }
body { margin: 0; padding: 2.5rem 1.25rem; font: 1rem/1.55 system-ui, sans-serif; }
main { max-width: 38rem; margin: 0 auto; }
h1 { font-size: 1.5rem; line-height: 1.25; margin: 0 0 1rem; }
h2 { font-size: 1.05rem; margin: 2rem 0 .5rem; }
li { margin: .4rem 0; }
code { font: .9em ui-monospace, monospace; overflow-wrap: anywhere; }
code.copy { display: block; padding: .65rem .8rem; border: 1px solid var(--line); border-radius: .4rem; background: var(--soft); user-select: all; }
.notice { padding: .75rem 1rem; border-left: 4px solid #d97706; background: var(--soft); }
.actions { display: flex; flex-wrap: wrap; gap: .75rem; margin-top: 1.5rem; }
button { font: inherit; font-weight: 600; padding: .6rem 1.1rem; border: 1px solid var(--line); border-radius: .4rem; cursor: pointer; }
button.primary { background: #1d4ed8; border-color: #1d4ed8; color: #fff; }
button.danger { background: #b91c1c; border-color: #b91c1c; color: #fff; }
`;

export function page(title: string, body: Html, status = 200, headers = new Headers()): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  // "no-referrer" would make browsers send "Origin: null" with our own forms.
  headers.set("Referrer-Policy", "same-origin");
  // No form-action: Chrome applies it to the redirects after a form post, which would block the
  // approval page from going on to WHOOP and then Claude.
  headers.set(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"
  );
  const document = html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${new Html(STYLE)}</style>
</head>
<body><main><h1>${title}</h1>
${body}
</main></body>
</html>`;
  return new Response(document.value, { status, headers });
}

export function messagePage(
  title: string,
  text: string,
  status: number,
  headers?: Headers
): Response {
  return page(title, html`<p>${text}</p><p><a href="/">Back to the setup page</a></p>`, status, headers);
}

export function approvalPage(details: ConsentDescription, handle: string, headers: Headers): Response {
  return page(
    `Let ${details.clientName} read your WHOOP data?`,
    html`<p>${
      details.clientDomain
        ? html`This app is published by <strong>${details.clientDomain}</strong>.`
        : html`This app gave its own name, which hasn't been verified.`
    }</p>
<p>If you allow it, access is sent to <strong>${details.redirectHost}</strong>.</p>
<p>It will be able to read your recovery, sleep, strain and workouts. It can't change anything in WHOOP.</p>
<p>Next, you'll sign in with WHOOP. Only continue if you just started connecting from Claude.</p>
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${handle}">
<div class="actions">
<button class="primary" name="decision" value="approve">Continue to WHOOP</button>
<button name="decision" value="deny">Cancel</button>
</div>
</form>`,
    200,
    headers
  );
}

export function refusedPage(whoopUserId: number, ownerIsSet: boolean, headers: Headers): Response {
  const id = String(whoopUserId);
  if (ownerIsSet) {
    return page(
      "This connector belongs to another WHOOP account",
      html`<p>You signed in as WHOOP user <code>${id}</code>, which isn't the owner. Nothing was saved.</p>
<p>If you own this Worker, sign in to WHOOP with the right account, or correct <code>OWNER_WHOOP_ID</code> in Cloudflare, then connect again from Claude.</p>`,
      403,
      headers
    );
  }
  return page(
    "One more step: save your WHOOP user ID",
    html`<p>This sign-in was refused because the Worker doesn't know its owner yet. Nothing was saved.</p>
<p>Your WHOOP user ID is:</p>
<code class="copy">${id}</code>
<ol>
<li>In the Cloudflare dashboard, open <strong>Workers &amp; Pages</strong> and choose this Worker.</li>
<li>Under <strong>Settings → Variables and Secrets</strong>, add a secret named <code>OWNER_WHOOP_ID</code> with that number, and deploy.</li>
<li>Go back to Claude and connect again.</li>
</ol>`,
    403,
    headers
  );
}

export function disconnectPage(): Response {
  return page(
    "Disconnect WHOOP",
    html`<p>First sign in with WHOOP to show that you own this connector. You'll be asked to confirm before anything is deleted.</p>
<form method="post" action="/disconnect">
<div class="actions"><button class="primary">Sign in with WHOOP</button></div>
</form>
<p><a href="/">Cancel</a></p>`
  );
}

export function confirmDisconnectPage(headers: Headers): Response {
  return page(
    "Disconnect WHOOP from Claude?",
    html`<p>This revokes the connector's access at WHOOP, deletes the saved WHOOP tokens and signs Claude out. Your WHOOP data isn't affected, and you can connect again later.</p>
<form method="post" action="/disconnect/confirm">
<div class="actions"><button class="danger">Disconnect</button></div>
</form>
<p><a href="/">Keep it connected</a></p>`,
    200,
    headers
  );
}

export function disconnectedPage(revoked: boolean, headers: Headers): Response {
  return page(
    "WHOOP is disconnected",
    html`<p>The saved WHOOP tokens are deleted and Claude's access is revoked.</p>
${
  revoked
    ? html`<p>WHOOP confirmed that it revoked this connector's access.</p>`
    : html`<p class="notice">WHOOP didn't confirm that it revoked access. To be sure, remove this app from the connected apps in your WHOOP account.</p>`
}
<p>You can also remove the connector in Claude's settings.</p>`,
    200,
    headers
  );
}
