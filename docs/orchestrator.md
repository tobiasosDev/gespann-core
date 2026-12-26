# Orchestrator

gespann runs as two services:

| Service | Language | What it does | Deploys |
|---|---|---|---|
| **UI** (`gespann serve`) | TypeScript | Web app, MCP endpoint, GitHub webhook, everything that talks to GitHub (checks, comments, merge gate), the server module (billing, pages) | often |
| **Orchestrator** (`gespann-orchestrator`) | Rust (`orchestrator/`) | The job queue, sandboxes and their setup (gespann install, screen, recording, Codex sign-in), every job step (setup, suggest, PR run, repair, Codex login), proof collection | rarely |

They share the SQLite database and the files under `DATA_DIR` (one volume, one host). The orchestrator
reaches the UI over an internal HTTP API for everything that needs GitHub or the server module.

A deploy of the UI does not touch a running test. A deploy or crash of the orchestrator does not end one
either: every long step runs as a background process on the sandbox host, and the next orchestrator picks
the job up where it was (see [Picking a job up again](#picking-a-job-up-again)).

The recipe runner inside the sandbox (`gespann verify prepare|finish`, prompts, recipe checks) stays the
TypeScript CLI shipped with the orchestrator. Set `GESPANN_REF` to explicitly install a different revision.

The UI runs no jobs itself: without the orchestrator, jobs stay queued and Settings refuses a Codex sign-in until it runs again.

## GitHub checkout

The orchestrator resolves [checkout transport settings](self-host.md#github-checkout-transport) from its environment at startup and selects the settings for the job's actual sandbox provider. Only the project's clone and fetch commands receive the allowlisted Git options. The repository keeps the canonical GitHub.com origin. System and global Git config stay disabled, the checkout config is rebuilt before network operations, and the fetch keeps hooks, redirects, and interactive credential prompts disabled.

The UI grants a fresh, repository-scoped read-only token. Git receives it only for direct GitHub HTTPS checkout. A configured mirror serves the same refs from its own base URL without receiving that token. The orchestrator requests revocation after each command, including a failed fetch.

## When a PR gets its verdict

A passing PR can receive its verdict while its job still holds the sandbox. If the only
remaining work is to take before pictures, the worker saves and reports the result with
the PR evidence first. It then checks out the tested base commit and takes the requested
pictures. The run page and the current PR comment get the new evidence when ready.
The job still uses sandbox time until cleanup. Failed checks that need confirmation and
speed comparisons always run before the verdict.

The base branch lacks the change, so a prepared step can fail there although its picture is right.
When the base test only takes before pictures, the worker calls `gespann verify finish --pictures`,
and the tester's answers need not match the results recorded in `progress.json`. All other rules
stay, and so does the check that each named screenshot exists. A base test that also confirms or
investigates a failure, or measures speed, never gets the flag. A runner that does not know the flag
ignores it. When no picture was kept, the job log says why.

The change clip, the clip of each flag state and the GIF show only the moments where the app is on the
screen and something happens. The clip plan (`src/verify/clip-plan.ts`) looks at the recording in
the sandbox and leaves out the empty desktop, a browser that still shows about:blank or its new-tab page,
and the time a page stands still or only counts down. The result of a check stays for at least 1.5 seconds.
When a check ran more than once, the clip shows its last time on the screen. A repeat by `curl` or in a
headless browser does not count. The whole recording starts at the app's first page and is otherwise uncut.

The plan reads the times in `work/footage.jsonl`, which `gespann batch` and `gespann progress` write, and the
recording's clock (`recording.mp4.start`, or the time before and after the recording). Without a plan the
job log says why, and a clip keeps the window from its first check to its last. The change clip and its GIF
then still skip long gaps between timed focus checks, and the stretches of more than two seconds in which
nothing on the screen moved. The clip therefore says nothing about how fast the app is.

The worker saves where each focus check starts in the finished clip (`progress.chapters`). The
run page jumps to those moments.

## Picking a job up again

Each job has a journal (`job_steps`): every step with side effects runs once under a fixed key, and its
result is stored. Each long command (copy up, tester, verdict, Codex setup and repair) is started under a
key, and its background process id is stored before the orchestrator waits on it. When an orchestrator
takes over a running job, it runs the job's code again from the top: finished steps return their stored
result at once, and the step that was running attaches to the background process that is still running
(or has finished meanwhile) instead of starting it again.

A job ends in one transaction with an `outbox` entry that tells the UI (`ended`, and `report` for a
run that failed), so the server module hears of every job and the PR of every failed run, also when the
UI is down right then or the orchestrator stops in between.

Only one orchestrator schedules jobs for a database at a time. It holds an exclusive OS file lock
next to the shared database through shutdown, including while paused. During a rolling update the replacement
waits for the previous process to drain. Stop any older orchestrator that predates the lock before starting
the first version with the lock. Recovery uses the same per-provider limits as new jobs.

Outbox delivery uses up to eight concurrent requests with a ten-second deadline each. Retries are
ordered within each job's billing events or each run's reports. A confirmed missing job or run leaves
a parked row with its last error for operators to inspect. Sandbox cleanup runs independently.

Leases: `jobs.owner` is the orchestrator instance, `jobs.heartbeat` its last beat (every 2 s). A job
whose owner has not beaten for 60 s is eligible for takeover. Until then, each job awaiting takeover
reserves one slot on its provider. Other jobs can start in the free slots. A running job left without
a task after a database error is picked up again on a queue pass, with its journal intact.
On SIGTERM the orchestrator stops claiming jobs,
stops its job tasks (their background processes keep running), clears its leases so the next instance
takes them over at once, and exits.

Project and device sign-in sandbox allocations are reserved before the provider is called. Docker and
SSH use that reservation as the sandbox name and can recover an allocation after an interrupted write
or lost response. Remote adapters need [recoverable creates](remote-sandboxes.md#recovering-an-interrupted-allocation)
to recover the original sandbox. With other remote adapters, an interrupted job resumes with a
replacement sandbox and the unconfirmed allocation key stays in the orchestrator log for cleanup.
When the original provider is reachable, the worker uses it to delete abandoned allocations and
retired slots. If the provider is removed from the configuration, its records remain for cleanup
once it is reachable again.

## Internal API (UI side)

The server authenticates requests under `/internal/` with a bearer token.
Set distinct random `GESPANN_CONTROL_TOKEN` and `GESPANN_CHECKOUT_TOKEN` values
of at least 32 characters on the server and orchestrator. The checkout token
covers only issuing and revoking repository tokens and creating local bundles.
The control token covers job and run coordination.

For an existing installation, first deploy the server with the two tokens and
`GESPANN_ALLOW_LEGACY_INTERNAL_TOKEN=1`. Then deploy the orchestrator with both
new tokens. Once all workers have switched and you have verified checkout and
admission, explicitly set `GESPANN_ALLOW_LEGACY_INTERNAL_TOKEN=0` on every
server. Keep this value and both credentials configured. Adding scoped credentials
alone preserves compatibility with the running worker. An installation that omits both scoped settings
still uses the legacy bearer derived from `SESSION_SECRET`. When the server
uses the generated local secret, requests also require a loopback Host header.
Keep Docker-network HTTP on the same isolated host. Use a verified HTTPS
endpoint across hosts.

The orchestrator calls `UI_URL` (default `BASE_URL`). Ordinary calls retry with backoff while the UI
is down, up to 20 minutes per call. Each outbox delivery for an ended job or run report makes one
request with a ten-second deadline. The durable outbox row schedules later attempts.

| Call | Body | Answer | Does |
|---|---|---|---|
| `POST /internal/jobs/:id/admit` | – | `{ "refused": string \| null, "later"?: true }` | The server module's `admit` (null without one). `later`: the module said wait; the UI already put the job back into the queue (`not_before`, `waiting`), and the orchestrator ends its pass on it without keeping the answer. A module error answers `{ "refused": "<name> could not check this job: <message>" }`. |
| `POST /internal/jobs/:id/ended` | – | `{}` or 503 | The server module's `jobEnded`, once per job: `jobs.ended_noted` is set after it went through, so a second call does nothing; 503 when it failed (the orchestrator sends it again). |
| `GET /internal/runs/:id/pull` | – | `{ "pull": { "state": "open"\|"closed", "merged": bool, "head": sha } \| null }` | The run's PR on GitHub; null when GitHub does not answer. |
| `POST /internal/runs/:id/skip-closed` | – | `{ "skipped": bool }` | Under the PR lock: `skipClosedRuns` for this run when the PR is still merged or closed; `false` when it reopened or GitHub did not answer (the run goes ahead). |
| `POST /internal/runs/:id/ci-decision` | `{ "jobId", "protocol": 2 }` | `{ "kind": "go", "note"?: string }`, `{ "kind": "wait", "ms": number, "line": string }`, or `{ "kind": "skip", "reason": string, "blocked"?: true, "failed"?: CheckIdentity[] }` | Reads the other checks. The job owner applies the result under its lease: `blocked` saves BLOCKED instead of SKIP, `failed` the failed checks that CI recovery waits for. Without `"protocol": 2` it answers and acts like `/await-checks`. |
| `POST /internal/runs/:id/await-checks` | `{ "jobId" }` | `{ "step": "go"\|"later"\|"skipped" }` | Previous worker protocol. The server applies waits and skips. Kept for one release. |
| `POST /internal/runs/:id/check` | `{ "title", "summary" }` | `{}` | Moves the run's GitHub check to in progress with this text (nothing without a check). |
| `POST /internal/projects/:id/git-token` | – | `{ "token" }` | A fresh installation token scoped to read the project's repository. |
| `POST /internal/git-token/revoke` | `{ "token" }` | 204 | Revoke the checkout token after its Git command. |
| `GET /internal/runs/:id/context` | – | `{ "prText", "issues": [{ref,title,url,body}], "issuesMd", "unread": string \| null }` | PR title and body as the tester reads them (`# title\n\nbody\n`), the issues it resolves, `issuesText(issues)`, and the note when GitHub did not list them. |
| `POST /internal/runs/:id/report` | `{ "jobId", "judged": Judged \| null, "files": string[] }` | `{}` | Gate, check and PR comment for the run as the database has it now (outcome, error, conflict). Lines for the job log go into `jobId`'s log. |
| `POST /internal/projects/:id/bundle` | – | `{ "file" }` | Lite only: `git -C <source> bundle create <DATA_DIR>/projects/<id>/source.bundle --branches` (written under a temporary name, then renamed), the file's absolute path. 409 for a GitHub project, 502 `{ "error" }` when git fails. |

During a rolling upgrade, the worker uses `/await-checks` if `/ci-decision` returns 404. A worker that does not send `"protocol": 2` gets the `/await-checks` answer from `/ci-decision` as well: the server applies the wait or the skip (BLOCKED, failed checks) under that worker's claim and answers the same terminal result again when the worker retries. CI decisions therefore work with the server or the orchestrator upgraded first ([Upgrading](self-host.md#upgrading)).

On admission the worker journals whether it measures sandbox intervals. At job end a module receives the measured intervals, including an empty list for a start that never reached a sandbox. An older worker's first journaled sandbox process confirms use but has no duration. In that case the server delivers `sandboxReady` using the first observed process time, then sends one interval from that process until the test finished (the earlier of run and job finish, or job finish alone for jobs without a run). Its duration is null if the job restarted or another worker took it over. Module callbacks must tolerate replay after a restart.

The orchestrator also writes `settings.orchestrator` = `{"kind","parallel","why","providers","instance","beat"}`
every 10 s. `kind`, `parallel` and `why` are the default provider's (`SANDBOX_PROVIDER`); `providers` lists
every provider as `{"spec","platform","kind","parallel","why","logins","default","forks","available"}`, with the lower-case eligible logins from
`SANDBOX_PROVIDER_BY_USER` and the single-owner restriction on shared providers. `platform` is `linux`, or
`macos` for `SANDBOX_PROVIDER_MACOS`. `forks` follows the [sandbox isolation policy](self-host.md#pull-requests-from-forks). The UI starts no fork run for an owner whose
provider says false (or nothing), and the orchestrator fails a fork run (`runs.fork = 1`) on such a provider itself. Providers start independently and repeat failed startup probes. An unavailable provider publishes
`available: false` and zero capacity. Its own jobs and sign-ins stay queued, and other providers can start work.
The UI reads the number of the Linux provider that serves a user for
Settings → Sandboxes, offers macOS on a project's Setup page while a `macos` provider is listed, and treats the orchestrator as present (Codex sign-in possible) while `beat` is
younger than 60 s.

The server module's per-owner cap (`jobCap`, e.g. a plan's parallel tests) cannot be asked from the
orchestrator: the UI writes it to `users.job_cap` every 10 s, and the orchestrator starts no job of an
owner who already runs that many. Its `priority` goes to `users.job_priority` the same way. The orchestrator
takes queued jobs by priority (higher first), then the owner with fewer running jobs, then the oldest.

PRs waiting for upstream CI use a separate pool of up to eight preflight jobs per orchestrator.
They hold neither a sandbox lane nor an owner sandbox slot. Concurrent reads of the same commit's
checks share one upstream request sequence. **Check run** and **Commit status** webhooks invalidate
readiness for that repository and commit. Completions also wake scheduled CI waits. Existing GitHub Apps
can subscribe to these events in their app settings. Readiness expires after 10 seconds and is refreshed
in preflight. The sandbox claim checks readiness and both per-owner caps in the same transaction.
Polling continues with staggered retries when no webhook arrives. The server module still makes its
admission decision when a sandbox has room. If the UI offers the read-only CI decision endpoint,
the worker applies its decision under the current job lease. Older UIs use the existing await-checks endpoint.

During a rolling upgrade, old orchestrators continue to check upstream CI themselves and use their existing
owner-cap behavior until they stop.

Agent provider: `users.agent` is `codex` (the ChatGPT plan), `openrouter`, `claude`, `copilot` or `grok`. The UI checks an OpenRouter key with
OpenRouter and stores it sealed in `users.openrouter_key` (same scheme as `codex_auth`), with `openrouter_model` and its
`openrouter_context`. Each job decides its agent once (journal step `agent`, so a takeover keeps it) and runs every
Codex step through `delivery::route` and `codex::with_route`: the Codex sign-in, or the OpenRouter key in the sandbox for the length of the step
(see `orchestrator/src/codex.rs`). Claude Code, Copilot and Grok keep their sealed key, its label and an optional
model in `users.<agent>_key`, `_label` and `_model`; their steps run `gespann agent <agent>` (src/verify/agents.ts) with the
key in `~/.gespann-agent-key` for the start of the step. Copilot and Grok also sign in with a device code
(`<agent>_login_state` pending → the orchestrator's `agent_auth::run_agent_login`, progress in `<agent>_login`): Copilot's
token lands in `copilot_key`, Grok's auth.json sealed in `grok_auth`, which `with_grok_auth` refreshes and writes into the
sandbox for a step. `AGENT_READY` (in both `db.ts` and `db.rs`) says whether an owner's agent can run;
setup, suggest and the automatic first setup wait for it.
Every tester credential goes into a sandbox through `delivery::deliver` alone, and only as a `Direct` that
`delivery::decide` made because the [tester model relay](self-host.md#tester-model-relay) does not carry
it there; otherwise the sandbox gets the step's relay token (`orchestrator/src/delivery.rs`). A test lists
every other sandbox write, so a new credential path cannot go around it.

Codex sign-in: the UI only sets the user's `codex_state` to `pending` (`codex_login` null). The
orchestrator runs the sign-in for every pending user and writes `codex_login`, then `codex_auth`
(AES-256-GCM with a key from `SESSION_SECRET`, see `orchestrator/src/codex.rs`) or `failed`. The UI does
not fail pending sign-ins when it starts.

### Lite projects

A lite project ([lite.md](lite.md)) is a git repository on the host: `projects.source` is its absolute
path (null for a GitHub repository), `installation_id` and `repo_id` are 0, `repo` is `local/<folder>`.
Its runs test a branch: `runs.branch` names it, `runs.pr` is a stable number per branch, `runs.summary`
holds the calling agent's summary (the PR text), `check_run_id` stays null. The orchestrator never asks
for a git token for them: it asks for the bundle, copies the file into the sandbox and fetches
`+refs/heads/*:refs/remotes/origin/*` from it. A lite project gets no separate setup job: its first run
prepares the environment (`auto_setup` skips projects with a `source`). The UI answers the other calls without GitHub:

| Call | Lite answer |
|---|---|
| `GET /internal/runs/:id/pull` | `{ "pull": null }` |
| `POST /internal/runs/:id/skip-closed` | `{ "skipped": false }` |
| `POST /internal/runs/:id/ci-decision` | `{ "kind": "go" }` |
| `POST /internal/runs/:id/await-checks` | `{ "step": "go" }` |
| `POST /internal/runs/:id/check` | `{}`, nothing sent |
| `GET /internal/runs/:id/context` | `{ "prText": "# <title>\n\n<summary>\n", "issues": [], "issuesMd": "", "references": [], "unread": null }` |
| `POST /internal/runs/:id/report` | `{}`: no check, no comment, no gate |
| `POST /internal/projects/:id/git-token` | 409 |
| `POST /internal/jobs/:id/admit` | as for any job; a server module's `admit` sees the repository as private, without asking GitHub |

## In-sandbox CLI used by the orchestrator

- `gespann verify recipe --recipe <file>` prints one JSON line: `{"ok":true,"timeout":<minutes>,"prompt":<path|null>}` or `{"ok":false,"error":"…"}`. Exit 0 either way. The timeout is at most `RECIPE_MAX_MINUTES` (the orchestrator passes its own, default 120); a recipe that asks for more gets the maximum and a `"notes":["…"]` entry that the job log repeats. The orchestrator clamps the answer again, since it comes from the sandbox.
- `gespann verify prompt <tester|base|setup|repair|suggest|release> --input <file.json>` prints the prompt. The input
  matches the corresponding prompt type in `src/verify/prompt.ts`. Tester input uses
  `recipeFile` instead of an inline `recipe`.
- A runner that can repair startup includes `startupRepair: true` with a failed `prepare` and a structured `prepareFailure`. The worker requires the matching protocol 2 finish receipt and clean teardown before repair. Older runners keep reporting the original failure.
- During startup repair, `gespann verify recipe` also takes `--startup-original <file>`. The worker requires `startupChecked: true` before retrying. This confirms the recipe comparison ran and accepted the changes. The full test still has to run.

## Health and readiness

- The UI's `GET /healthz` shows that the UI is serving requests.
- The UI's `GET /readyz` answers 200 when its database answers, an orchestrator heartbeat is under a minute old and no running job's lease is more than 5 minutes old, otherwise 503. In Lite it checks the local orchestrator instead.
- The orchestrator's `GET /healthz` shows that its HTTP listener is up.
- The orchestrator's `GET /readyz` answers 200 (`ready`) after a successful queue tick with the scheduler lock held and at least one connected sandbox provider. It answers 503 while waiting for the queue or a provider, and during shutdown. Check the orchestrator log and provider availability in the heartbeat when diagnosing a provider outage. Keep the health port private.
- With Docker, use `docker image inspect` against the orchestrator's engine to verify the configured sandbox image. A complete sandbox run also checks provisioning, runtime tools and tester sign-in.

The UI uses the heartbeat in the shared database to show whether the orchestrator is present. To inspect it locally or in the UI container, run the following with `DATA_DIR` set to the shared directory:

```bash
node --input-type=module -e '
  import { DatabaseSync } from "node:sqlite";
  const db = new DatabaseSync(process.env.DATABASE_PATH || `${process.env.DATA_DIR}/gespann.sqlite`, { readOnly: true });
  const row = db.prepare("select value from settings where key = ?").get("orchestrator");
  if (!row) throw Error("No orchestrator heartbeat");
  const { beat, providers } = JSON.parse(row.value);
  console.log({ beat, providers: providers.map(({ spec, platform, available }) => ({ spec, platform, available })) });
  const time = typeof beat === "number" ? beat : Date.parse(beat);
  if (!Number.isFinite(time) || Date.now() - time >= 60000) throw Error("Stale orchestrator heartbeat");
'
```

## Running it locally

Use Node 22.18 or newer, Rust, and a Docker engine you can access. Run these commands from the source checkout:

```bash
npm ci
npm run build
cargo build --release --manifest-path orchestrator/Cargo.toml
docker build -f orchestrator/sandbox.Dockerfile -t gespann-sandbox .
export DATA_DIR="$(mktemp -d)"
export NODE_ENV=development PORT=3000 HEALTH_PORT=3001
export BASE_URL=http://localhost:3000 UI_URL=http://127.0.0.1:3000
export SESSION_SECRET=$(openssl rand -hex 32)
node dist/bin.js serve &
ui_pid=$!
SANDBOX_PROVIDER=docker SANDBOX_IMAGE=gespann-sandbox \
  "${CARGO_TARGET_DIR:-orchestrator/target}/release/gespann-orchestrator" &
orchestrator_pid=$!
```

Once both have started, check them from that shell:

```bash
curl -fsS http://127.0.0.1:3000/healthz
curl -fsS http://127.0.0.1:3001/readyz
docker image inspect --format '{{.Id}}' gespann-sandbox
# Stop the smoke test when done.
kill "$ui_pid" "$orchestrator_pid"
wait "$ui_pid" "$orchestrator_pid"
rm -rf "$DATA_DIR"
```

See [the Docker quickstart](self-host.md#run) for GitHub setup and an HTTPS deployment. The provider variables are listed under [Sandboxes](self-host.md#sandboxes).

## Running it

```
cargo build --release --manifest-path orchestrator/Cargo.toml
DATA_DIR=/data SESSION_SECRET=… BASE_URL=https://gespann.example.com SANDBOX_PROVIDER=ssh SANDBOX_TRUSTED_OWNER=… SSH_HOST=… \
  orchestrator/target/release/gespann-orchestrator
```

It reads `DATA_DIR`, `SESSION_SECRET` and `BASE_URL` like `gespann serve`, the sandbox variables
(`SANDBOX_PROVIDER` docker, ssh or remote, `SANDBOX_PROVIDER_BY_USER`, `SANDBOX_*`, `SSH_*`,
`SANDBOX_REMOTE_URL`, `SANDBOX_REMOTE_TOKEN`, `MAX_PARALLEL_JOBS`, `GESPANN_REF`, and for macOS projects
`SANDBOX_PROVIDER_MACOS` with the same variables prefixed `MACOS_`), plus
`UI_URL` and `HEALTH_PORT` (default 3001). `GET /healthz` reports process liveness. `GET /readyz` returns
200 when the queue has a working database, holds the scheduler lock and has at least one connected provider.
It returns 503 while the queue is waiting or draining. With Docker: [self-host.md](self-host.md#run).

The web service commits a queued run and its worker job together. After a restart it restores queued runs left without a job by older versions. For fresh legacy runs, GitHub check recovery gives the previous server two minutes to finish its request. Recovery finds checks by the run URL, then publishes any verdict or cancellation already saved.

Webhook deliveries for connected projects are stored before acknowledgement. Ordinary PR comments are ignored. Failed deliveries are retried after a restart. The server discards payloads when a delivery succeeds or runs out of retries. It keeps each delivery's ID (for logs and GitHub's redeliveries) and the SHA-256 of its signed body for 30 days: the same signed body under another delivery ID is acknowledged and ignored. GitHub's signature carries no time, so a pull request or comment event whose own last update is older than those 30 days is ignored too; together they cover a replay at any age.

A saved verdict queues publication to GitHub in the same SQLite transaction. The web service retries a failed check or PR update without holding a sandbox. The web service stops after 12 attempts or when GitHub permanently rejects the update. If publication stopped while the run was queued, finishing the run starts a fresh set of attempts for its verdict. The run page shows the error so an operator can resolve it and rerun the test.

Scoped requests carry a 30-second proof of their route, assignment and body (the SHA-256 of the exact body
bytes as a fifth element; the server checks it when present and still accepts an older worker's proof
without it). A job
must still own the lease for the target project or run. Queued publication and
billing events use their own outbox assignment. Server and worker keep the same
instance key. During a rolling server upgrade, leave existing credentials in
place until all replicas have updated. Change worker credentials only after
that, and disable legacy access after the last old worker exits.

Use verified HTTPS for worker endpoints across hosts. For services on one
machine, set `GESPANN_SAME_HOST_HTTP_ORIGIN` to the exact private HTTP origin
(scheme, hostname and port). Loopback HTTP works without a setting.
