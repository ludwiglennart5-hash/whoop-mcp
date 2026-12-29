# WHOOP connector for Claude

Ask Claude about your WHOOP recovery, sleep, strain and workouts. This is an unofficial, read-only connector that you run yourself on Cloudflare's free plan. Each copy serves one WHOOP account: yours.

Not affiliated with WHOOP or Anthropic.

## Set it up

You need a WHOOP account, a free [Cloudflare](https://dash.cloudflare.com/sign-up) account, a GitHub or GitLab account for the deploy button, and a Claude plan that allows custom connectors.

1. **Create a WHOOP app.** Sign in to the [WHOOP developer dashboard](https://developer-dashboard.whoop.com), create an app and fill in the form:

   | Field | What to enter |
   | --- | --- |
   | Name | Anything, such as `Claude Connector` |
   | Logo | Any square JPG or PNG |
   | Contacts | Your email address |
   | Privacy policy | `https://github.com/joshuayoes/whoop-mcp-cloudflare#privacy-and-security` |
   | Redirect URLs | `https://example.com/callback` for now. You'll replace it in step 3. |
   | Scopes | `read:recovery`, `read:cycles`, `read:sleep`, `read:workout` and `read:profile`. Leave `read:body_measurement` unchecked. |
   | Webhooks | Leave empty |

   Click **Create App** and keep the page open for the Client ID and Client Secret.

2. **Deploy.** Click the button and enter `WHOOP_CLIENT_ID` and `WHOOP_CLIENT_SECRET`.

   [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/joshuayoes/whoop-mcp-cloudflare)

3. **Set the callback URL.** In the [Cloudflare dashboard](https://dash.cloudflare.com), open **Workers & Pages** and your new Worker, then visit its address, which ends in `.workers.dev`. Copy the callback URL from that page. Then edit your WHOOP app, replace `https://example.com/callback` with it and save. The two must match exactly. The Worker's page also shows your connector URL and any missing settings.

4. **Add it to Claude.** Open [claude.ai/customize/connectors](https://claude.ai/customize/connectors) and choose **+ Add → Add custom connector**. Paste the connector URL, `https://<your-worker>/mcp`. If you see OAuth client settings, leave them as they are: your WHOOP Client ID and Secret don't go there. Click **Connect**, approve the request and sign in with WHOOP.

   On a Team or Enterprise plan, only an owner can add a custom connector. This is your health data, so a personal account is a better place for it.

5. **Make yourself the owner.** That first sign-in is refused on purpose, and the page shows your WHOOP user ID. In Cloudflare, open your Worker's **Settings → Variables and Secrets**, add a secret named `OWNER_WHOOP_ID` with that number, and deploy.

6. **Connect again** from Claude. This time it works.

Then ask something like "How did I sleep last night?" or "How has my HRV changed over the last three months?"

## What Claude can read

| Tool | What it returns |
| --- | --- |
| `get_daily_summary` | Recovery, sleep, strain and workouts for one day |
| `get_recovery` | Recovery score, HRV, resting heart rate, blood oxygen and skin temperature |
| `get_sleep` | Sleep stages, sleep needed, efficiency, consistency, respiratory rate and, if asked, naps |
| `get_activity` | Daily strain, and each workout's sport, duration, strain, heart rate and zones |
| `get_trends` | Daily values, weekly averages, low and high over 7 to 90 days |

Each call covers up to 90 days.

**Days follow WHOOP, not midnight.** A WHOOP day runs from one night's sleep to the next and takes the date you woke up on, in your local time. Just after midnight, "today" is still the day you haven't slept on yet.

**Gaps stay gaps.** Scores WHOOP hasn't finished are "pending" and days without data are listed as missing. Neither counts as zero or goes into an average. Today's strain is left out of averages too, because it's still adding up.

## Privacy and security

- Only the WHOOP account in `OWNER_WHOOP_ID` can connect. This is checked at sign-in and on every request. If it isn't set, everyone is refused.
- Only Claude on claude.ai or claude.com can connect, and you approve each connection first.
- Your health data passes from WHOOP to Claude and is never stored or logged by the Worker.
- WHOOP tokens are encrypted with a key derived from your WHOOP client secret.
- Worker logs are turned off, because they would record login codes. If you turn them on, expect that.

## Disconnect

Open your Worker's address and choose **Disconnect WHOOP**. After you sign in and confirm, it revokes access at WHOOP, deletes the saved tokens and signs Claude out. To remove everything, also delete the Worker and its KV namespace in Cloudflare, and your app in the WHOOP dashboard.

## If something goes wrong

| What you see | What to do |
| --- | --- |
| WHOOP shows a redirect error | The WHOOP app's redirect URL must exactly match the callback URL on your Worker's home page. |
| "This connector belongs to another WHOOP account" | Sign in to WHOOP with the owner's account, or correct `OWNER_WHOOP_ID`. |
| Claude says WHOOP needs to be reconnected | Disconnect and reconnect the connector in Claude. This also happens after you change the client secret, or if you don't use the connector for 30 days. |
| WHOOP's rate limit was reached | Wait as long as the message says. WHOOP allows 100 requests a minute and 10,000 a day. |

## Develop

```bash
npm install
npm run typecheck
npm test
```

The tests use a fake WHOOP with made-up data. To run the Worker locally, copy `.dev.vars.example` to `.dev.vars`, fill it in and run `npm run dev`. Claude can't reach a local Worker, but the pages work.

## Credits

The token store, key derivation, login state and deploy button setup are adapted from [grok-bot-whoop-connect](https://github.com/Edvin-Kjall/grok-bot-whoop-connect) by Edvin Kjall.

[MIT](LICENSE)
