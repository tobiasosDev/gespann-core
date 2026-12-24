# Remote sandboxes: the HTTP protocol

`SANDBOX_PROVIDER=remote` makes the orchestrator call a sandbox service over HTTP for every sandbox operation, so sandboxes can live anywhere an adapter of yours can reach: a cloud VM vendor, Kubernetes, a pool of machines. gespann ships no adapter; you write one that answers the calls below. Set it up: [self-host.md](self-host.md#remote). A service that makes Macs for iOS apps answers the same calls; the orchestrator reaches it through `SANDBOX_PROVIDER_MACOS=remote` and the `MACOS_` variables ([self-host.md](self-host.md#macos)).

## Basics

- Base URL `SANDBOX_REMOTE_URL`; every path below is relative to it.
- Every request carries `Authorization: Bearer <SANDBOX_REMOTE_TOKEN>`. Answer 401 to anything else.
- JSON in and out (`content-type: application/json`), except `download`.
- Every request also carries `x-gespann-assignment: <payload>.<tag>`, a proof a service can check to know which job sent it. `payload` is base64url (no padding) of the JSON array `[assignment, until, method, path, body]`: the job (`["job", id, worker, restarts]`) or `["maintenance"]`, a Unix time at most 30 seconds ahead, the HTTP method, the path as sent, and the lowercase hex SHA-256 of the exact body bytes (of no bytes for a request without a body). `tag` is the lowercase hex HMAC-SHA256 of `gespann-request-v1:<SANDBOX_REMOTE_TOKEN>:<payload>` keyed with `SESSION_SECRET`. Orchestrators before the body hash send four elements; a service that checks the fifth should accept four until every worker sends five, then require it.
- An error answers a non-2xx status with `{ "error": "…" }`. The message lands in the job log users read, so keep vendor secrets and internals out of it.
- 404 means "gone": a sandbox that no longer exists, a file that is not there. The orchestrator then makes a new sandbox, or treats the file as missing.
- 503 means "not now, nothing ran": the orchestrator sends the same request again with backoff for up to 10 minutes, as it does while the service does not accept connections (a deploy). Answer 503 only when the request started nothing, so a retry never makes a second sandbox or starts a command twice. 429, 502 and 504 are retried the same way for `GET` and `DELETE` only; a `POST` or `PUT` that gets one fails, since a proxy may send them after the service already acted. A GET also retries if the service disconnects midway through the request or response, including its body. A mutation with an interrupted response fails because it may already have run.
- Sandbox ids are yours: any string up to 200 characters; the orchestrator stores it and percent-encodes it in paths.

## Calls

| Call | Body | Answer | Does |
|---|---|---|---|
| `GET /info` | – | `{ kind, home, maxJobs?, pollSeconds?, retainedProjectSlots?, jobScript?, testerNote? }` | Read once at startup. `kind`: the name users see in job logs ("created sandbox … (cloud)"). `home`: the sandboxes' home directory, absolute, the same for all. `maxJobs`: how many jobs the orchestrator runs on this service at once (`MAX_PARALLEL_JOBS` overrides it; without either, 2). `pollSeconds`: poll running processes no more often than this (default 2 s), which keeps the request rate down with many jobs. `retainedProjectSlots`: how many pooled non-fork project sandboxes the orchestrator may retain per project between jobs on Linux (default `1`, clamped to `1..=2`; ignored on macOS and non-remote providers). `jobScript`: a shell script run in the sandbox before every job, after gespann is installed (it may write `export` lines to `$HOME/gespann/env.sh`, which every recipe and Codex command sources). `testerNote`: text added to the tester, setup and repair prompts, e.g. how to drive the sandbox's browser. |
| `POST /sandboxes` | `{ name, purpose: "project"\|"login", labels: {…}, ttlSeconds: number\|null }` | `{ id }` | Makes a sandbox. `project`: it builds and runs the app, kept between jobs. `login`: it only runs `codex login`, removed after it. `ttlSeconds` null: no auto-delete. |
| `GET /sandboxes/:id` | – | `{ state }` or 404 | Exists? Any 2xx means yes. |
| `POST /sandboxes/:id/running` | `{}` | `{}` | Starts or resumes the sandbox and answers once it runs commands. May take minutes. Every run calls it again before the copy comes up, after it wrote the screen it needs to `<home>/.gespann-screen` (`WxHx24`, enough to show every screen size the project tests side by side) or removed that file (no sizes: the sandbox's own screen). A service whose screen can change size sizes it then, so the recording and each size's cut-out keep full resolution; one that cannot keeps its screen, and the sizes come out smaller. |
| `POST /sandboxes/:id/keep-alive` | `{}` | `{}` | Called every 10 minutes while a job waits on a long command: push any idle timer out. |
| `POST /sandboxes/:id/stop` | `{ immediate?: true }` | `{}` | The job is done; the sandbox may stop but keeps its disk (checkout, images, caches). Services that keep a primary sandbox warm-idle should still stop immediately when `immediate: true` is sent (used when `retainedProjectSlots > 1` for retained secondary slots, forks and overflow slots so they pay no idle VM time and their stopped disks can seed caches). |
| `DELETE /sandboxes/:id` | – | `{}` or 404 | Deletes it for good. |
| `POST /sandboxes/:id/exec` | `{ command, timeoutSeconds }` | `{ exitCode, stdout, stderr, timedOut }` | Runs `command` with `bash -c` in `home` and waits. `timedOut: true` when it ran out of time (killed). |
| `POST /sandboxes/:id/processes` | `{ command }` | `{ pid }` | Starts `command` in the background, detached, and answers its id (a positive integer). It has to outlive this request and any restart of the adapter or the orchestrator. |
| `GET /sandboxes/:id/processes/:pid?tailBytes=N` | – | `{ state: "running"\|"exited"\|"lost", exitCode, stdout, stderr }` | The process and the last `N` bytes of its output. `lost`: no exit code and not running (the sandbox restarted under it). |
| `DELETE /sandboxes/:id/processes/:pid` | – | `{}` or 404 | Kills it. |
| `GET /sandboxes/:id/file?path=P` | – | `{ content }` or 404 | A text file. |
| `PUT /sandboxes/:id/file` | `{ path, base64 }` | `{}` | Writes a file (parent directories exist), replacing it. |
| `GET /sandboxes/:id/download?path=P` | – | the raw bytes | A file of any size and type (screenshots, the run's video). |
| `POST /sandboxes/:id/recording` | `{ file }` | `{}` | Starts recording the sandbox's screen to an mp4 at `file`. An error says why there is no recording; the run goes on without one. Write the first frame’s Unix timestamp in seconds (fractional seconds allowed) to `<file>.start`, using the sandbox clock. Gespann cuts the clip of the change, the flag clips, the GIF and the per-size videos by it: it aligns that timestamp with the times of the checks and the mirror’s layout changes, and scales the crop to the recording’s resolution. Without the file, clips can be off by up to a second. For older realtime recorders, Gespann samples the sandbox clock before starting and after stopping the recorder and uses the video stream’s duration to bound the first frame. This fallback uses the Linux sandbox’s `date +%s.%N` and `ffprobe`. The cut-outs show the full screen whenever the mirror’s geometry is missing or could have changed within the clock bounds. |
| `DELETE /sandboxes/:id/recording` | – | `{}` | Stops it and finishes the file. |

## Cancellation and timeouts

A process deadline or a cancel interrupts status requests and progress callbacks. Process kills
have their own five-second confirmation budget.

A cancelled or superseded run stops its tester and takes its copy down as usual. If the adapter
stops answering during that teardown, the worker allows up to one minute for it. The run then
waits up to five seconds for its sandbox stop acknowledgement, the same budget as a process kill,
and frees its lane. A stop this run already saw confirmed, with nothing started since, is not sent
again.

A sandbox whose stop is still unanswered stays out of the pool, in the same cleanup quarantine as a
failed stop. The worker keeps waiting for the original reply, up to the usual two-minute stop
budget:

- Confirmed: the sandbox goes back into the project's pool and its interval is priced up to the
  stop request.
- Failed or never answered: the cleanup sweep stops it again after that budget, then returns it,
  or deletes it after repeated failures.
- The worker restarts first: the new worker's cleanup sweep stops it and returns it; the
  interrupted interval is not billed.

The job's usage callback waits for that reply, so a late confirmation still counts.

## Resuming a job on the same sandbox

Before a job uses the sandbox, Gespann writes a unique generation marker in its home
directory through the file API. A takeover only replays sandbox steps while the same slot,
provider and sandbox ID still own that marker. The adapter must read and write files on
the same durable sandbox disk across stop and resume. A replacement or cloned disk must
not present a previous job’s marker as its own. A job started by a worker from before the marker
resumes only on the slot it still holds, and only when that disk still has the run’s first prompt
input, which that worker wrote through the file API. If the original state cannot be verified,
Gespann retires that slot and restarts with a fresh sandbox. The retired sandbox's open
interval is not billed, also when its deletion has to be retried. A verdict already saved by
the previous worker is recovered from the server.

## Recovering an interrupted process start

To allow takeover of a process whose start reply was lost, advertise
`recoverableStarts: true` in `GET /info`. A journaled
`POST /sandboxes/:id/processes` then carries `{ command, handle }`. The handle
is a positive, safe integer and belongs to that sandbox generation. Return
`{ "pid": handle }`. Keep an atomic, durable receipt for the handle, and
start the command at most once, including across concurrent requests, adapter
restarts, and a lost response after launch. The normal status and kill routes
use the same handle. Report `running` or 503 while an accepted handle still
has a pending launch. A handle reported as `lost` must never launch later.

`GET /sandboxes/:id/process-starts/:handle` returns `{ "pid": handle }` for
an accepted start, including one that ended, 404 if no start was accepted, or
503 while acceptance is unknown. The lookup must never launch a process.
A repeat of the keyed POST must return the original handle and must not run a
second command. Continue to accept the original `{ command }` body for starts
without a journal.

Adapters that omit the capability keep their current request format. If a
worker takes over an unconfirmed legacy start, Gespann retires the sandbox
and restarts the job on a fresh one rather than risk launching twice.
A job that ends with an unconfirmed start stops that sandbox and then retires it; its
time counts only if the stop was confirmed.

## Recovering an interrupted allocation

Adapters can advertise `recoverableCreates: true` in `GET /info`. The orchestrator then sends
`createKey` in `POST /sandboxes`, a durable caller-selected key saved before the request. Repeated
POSTs with the same key must return the same sandbox ID without creating a second sandbox, including
across adapter restarts and concurrent requests. Use durable storage or a provider-side idempotency
key so the key remains recoverable if the allocation happens before the response is sent.

`GET /sandbox-creates/:key` returns `{"id":"…"}` for a known allocation, 404 for an absent
allocation, or 503 while the provider's outcome is unknown. The lookup must never allocate. This
lets the orchestrator remove an abandoned allocation or resume an active job after a lost create reply.

For adapters without this capability, requests carry a `gespann_create` label. If a job resumes
after an unconfirmed allocation, the orchestrator logs the old key and creates a replacement
with a fresh key. Operators can use the logged key to locate and clean up the original allocation.
The orchestrator expires unconfirmed records after an hour.

## What the sandbox needs

The same as any provider ([self-host.md](self-host.md#sandboxes)): `bash`, `git`, `curl`, Node.js 22.18 or newer with `npm`, the `codex` CLI, what the recipes use (often Docker), and for UI checks a desktop with Chrome and a browser or computer-use tool for Codex. A macOS sandbox has Xcode and an iOS Simulator runtime instead, and a simulator tool for Codex; its `jobScript` can install Node.js and the agent CLIs, its `testerNote` says how to drive the simulator.

## Scale

Each running job polls one process about every `pollSeconds` and makes a few other calls per minute. At 200 jobs and `pollSeconds: 5` that is about 40 status calls a second; answer them from your own state where you can instead of asking the vendor each time.

The create and running responses (including errors) may add a `timings` array.
Each entry has a `phase` of `Sandbox provision`, `Sandbox fork` or
`Sandbox resume`, UTC Unix millisecond `started` and `ended`, and an `outcome`
of `ok` or `error`. A phase with the suffix ` request` measures request acceptance;
resume without that suffix includes readiness. These optional entries describe operations inside that
request. The orchestrator also times the whole request locally. An older
service can keep returning the original response.
