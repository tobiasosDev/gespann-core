# Outside services: a fake by default, a key when the PR needs the real one

Some checks need something the copy does not have: a payment provider, a mail service, a third-party account, a Mac with Xcode. gespann handles each such service in one of two ways:

- **Fake (default).** The copy stands in for the service with a local fake that answers the way the real one does. Every PR is tested against it, with no account, no cost and no secret in the sandbox. What gets tested is the app's own code around the service: its pages, its state, its errors.
- **Key.** The project stores a key for the service. PRs that change the code that talks to the service then run against the real one; every other PR keeps the fake.

## Project roles

The web app and personal MCP tokens use the same project roles. Sign in again to refresh the permissions GitHub reports for your account. Only a repository admin can add a new GitHub project.

| Role | Who gets it | What they can do |
| --- | --- | --- |
| Read | Anyone with repository access through the GitHub App | View the project, its settings, runs, proof and release notes. |
| Run | Anyone with GitHub push access | Also start and rerun tests, draft, edit and publish release notes. |
| Manage | GitHub repository admins and the person who added the project, while they retain repository access | Also change setup, automatic testing, merge gates and project keys, and delete release notes. |

Account settings, including tester and tracker connections and sandbox limits, belong to the signed-in person. The local lite user manages their local projects. When a grant has no permission level, gespann asks GitHub when it needs the role, including for sessions and tokens created before an upgrade. It caches the answer until the next repository sync. If GitHub is unavailable, retry the action. On GitHub-only installations upgraded from a version that did not retain the GitHub credential, sign in with GitHub once when prompted. Existing personal and OAuth tokens then use the refreshed membership.

## How a fake comes about

When the tester is blocked because the copy lacks an outside service, it says so in the check's `fix`. gespann's repair then builds a fake for it, lists it in the recipe's `access` list and tests the PR again ([recipe.md](recipe.md)). The setup does the same for every provider it fakes from the start. A repair gives up (`cannot:`) only when not even a fake can stand in, such as physical hardware the app reads (a camera, a sensor).

The run page (under *Outside services*), the PR comment and `get_run` over MCP name every service the run faked and every one it reached with the project's key.

## The recipe's `access` list

```yaml
access:
  - name: MAC_PROVIDER_TOKEN          # the environment variable that carries the key
    about: Mac sandbox provider       # how the run page and the Setup page name it
    paths: ["orchestrator/src/sandbox/**", "src/server/macos.ts"]   # the code that talks to it
```

The scripts use the real service when `$MAC_PROVIDER_TOKEN` is set and the fake when it is not. gespann sets the variable only when all are true:

1. the project stored a key for it on its Setup page,
2. the PR changes a file matching `paths` (`git diff --name-only base...head`), and
3. the PR does not come from a fork.

Otherwise the variable is unset for every recipe command, even when the sandbox's own environment has it, so the fake runs.

## Recorded answers: gespann's proxy for HTTP APIs

A fake is easy for a payment or mail provider: the app needs an answer of the right shape. It is not for an API whose answer the app's behaviour depends on, such as an LLM, OCR or a search API. For those, give the `access` entry a `proxy`. gespann then starts a recording proxy for the service, and the app sends its calls there instead of to the provider:

1. A call with a recorded answer gets that answer. Recordings come from the repo (`recordings`) and from earlier calls in the same run.
2. A call without one goes to the real provider with the project's key, while the run's `budget` lasts. The run keeps replayable answers in `$GESPANN_OUT/recordings/<name>/`. Review these before adding them to the repo corpus for future runs.
3. Without a key, past the budget, or for a PR from a fork, the call fails with an error of type `gespann_replay_miss` or `gespann_budget` (HTTP 400, so no SDK retries it). Its request is left in `$GESPANN_WORK/misses/<name>/`, and the tester marks a check that depends on it blocked, not failed.

