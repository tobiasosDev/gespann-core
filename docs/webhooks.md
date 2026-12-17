# Webhooks

A project can send a short JSON summary to an address of yours when a run ends. Use it to post the verdict into a chat, open a ticket, or start your own automation.

## Set it up

Open the project, then **Setup → More settings → Webhook**. Only people who may change the project's setup can add or change it.

1. Paste the address that receives the webhook. It must start with `https://` and point at a public address.
2. Choose the outcomes that send a webhook. The default is **Failed** and **Blocked**; **Passed** and **Skipped** are optional.
3. Click **Add webhook**. gespann shows the signing secret once. Copy it to your receiver; gespann does not show it again. **New secret** makes a new one and the old one stops working.
4. Click **Send test**. The page shows when it was sent and what the receiver answered.

The address is stored encrypted, like the project's keys, because its path often holds a token. The page shows only its host.

## What gespann sends

One `POST` per run that ended with a verdict whose outcome you chose. Runs that gespann could not test, runs with a merge conflict and cancelled runs send nothing.

```http
POST /your/path HTTP/1.1
Content-Type: application/json
User-Agent: gespann-webhook/1
X-Gespann-Event: run.finished
X-Gespann-Delivery: 7f0c5c1e-5b2f-4d0f-9a0e-3c1f2a9d8e11
X-Gespann-Timestamp: 1765000000
X-Gespann-Signature: v1=5d7c…
```

```json
{
  "version": 1,
  "event": "run.finished",
  "delivery": "7f0c5c1e-5b2f-4d0f-9a0e-3c1f2a9d8e11",
  "sent_at": "2026-12-06T08:26:40.000Z",
  "outcome": "FAIL",
  "repo": "acme/shop",
  "pr": { "number": 42, "title": "Add checkout", "url": "https://github.com/acme/shop/pull/42" },
  "head": "3f2c…",
  "base_ref": "main",
  "checks": { "passed": 5, "failed": 1, "blocked": 0, "not_applicable": 1 },
  "issues": [{ "kind": "check_failed", "text": "The pay button charges the card" }],
  "run_url": "https://app.gespann.app/runs/1234"
}
```

| Field | Meaning |
|---|---|
| `version` | The payload's version. Fields are only added within a version; a breaking change gets a new number. |
| `event` | `run.finished`, or `webhook.test` for **Send test**. A test also carries `"test": true` and the newest run with a verdict, or a sample when there is none. |
| `delivery` | One id per event. Retries of the same event keep it, so a receiver can drop duplicates. A resend after a restart gets a new one; see [Delivery](#delivery). |
| `outcome` | `PASS`, `FAIL`, `BLOCKED` or `SKIP`. |
| `pr.url` | `null` for a local repository (Lite). |
| `checks` | How many of the tester's checks passed, failed, were blocked or did not apply. |
| `issues` | What failed or was blocked, first things first: at most 10, each text at most 300 characters. A failure that also happens on the base branch is left out, unless it is why the run is BLOCKED (the change could not be shown). `kind` is the same as `issues` in the MCP tool `get_run`. |
| `run_url` | The run page with screenshots and the recording. |

## Check the signature

`X-Gespann-Signature` is `v1=` followed by the hex HMAC-SHA256 of `<X-Gespann-Timestamp>.<raw body>`, keyed with the signing secret. Compute it over the raw bytes before you parse the JSON, compare in constant time, and reject a timestamp more than five minutes from your clock so an old request cannot be replayed.

```js
// Node 22+, no dependencies: node receiver.mjs
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const SECRET = process.env.GESPANN_WEBHOOK_SECRET;

createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    const ts = req.headers["x-gespann-timestamp"] ?? "";
    const expected = `v1=${createHmac("sha256", SECRET).update(`${ts}.${body}`).digest("hex")}`;
    const given = String(req.headers["x-gespann-signature"] ?? "");
    const fresh = /^\d+$/.test(ts) && Math.abs(Date.now() / 1000 - Number(ts)) < 300;
    // Check the format first: equal lengths in bytes, so timingSafeEqual cannot throw.
    const valid = /^v1=[0-9a-f]{64}$/.test(given) && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
    if (!fresh || !valid) return res.writeHead(401).end();
    const event = JSON.parse(body);
    console.log(event.outcome, event.repo, `#${event.pr.number}`, event.run_url);
    res.writeHead(204).end();
  });
}).listen(8080);
```

## Delivery

- Answer with a 2xx status within 10 seconds. Do slow work after you answered.
- When the receiver cannot be reached, times out, or answers 408, 429 or 5xx, gespann tries again after 2 and then 8 seconds: three tries at most. Other answers are not retried. **Send test** tries once.
- gespann does not follow redirects. Enter the address the redirect points to.
- A receiver that is down never holds up or fails the run, its check or its comment.
- At least once: gespann keeps a finished run in its queue until its delivery is done, so a restart in between sends it again with a new `delivery` id. Treat the run (the id at the end of `run_url`) together with `head` as the key that makes a repeat harmless. While a receiver is down, at most 5,000 finished runs wait; older ones are dropped.
- **Send test** is refused with "too many test messages" when four are under way on the server at once; try again a minute later.
- gespann sends only over https and only to public addresses. It checks the address before each delivery and again when it connects, so a name that changes to a private address is refused. On your own instance, `WEBHOOK_ALLOW_PRIVATE=1` allows addresses in your network, also over http ([self-hosting](self-host.md)).

## For server modules

A [server module](self-host.md#server-module) gets the same summary in `runEnded(end)`, with `projectId` and `repo` (camel case: `runId`, `outcome`, `pr`, `head`, `baseRef`, `checks`, `issues`, `runUrl`). It comes once per run that ended with an outcome, also when the PR's CI ended the run before any job ran, whatever outcomes the project webhook sends.
