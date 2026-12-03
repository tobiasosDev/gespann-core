# Remote sandboxes: the HTTP protocol

`SANDBOX_PROVIDER=remote` makes the orchestrator call a sandbox service over HTTP for every sandbox operation, so sandboxes can live anywhere an adapter of yours can reach: a cloud VM vendor, Kubernetes, a pool of machines. gespann ships no adapter; you write one that answers the calls below. Set it up: [self-host.md](self-host.md#remote). A service that makes Macs for iOS apps answers the same calls; the orchestrator reaches it through `SANDBOX_PROVIDER_MACOS=remote` and the `MACOS_` variables ([self-host.md](self-host.md#macos)).

## Basics

- Base URL `SANDBOX_REMOTE_URL`; every path below is relative to it.
- Every request carries `Authorization: Bearer <SANDBOX_REMOTE_TOKEN>`. Answer 401 to anything else.
- JSON in and out (`content-type: application/json`), except `download`.
- An error answers a non-2xx status with `{ "error": "…" }`. The message lands in the job log users read, so keep vendor secrets and internals out of it.
- 404 means "gone": a sandbox that no longer exists, a file that is not there. The orchestrator then makes a new sandbox, or treats the file as missing.
- 503 means "not now, nothing ran": the orchestrator sends the same request again with backoff for up to 10 minutes, as it does while the service does not accept connections (a deploy). Answer 503 only when the request started nothing, so a retry never makes a second sandbox or starts a command twice. 429, 502 and 504 are retried the same way for `GET` and `DELETE` only; a `POST` or `PUT` that gets one fails, since a proxy may send them after the service already acted. A GET also retries if the service disconnects midway through the request or response, including its body. A mutation with an interrupted response fails because it may already have run.
- Sandbox ids are yours: any string up to 200 characters; the orchestrator stores it and percent-encodes it in paths.

## Calls

| Call | Body | Answer | Does |
|---|---|---|---|
| `GET /info` | – | `{ kind, home, maxJobs?, pollSeconds?, jobScript?, testerNote?, downloads? }` | Read once at startup. `kind`: the name users see in job logs ("created sandbox … (cloud)"). `home`: the sandboxes' home directory, absolute, the same for all. `maxJobs`: how many jobs the orchestrator runs on this service at once (`MAX_PARALLEL_JOBS` overrides it; without either, 2). `pollSeconds`: poll running processes no more often than this (default 2 s), which keeps the request rate down with many jobs. `jobScript`: a shell script run in the sandbox before every job, after gespann is installed (it may write `export` lines to `$HOME/gespann/env.sh`, which every recipe and Codex command sources). `testerNote`: text added to the tester, setup and repair prompts, e.g. how to drive the sandbox's browser. |
| `POST /sandboxes` | `{ name, purpose: "project"\|"login", labels: {…}, ttlSeconds: number\|null }` | `{ id }` | Makes a sandbox. `project`: it builds and runs the app, kept between jobs. `login`: it only runs `codex login`, removed after it. `ttlSeconds` null: no auto-delete. |
| `GET /sandboxes/:id` | – | `{ state }` or 404 | Exists? Any 2xx means yes. |
| `POST /sandboxes/:id/running` | `{}` | `{}` | Starts or resumes the sandbox and answers once it runs commands. May take minutes. Every run calls it again before the copy comes up, after it wrote the screen it needs to `<home>/.gespann-screen` (`WxHx24`, enough to show every screen size the project tests side by side) or removed that file (no sizes: the sandbox's own screen). A service whose screen can change size sizes it then, so the recording and each size's cut-out keep full resolution; one that cannot keeps its screen, and the sizes come out smaller. |
| `POST /sandboxes/:id/keep-alive` | `{}` | `{}` | Called every 10 minutes while a job waits on a long command: push any idle timer out. |
| `POST /sandboxes/:id/stop` | `{}` | `{}` | The job is done; the sandbox may stop but keeps its disk (checkout, images, caches). |
| `DELETE /sandboxes/:id` | – | `{}` or 404 | Deletes it for good. |
| `POST /sandboxes/:id/exec` | `{ command, timeoutSeconds }` | `{ exitCode, stdout, stderr, timedOut }` | Runs `command` with `bash -c` in `home` and waits. `timedOut: true` when it ran out of time (killed). |
| `POST /sandboxes/:id/processes` | `{ command }` | `{ pid }` | Starts `command` in the background, detached, and answers its id (a positive integer). It has to outlive this request and any restart of the adapter or the orchestrator. |
| `GET /sandboxes/:id/processes/:pid?tailBytes=N` | – | `{ state: "running"\|"exited"\|"lost", exitCode, stdout, stderr }` | The process and the last `N` bytes of its output. `lost`: no exit code and not running (the sandbox restarted under it). |
| `DELETE /sandboxes/:id/processes/:pid` | – | `{}` or 404 | Kills it. |
| `GET /sandboxes/:id/file?path=P` | – | `{ content }` or 404 | A text file. |
| `PUT /sandboxes/:id/file` | `{ path, base64 }` | `{}` | Writes a file (parent directories exist), replacing it. |
| `GET /sandboxes/:id/download?path=P` | – | the raw bytes | A file of any size and type (screenshots, the run's video). |
| `GET /sandboxes/:id/download?root=R&relative=P` | – | raw bytes | Stream a regular proof file beneath output directory R. Resolve the configured sandbox home once (it may be a link). Require R at or below that home. Reject links below home, including components of R and the final file. Reject absolute P and empty, `.` or `..` components. Open and validate the same file handle before streaming to avoid races. |
| `POST /sandboxes/:id/recording` | `{ file }` | `{}` | Starts recording the sandbox's screen to an mp4 at `file`. An error says why there is no recording; the run goes on without one. For per-size proof, write the first frame’s Unix timestamp in seconds (fractional seconds allowed) to `<file>.start`, using the sandbox clock. Gespann aligns that timestamp with the mirror’s layout changes and scales the crop to the recording’s resolution. For older realtime recorders, Gespann samples the sandbox clock before starting and after stopping the recorder and uses the video stream’s duration to bound the first frame. This fallback uses the Linux sandbox’s `date +%s.%N` and `ffprobe`. The cut-outs show the full screen whenever the mirror’s geometry is missing or could have changed within the clock bounds. |
| `DELETE /sandboxes/:id/recording` | – | `{}` | Stops it and finishes the file. |

Either the adapter or core can deploy first. Advertise `"downloads": ["rooted"]` in `/info` when the rooted call is supported. The worker reads this once per service at startup. For one release, workers using an older service validate and copy the opened file inside the sandbox through `exec`, download the private temporary copy with `?path=`, then delete it. Keep the absolute-path form for old workers and non-proof downloads. A missing or refused rooted file returns 404; it must never fall back to an unchecked path.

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

Proof downloads stream to temporary files, with eight concurrent transfers across the worker and a two-minute timeout per attempt. The worker checks a manifest entry's size and SHA-256 before publishing it. See [collection limits](recipe.md#collecting-proof).
The streaming request retries transient failures before it accepts a response. If the body is interrupted, the collector discards the partial file and retries required proof into a fresh temporary file.

Out-of-tree Rust sandbox providers must implement `Sandboxes::download_to` for both manifest and legacy proof collection. The default returns an error.