A PR that changes the service's code (`paths`) sends every call on its first attempt to the real provider when it has a key and budget, including with `live: never`. A retry after a recipe repair can replay eligible answers captured in the first attempt, if the provider address, authentication header and request matching rules still agree. These answers stay within the run.

```yaml
access:
  - name: ANTHROPIC_API_KEY            # the key's variable; the app gets a placeholder in it
    about: Anthropic (AI answers)
    paths: ["lib/ai/**"]
    proxy: anthropic                   # a preset: anthropic, openai, openrouter, mistral

  - name: SEARCH_API_KEY
    about: Search API
    paths: ["lib/search/**"]
    proxy:
      upstream: https://api.search.example/v2   # the provider's base address
      url: SEARCH_BASE_URL             # the variable the app reads for that address
      auth: bearer                     # bearer, or the header that carries the key (x-api-key)
      recordings: .gespann/recordings/search    # answers kept in the repo, replayed first
      budget: 50                       # real calls per run at most (default 50)
      live: miss                       # never: recordings only, even with a key
      ignore: [metadata.request_id]    # JSON body fields that differ between equal calls
```

The app reads the provider's address from `url` and its key from `name`. gespann sets `url` to the proxy (`http://127.0.0.1:<port>` plus the provider's path) and `name` to a placeholder, for every recipe command. The key goes to the proxy over a pipe and stays in its process: no recipe command, file or log gets it, and the proxy removes it from every recording. Code that runs as the same user could still read the proxy's memory, so the fork rules below stay as they are.

Two calls match by method, path, query, body and selected headers. Query parameter names can arrive in any order. Repeated values for the same name keep their order. JSON bodies are compared with sorted keys and without the `ignore` fields. The n-th identical call in a run gets the n-th recorded answer, or the last one once the sequence is exhausted. Older recordings without header metadata still replay for requests that have no header-aware recording for that method, path, query and body.

Header matching includes `Accept`, `Accept-Charset`, `Accept-Language` and `Content-Type`, as well as `API-Version`, `X-API-Version`, `Anthropic-Version`, `Anthropic-Beta`, `Anthropic-Workspace-Id`, `OpenAI-Beta`, `OpenAI-Organization` and `OpenAI-Project`. These can select a media type, feature set or account scope. Credential headers, including the configured `auth` header, are excluded. The proxy redacts credentials from request diagnostics. If doing so removes a forwarded query, body or matching header value, the request is eligible for a live call only, unless the recipe ignores the field or a released recording's original filename verifies the request. [HTTP content negotiation](https://www.rfc-editor.org/rfc/rfc9110.html#section-12), [Anthropic beta headers](https://platform.claude.com/docs/en/api/beta-headers), [OpenAI API errors](https://developers.openai.com/api/docs/guides/agents-api/errors).

The proxy records responses with `Vary` only when it can match every named header. It sends `Accept-Encoding: identity` to the provider, so `Vary: Accept-Encoding` can replay even from the released format. Older recordings that vary on client headers need to be recaptured. Requests with `Range` or conditional headers and responses with `Vary: *` or an untracked variant can be served live within the configured budget. Partial and conditional answers are ineligible for replay.

Calls have a 60-second deadline and a 16 MiB limit on each request and decoded response body. Server-sent events (SSE) are forwarded as they arrive and replay as a stream. If a stream hits a limit after it starts, the proxy closes it and discards the partial recording. Responses with status 401, 403 or 407 and recognized authentication errors in JSON or SSE are ineligible for replay, including from older recordings.

`proxy-events.jsonl` is a run artifact with timestamped `replay_miss`, `auth_failure`, `timeout` and `oversize` events. If the repaired attempt's result stands, `first-proxy-events.jsonl` keeps events from the first attempt. Each event gives the service, reason, request method and path, the active check's position in `progress.json` when the request began, and the closest recording if one exists. A replay miss with a successful live fallback or a fault unrelated to the check is informational.

### Setting it up (for agents)

1. Find the HTTP APIs the app calls whose answers shape what a user sees. Check that the app reads each one's base address from an environment variable; most SDKs do (`ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`). If not, make the address configurable, with the provider's address as the default, so production does not change.
2. Add the `access` entry with a `proxy` as above, and pass `url` and `name` through to the app in `env.up` (for Docker Compose, in the service's `environment`). The proxy listens on 127.0.0.1. For a container on Linux, use `network_mode: host` or arrange a route to that loopback listener. Set `proxy.ready` to a command that runs after `env.up` and only succeeds if the consumer can reach `/__gespann/health` on the proxy origin. For example, for a Compose service with Node and `SEARCH_BASE_URL` in its environment:

   ```sh
   docker compose -p "verify-$GESPANN_RUN" exec -T web node -e 'fetch(new URL("/__gespann/health", process.env.SEARCH_BASE_URL)).then(async r => { if (!r.ok || !(await r.json()).ok) process.exitCode = 1 })'
   ```

3. Record a starting set: run the app locally against `gespann proxy anthropic --recordings .gespann/recordings/anthropic --key-env ANTHROPIC_API_KEY`, click through the main flows, and commit the directory. Check it first: a recording holds the request and the answer, so leave out any call with personal data.
4. Store a test key with a small budget on the project's Setup page. Without one, the run replays and misses.

The run page, the PR comment and `get_run` show for each proxied service how many calls it replayed, sent to the real provider and could not answer.

## Storing a key

On the project's **Setup** page, **Outside services** lists every service of the recipe. A project manager pastes a key with **Store key** (at least 8 characters). gespann keeps it encrypted with `SESSION_SECRET`, the way it keeps agent keys, and never shows it again (only its last four characters, for keys of 16 characters or more). **Remove key** forgets it. The run page's link "Store a key" leads to the service's row.

Use a test account with a small budget. While a run that gets the key starts, the PR's own code runs as the sandbox's user and can read the key, just as it can read the agent's key. That is why a PR from a fork never gets a key (below).

## Pull requests from forks

gespann tests PRs from forks too, under these rules:

- **Every fork head waits for review.** GitHub must confirm the approver currently has write access to the base repository, or is the project creator with at least read access. The same rule applies to manual check overrides. Approval comments must name the full reviewed commit SHA. Its check `gespann/verify` stays pending, *Waiting for a maintainer: comment /gespann test <commit>*, and names the exact command for the current head, e.g. `/gespann test 3f2a…` with the full 40-character SHA. A person with that access reads that commit and comments the command. gespann approves and tests exactly that commit, and only while it is still the PR's head. If a maintainer sends a bare `/gespann test`, includes extra text, or names an older SHA, gespann replies with the exact command for the current head. If the head or target changes during the scan, review the updated PR and comment again. The next push from the fork waits again, and the check says the approval held for the earlier commit only. A label never approves fork code: it stays on the PR across pushes. *Rerun* on the run page and the MCP tool `rerun` refuse such a head with the same message.
- **Scanned before a maintainer reads it.** While an outside contributor's commit waits, gespann reads its diff and looks for code that reaches for sign-ins and keys (`~/.codex/auth.json`, gespann's agent key files, `gh` and cloud credentials, `/proc/*/environ`), pipes a download into a shell, opens a shell for someone outside, or decodes hidden code and runs it. Those make the commit *look malicious*. Reading every environment variable at once, sites often used to collect stolen data, bare IP addresses, long encoded blobs, minified code, install hooks in `package.json`, and changes to the gespann recipe, CI, Dockerfiles or build scripts make it *suspicious*, as do a file GitHub shows no diff for (binary or too large) and a PR with more files than GitHub lists (300). gespann reads the diff of exactly the waiting commit, so a push while it reads cannot swap what it scans. The findings, with links to the lines, go into the waiting check and, when there are any, into a PR comment. A suspicious commit starts with `/gespann test <commit>` as before. One that looks malicious does not: gespann replies with the findings, and a maintainer who read them comments `/gespann test <commit> anyway`. The scan reads text only: nothing of the PR runs and no agent reads it, so the diff cannot talk its way past it. It also cannot see everything, since code can be written so that no rule matches; it tells the maintainer where to look and does not replace reading. If GitHub does not answer, the check says the commit was not scanned.
- **A fresh sandbox.** Every fork run gets a new sandbox of its own, made with the project's current recipe, never reused and deleted when the run ends (pass, fail, error or cancel). Nothing flows back: when the tester was blocked by the copy and the agent fixes it, that fix holds for this run only and is never kept for the project. Nor is the agent's sign-in: the sandbox's sign-in file is deleted after each step, never read or stored.
- **No refresh token.** Every project sandbox gets an access-only copy of a Codex or Grok sign-in, built from an allowlist. For Codex that is `auth_mode`, the id and access tokens, the account id and `last_refresh`, with `OPENAI_API_KEY` and the refresh token empty. For Grok it is only the selected account's access token, its times and the account fields the Grok CLI needs to read the file (mode, user id, email, issuer, client id). The PR's code can neither keep a lasting credential nor spend the owner's one-time refresh token. The agent runs on the access token and never needs to refresh. Beforehand, where no PR code runs, gespann refreshes a sign-in that would not outlast the step: for Codex, an access token that runs out before the step's own time limit plus 2 hours, or a sign-in older than 7 days (Codex refreshes after 8); the orchestrator renews it directly at OpenAI. Grok is refreshed at xAI when it has less than 5 of its 6 hours left, or less than the step plus 2 hours. If the refresh fails but the stored token still outlasts the step, the step runs on it and gespann tries again an hour later. If not even a fresh token outlasts the step, the step does not start and the run says why; only a sign-in the vendor no longer accepts asks the owner to sign in again.
- **Never a key.** Every fork run uses the fakes for all outside services, whatever keys the project stored and whatever files the PR changes. The run page, the PR comment and `get_run` say the services were faked because the PR comes from a fork.
- **Only on isolated sandboxes.** A fork run starts only on a sandbox host that keeps projects apart (`docker` or `remote` sandboxes). An `ssh` host does not test fork PRs unless its operator allows it ([self-host.md](self-host.md#pull-requests-from-forks)).

On a branch in the same repository, `/gespann test` without a SHA starts or joins a test of the current head. A merge override always requires `/gespann approve <full commit SHA>`, including on same-repository PRs. Post either command as its own comment. If an authorized command is malformed or names a stale head, gespann explains why and gives the exact command for the current head.

What remains is the risk GitHub Actions has for outside contributors. A PR's code (a branch's, or an approved fork's) runs in its sandbox while the agent's credential is there for the tester, and it can read it:
- **Codex sign-in:** the access token. Whoever copies it can use the owner's ChatGPT plan until it runs out, up to the token's lifetime, which is days. Renewing the sign-in does not revoke it. They cannot renew it: the refresh token never enters the sandbox.
- **Grok sign-in:** the access token, for at most six hours (its whole lifetime) and usually less.
- **Agent keys on the model relay** (OpenRouter, Anthropic and xAI API keys, an instance's own Codex endpoint key): not the key. The sandbox gets a token that works only for the step's own model calls while the step runs ([tester model relay](self-host.md#tester-model-relay)). Whoever copies it can spend model usage through the relay until the step ends, nothing after.
- **Agent keys without the relay** (a Copilot token, a Claude subscription token, or any key on an instance without the relay): the key itself, which lasts until the owner revokes it. If that matters, use an API key on an instance with the relay, or revoke the key after a fork run you are unsure of.

Settings shows where this installation is configured to put a tester API key on each sandbox platform that serves the user. It says the key stays out of a platform only if every recently seen orchestrator serving that platform uses the relay. If any orchestrator seen in the last minute lacks relay version 1, Settings says the placement is unknown. An endpoint is shown as keyless only if all current orchestrators report that it uses no key. The server uses its own clock to date each heartbeat, and an open page drops the claim as soon as any heartbeat it relies on expires.

For an individual run, the job log gets one sentence each time the orchestrator writes a tester credential into the sandbox, naming it and what a copy can do (a key that works until revoked, a sign-in with its refresh token, an access-only copy that expires), or that a write failed partway and it may have been inside. Every such sentence goes into the run's `credential_note`, once each, and stays: a later attempt never takes one away. The orchestrator marks each attempt to write as under way before the credential leaves it, and records that attempt's outcome together with its sentence; a retry is an attempt of its own. `credential_record` is set when the run's job ends: 1 when every job of the run was run only by orchestrators that record this (each start and takeover), every credential write is accounted for and no attempt is still under way, so an empty note means nothing went in; empty (unknown) otherwise: an attempt never accounted for (the orchestrator stopped mid-write, or recording failed), an older orchestrator that held the job at any point, or an older orchestrator that ended it.

Approve only code you have read.

## What the key reaches

- The orchestrator writes the project's keys into the run's folder in the sandbox (mode 600) just before `gespann verify prepare` and passes the file with `--keys`. `prepare` reads it and deletes it at once. For a PR from a fork the file is empty and `prepare` gets `--fork`, which also ignores keys in its own environment.
- Only `prepare`'s commands get the key: `setup`, `services`, `flags.run`, `env.up` and `alongside`. The tester's agent, `env.down`, `cleanup` and `flags.switch` do not, so a flag switch that restarts the app restarts it without the key. The result then says that checks after a flag switch may have used the fake.
- Recipe and service logs replace recognized keys with a run-specific marker.
- `$GESPANN_WORK/access.json` records for each service whether this run used the real one and why, never the key. `finish` adds it to the result.

## GitHub checkout

Each clone or fetch gets a fresh GitHub App token with read access to the single repository the project tests. For direct GitHub checkouts the sandbox passes it to that Git command in memory, with hooks disabled and a clean Git configuration. [Operator-configured mirrors](self-host.md#github-checkout-transport) receive no GitHub token and cannot ask for a login, so any code in a sandbox that can reach a mirror can read everything it serves ([What a mirror exposes](self-host.md#what-a-mirror-exposes)). Gespann asks GitHub to revoke it as soon as the command ends, before checkout, merge or recipe commands. If revocation fails, the run logs a warning and GitHub expires the token within one hour of issue.

A process already running in a reused sandbox shares the sandbox account and may have access to the token during that command. Fork PRs start in a fresh sandbox and their code runs after the fetch.

## CI runners

`gespann verify prepare` without `--keys` takes the keys from its own environment, the way a CI runner sets secrets. The `paths` rule still applies: a PR that does not change the service's code runs against the fake.

## Credentials in test evidence

gespann filters credentials it hands out and common credential formats from run
text before it is stored or shared. This applies to background service logs and
to text that the worker uses for the verdict and the run page. Avoid printing
credentials in your app or recipe. Screenshots and recordings show the screen
as it appeared during the test. Keep credentials out of the test UI.

The runner keeps the prepare/finish protocol used by older workers. The updated
server filters existing text using available project credentials and the run's
encrypted journal. An older worker cannot supply a journal of past credentials.
The worker upgrade adds filtering before storage. Historical publications and
media require separate review. Only media explicitly referenced by the verdict
can be shared through the run link. Other originals require project access.


A long service log with an unfinished private-key block keeps ambiguous continuation
lines in a mode-0600 file inside a private run-work directory. Only ordinary
diagnostics return to the public log. The upgraded worker removes the work
files after collection. If guest cleanup fails, it marks the slot disposable
before releasing it and retries removal through the existing cleanup queue.
