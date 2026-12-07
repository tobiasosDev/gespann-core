# Run gespann yourself

> The supported way to use gespann is the hosted service at [app.gespann.app](https://app.gespann.app): sign in with GitHub and add a repository, nothing to run. This page is for running your own instance. You operate it yourself; there is no help with setup or operation, and bug reports are taken when they also happen on the hosted service.

gespann is two services that share one SQLite database and its files under `DATA_DIR` (one volume, one host): the **UI** (`gespann serve`, Node: web app, MCP, GitHub webhook, everything that talks to GitHub) and the **orchestrator** (Rust: the job queue, sandboxes and every job step). A deploy of the UI leaves running tests alone. How they talk to each other: [orchestrator.md](orchestrator.md). PR code runs in sandboxes on Docker or on your own CI server over SSH ([Sandboxes](#sandboxes)); the agent runs on each user's own account (Codex on their ChatGPT plan or OpenRouter key, or Claude Code, the Copilot CLI or the Grok CLI on their key), so the instance pays no model costs.

On upgrade, the server and orchestrator serialize SQLite schema changes. Projects created before the merge gate setting keep the gate enabled. New projects start with it off.

## Run

Use a dedicated Docker host. You need Docker, Git, curl and OpenSSL. This quickstart runs recipes that start app processes directly, such as a Node web app with a local SQLite database. Choose a repository that can run without Docker or Compose inside its sandbox. For an existing SSH worker, [prepare the worker and install its key](#prepare-a-debian-or-ubuntu-host) before using the [SSH provider](#ssh).

Only the orchestrator mounts the Docker socket. Recipes and PR code run as an unprivileged user in sandbox containers with separate writable filesystems, process namespaces and bridge networks. They share the engine and its host kernel. Host and outbound network access still depend on the host firewall and engine configuration. Keep the Docker API inaccessible from sandbox networks. Standard GitHub fork approval rules apply to this Docker setup. The tester and recipe commands within each sandbox share a Unix account, so PR code can read the tester's credential (an access-only sign-in, an API key, or only a step token for an API key on the [model relay](#tester-model-relay)) and the run's evidence ([what a credential in the sandbox reaches](access.md#pull-requests-from-forks)).

Clone the source and build the UI, orchestrator and sandbox images on the same engine:

```bash
git clone https://github.com/tobiasosDev/gespann-core.git
cd gespann-core
docker build -t gespann .
docker build -f orchestrator/Dockerfile -t gespann-orchestrator .
docker build -f orchestrator/sandbox.Dockerfile -t gespann-sandbox .
docker volume create gespann-data
docker network create gespann

# Read the socket group from inside the engine. This works with Docker on macOS too.
SOCKET_GID=$(docker run --rm -v /var/run/docker.sock:/var/run/docker.sock:ro alpine:3 stat -c '%g' /var/run/docker.sock)
export SESSION_SECRET=$(openssl rand -hex 32)
export ADMIN_TOKEN=$(openssl rand -hex 32)
```

Keep `SESSION_SECRET` in your secret store before restarting or moving the instance. It encrypts credentials in the shared database. Keep `ADMIN_TOKEN` in this shell for GitHub App setup.

Choose the address before starting the services:

- **Local smoke test.** Run `export NODE_ENV=development BASE_URL=http://localhost:3000`. Use it to check both services and the sandbox provider before deploying. The UI port is published only on the host's loopback interface.
- **Deployment with GitHub.** Point a DNS record at the Docker host, open inbound TCP ports 80 and 443, then set your hostname. The example uses [Caddy](https://caddyserver.com/docs/automatic-https) to obtain and renew the certificate.

  ```bash
  export GESPANN_HOST=gespann.example.com  # replace with your DNS name
  export NODE_ENV=production BASE_URL="https://$GESPANN_HOST"
  ```

Start both services in the same shell:

```bash
docker run -d --name gespann --restart unless-stopped --network gespann \
  -p 127.0.0.1:3000:3000 -v gespann-data:/data \
  -e NODE_ENV -e BASE_URL -e SESSION_SECRET -e ADMIN_TOKEN -e BIND_HOST=0.0.0.0 gespann

docker run -d --name gespann-orchestrator --restart unless-stopped --network gespann \
  -v gespann-data:/data \
  -v /var/run/docker.sock:/var/run/docker.sock --group-add "$SOCKET_GID" \
  -e NODE_ENV -e BASE_URL -e SESSION_SECRET -e UI_URL=http://gespann:3000 \
  -e SANDBOX_PROVIDER=docker -e SANDBOX_IMAGE=gespann-sandbox gespann-orchestrator
```

Both services run as uid 1000 and write to the shared volume. The UI listens on the container's network interface so the orchestrator can reach it at `http://gespann:3000`. The orchestrator's health port stays private. Check its endpoints from inside the container:

```bash
curl -fsS --retry 15 --retry-all-errors --retry-max-time 45 --max-time 3 http://127.0.0.1:3000/healthz
docker exec gespann-orchestrator timeout 45 bash -c '
  probe() (
    exec 3<>/dev/tcp/127.0.0.1/3001 || exit
    printf "GET %s HTTP/1.0\r\n\r\n" "$1" >&3
    grep -q "^HTTP/1.1 200 OK" <&3
  )
  until (probe /healthz && probe /readyz) 2>/dev/null; do sleep 1; done
'
docker exec gespann-orchestrator docker image inspect --format '{{.Id}}' gespann-sandbox
```

If the UI probe fails, check `docker logs gespann`. If the orchestrator probes time out, check `docker logs gespann-orchestrator`, the shared volume and the orchestrator's access to the engine. The image check separately confirms that the engine has the sandbox image. [Health and readiness](orchestrator.md#health-and-readiness) explains what each check covers.

For a prepared [SSH worker](#ssh), use the following command in place of the Docker orchestrator command. Replace the example GitHub owner, SSH address and key path with your own. Check the same health endpoints and omit the Docker image check.

```bash
SECRET="$SESSION_SECRET"
docker run -d --name gespann-orchestrator --restart unless-stopped --network gespann \
  -v gespann-data:/data \
  -e NODE_ENV -e BASE_URL -e UI_URL=http://gespann:3000 \
  -e SESSION_SECRET=$SECRET \
  -e SANDBOX_PROVIDER=ssh -e SANDBOX_TRUSTED_OWNER=alice -e SSH_HOST=gespann@ci.example.com -e SSH_PRIVATE_KEY="$(cat gespann_ci)" \
  gespann-orchestrator
```

For deployment, start the HTTPS proxy on the same Docker network and verify it from a machine that can resolve the public address:

```bash
printf '%s {\n  reverse_proxy gespann:3000\n}\n' "$GESPANN_HOST" > Caddyfile
docker volume create gespann-caddy-data
docker run -d --name gespann-caddy --restart unless-stopped --network gespann \
  -p 80:80 -p 443:443 -v "$PWD/Caddyfile:/etc/caddy/Caddyfile:ro" \
  -v gespann-caddy-data:/data caddy:2-alpine
curl -fsS "$BASE_URL/healthz"
```

Continue to [GitHub App](#github-app) and [First tested PR](#first-tested-pr).

Both services:

| Variable | |
|---|---|
| `BIND_HOST` | listen address, defaults to `127.0.0.1` in development and `0.0.0.0` in production |
| `BASE_URL` | public https URL; GitHub sends webhooks and sign-ins here |
| `SESSION_SECRET` | at least 32 characters, the same for both; encrypts stored credentials and signs the orchestrator's internal calls. A local loopback setup can omit it and both services will use the private `.session-secret` file beside the database |
| `DATA_DIR` | default `/data` in the images |

The UI (`gespann serve`):

| Variable | |
|---|---|
| `ADMIN_TOKEN` | guards `/setup`; remove it after the GitHub App exists |
| `ALLOWED_USERS` | GitHub logins that may sign in, comma-separated (`alice,bob`). Everyone else is turned away, and sessions and agent tokens of users not on the list stop working. Default: every GitHub user may sign in |
| `JIRA_ALLOW_PRIVATE` | `1` lets users connect a Jira in your private network (`10.x`, `192.168.x`, `jira.internal`), also over http. Without it gespann calls Jira only over https at public addresses, so a user cannot point it at your internal services. Set it when your Jira Server or Data Center is reachable only inside your network |
| `MEDIA_RETENTION_DAYS` | days after a PR is closed without merging until its finished runs' screenshots, recordings and reference images are deleted, including unpublished files; verdicts and checks stay. Default `10`, `off` keeps them |
| `MEDIA_RETENTION_MERGED_DAYS` | the same for a merged PR, longer so release notes over a quarter still have its screenshots and videos. Default `90`, `off` keeps them. If you set `MEDIA_RETENTION_DAYS=off` before this setting existed, set this one to `off` too |
| `SIGN_IN_STARTS_PER_HOUR` | how many agent sign-ins (Codex, Copilot, Grok) one user may start in an hour, all agents together. Each starts a short-lived sandbox. Over the limit Settings says when to try again. A sign-in still waiting for its code counts once. Default `5`, `0` turns the hourly limit off |
| `SIGN_IN_STARTS_PER_DAY` | the same for 24 hours. Default `20`, `0` turns it off |
| `SERVER_MODULE` | path of a module that adds pages, Settings sections and a say over jobs ([Server module](#server-module)); default: none |
| `SMTP_URL` | the mail server for gespann's mail ([Mail](#mail)), e.g. `smtps://user:password@smtp.example.com:465`; default: none, mails only go to the log |
| `MAIL_FROM` | sender of that mail, e.g. `gespann <noreply@example.com>`; required with `SMTP_URL` |

The orchestrator:

| Variable | |
|---|---|
| `SANDBOX_PROVIDER` | `docker`, `ssh` or `remote` ([Sandboxes](#sandboxes)). Without a provider, jobs stay queued |
| `SANDBOX_PROVIDER_BY_USER` | other providers for some users, e.g. `alice=ssh` ([Several providers](#several-providers)) |
| `SANDBOX_PROVIDER_MACOS` | `ssh` or `remote`: sandboxes for projects that run on macOS: iOS apps ([macOS](#macos)). Without it, their jobs stay queued |
| `GESPANN_REF` | optional Git override for the runner bundled with the worker. Use a full reviewed commit for reproducibility. The worker resolves it to a commit itself, installs exactly that commit, and reads from it whether the runner applies the approved key policy |
| `GESPANN_SOURCE_URL` | the gespann-core repository a `GESPANN_REF` override installs from (default GitHub). For test copies |
| `MAX_PARALLEL_JOBS` | how many jobs each sandbox provider runs at once ([Parallel jobs](#parallel-jobs)); default: computed from its host, or what a sandbox service allows |
| `UI_URL` | where the orchestrator reaches the UI (default `BASE_URL`) |
| `HEALTH_PORT` | port of its `GET /healthz` (default 3001, loopback in development) |
| `MODEL_RELAY_PORT` | turns the [tester model relay](#tester-model-relay) on for Docker sandboxes on this machine, on this port (3741 is usual). Off when both relay settings are unset |
| `MODEL_RELAY_URL` | turns the relay on for every sandbox: the HTTPS address under which they reach it ([Tester model relay](#tester-model-relay)). The relay then listens on `MODEL_RELAY_PORT` (default 3741) |
| `MODEL_RELAY_BIND` | the address the relay listens on, when the default does not fit ([Tester model relay](#tester-model-relay)) |
| `SANDBOX_TRUSTED_OWNER` | one GitHub login allowed to use shared SSH and custom Docker sandboxes, including sign-ins. A single explicit by-user route suffices when no shared provider is the default. The orchestrator remembers the login’s GitHub account ID the first time it serves that owner. Lite uses its local user |
| `SANDBOX_ALLOW_UNSAFE_SHARING` | `1` allows multiple owners and fork PRs on shared providers. Use only on dedicated infrastructure with mutually trusted owners and code |
| `RECIPE_MAX_MINUTES` | the longest a tester may run, whatever a recipe's `timeout` asks for; a larger recipe value is lowered to it and the run log says so. Default `120` ([Time limits](recipe.md#time-limits)) |
| `JOB_MAX_MINUTES` | how long all prepare and agent steps of one job may take together, from the first of them; then the job stops testing and cleans up. Default `360` ([Time limits](recipe.md#time-limits)) |
| `SSH_ALLOW_FORKS` | operator opt-in: `1` lets an `ssh` provider also test pull requests from forks. Off by default, because the `ssh` host keeps projects apart only by folder ([Pull requests from forks](#pull-requests-from-forks)) |

Restarting or redeploying either service never loses a job. Every long step runs as a background process in the sandbox; when the orchestrator stops (a deploy, a crash), the next one picks each job up where it was and attaches to what still runs. While the UI is down, the orchestrator waits for it, up to 20 minutes per call; a longer outage can fail the job. A job taken over more than ten times fails instead of starting again.

Upgrading to an orchestrator that binds each job to its sandbox's generation marker (core PR #223) is the one exception: on its first deploy, every job that is running restarts once from the beginning on a new sandbox, and its old sandbox is deleted. Drain running jobs before you deploy that orchestrator: let the running jobs finish and start no new ones until it runs.

On `SIGTERM` or `SIGINT`, the UI service stops accepting connections and waits up to three seconds for its SQLite timing worker to exit. On Linux and macOS, if the worker stalls, the service logs a warning and exits with status 1 so a deploy can proceed.

## Upgrading

Three parts change version separately: the UI server, the orchestrator, and the runner (the `gespann` CLI inside each sandbox). The orchestrator installs the runner bundled with it into every new sandbox, so the runner changes with each orchestrator deploy. `GESPANN_REF` overrides that with a Git ref: a change merged into that ref then reaches your sandboxes at once, while your server and orchestrator keep the version you deployed until your next deploy, possibly for days.

If you set `GESPANN_REF`, pin it to a full reviewed commit of the release you deploy, and move it with each deploy, after the server and the orchestrator.

Server and orchestrator can be upgraded in either order for CI decisions: a newer orchestrator falls back to the older server's `/await-checks`. An older orchestrator gets that same answer from a newer server, which applies the wait or the skip itself, so a red CI or a BLOCKED result still ends the run.

The run's result is decided once, by the orchestrator, after the last test and the collection of its files; the check, the PR comment, the run page, MCP and the published `verdict.json` all show that one saved decision (the tester's own file is kept as `tester-verdict.json`). The orchestrator asks the sandbox's `gespann` for this only when its `prepare` says it can (`"protocol": 2`); `finish` then also writes `work/facts.json` and leaves `result.json`, its summary line and its exit code exactly as before. So every mix of versions works: an older orchestrator reads what it always read, an older `gespann` in the sandbox gets today's judgement with the orchestrator's own facts on top (the tester's exit, a required check's exit, a `finish` that did not report), and an older server shows the saved outcome, checks and problems. Runs saved before the upgrade keep their verdict.

Keep the shared `DATA_DIR` and session secret across upgrades. Schema changes are applied automatically.

The server, the worker (orchestrator) and the sandbox runner can run different releases, in any order and for as long as an upgrade or a rollback takes. No combination stops a run. The approved key policy ([access.md](access.md#which-policy-a-run-uses)) is in force only when all three have it; otherwise every part falls back to what the other side understands, and the run says which. What decides is never the sandbox: the worker knows its own release, the server announces its own in the run context, and the worker knows the runner from the commit it installs. Before the install, the worker resolves `GESPANN_REF` to a commit in the runner's repository and reads that commit's key format there; the sandbox then fetches exactly that commit and checks it out again over anything an earlier job changed. A worker reads a full commit SHA once and a branch or tag at most every 5 minutes; while the repository does not answer, it keeps the commit it verified last for that ref, so the sandbox installs exactly that commit. A sandbox that already has that commit installed, unchanged, keeps it without the network. If the worker cannot reach the repository and has verified nothing yet, it treats the runner as current: a runner older than it then gets no key, so nothing is handed out that the approved list does not allow.

| Server | Worker | Runner | Runs |
|---|---|---|---|
| old | old | old | Keys as before: the PR's own recipe decides. |
| old | old | new | As before. The run log says the policy is not in force. |
| old | new | old or new | As before. The worker logs that the server is older. |
| new | old | old or new | As before. The run page, the run log and the Setup page say "Key rules from the pull request still apply until the worker is upgraded"; the server log warns at start-up and once a day while such a worker asks for runs. |
| new | new | old | As before, because `GESPANN_REF` pins a runner older than the worker. The worker logs which ref and commit. |
| new | new | new | The approved policy is in force. The run log names the list that applied. |

Projects without stored keys run the same in every row. Recommended order: update the server, then the worker, then let sandboxes pick up the new runner. A test that an older worker started keeps the keys it handed out the old way after the new worker takes it over, including for a repair attempt; the new worker does not ask for the policy again, so a policy read failing during the upgrade cannot end it.

Setups during the upgrade cost at most one click. A setup's key list counts as approved by itself only when the current server recorded that a project manager started it and a current worker ran it ([access.md](access.md#who-approves-the-list)). While an older server or worker is still in play, a new project's first list is a proposal instead: until a manager approves it on the Setup page, its runs get no project key and say the key list is waiting for approval. Lists approved or carried over before stay as they are. After a server rollback, rerun pull requests that were blocked because the server did not answer the key policy.

## GitHub checkout transport

Set these variables on the **orchestrator** and restart it. They apply to the sandbox's GitHub clone and fetch commands. The UI's GitHub API calls, Lite bundles, and Git commands in recipes have their own environment.

| Variable | Value |
|---|---|
| `CHECKOUT_GIT_PROXY` | HTTP(S) proxy URL without embedded credentials or a path, e.g. `http://proxy.example.com:8080`. Uses Git's `http.proxy`. The port you write is kept; without one, gespann uses 80 for `http://` and 443 for `https://`. The proxy must allow the sandbox without a login. |
| `CHECKOUT_GIT_CA_BUNDLE` | Absolute path inside the sandbox to a PEM bundle used for TLS verification of the Git server and any HTTPS proxy. |
| `CHECKOUT_GIT_EXTRA_CA_DIR` | Absolute path inside the sandbox to a directory with extra CA certificates for the Git server. Requires a Git/libcurl TLS backend that supports `http.sslCAPath`. For OpenSSL, index the PEM certificates with `openssl rehash`. |
| `CHECKOUT_GIT_MIRROR` | HTTPS base URL, e.g. `https://mirror.example.com/github/`. Git fetches `https://github.com/owner/repo.git` from `https://mirror.example.com/github/owner/repo.git`. The mirror must serve the base branches, PR head refs (`refs/pull/*/head`), and commits the run fetches. Checkout does not forward the GitHub App token to the mirror. See [What a mirror exposes](#what-a-mirror-exposes). |
| `CHECKOUT_GIT_ALLOW_HTTP_LOOPBACK` | `1` permits HTTP mirrors at localhost or a loopback IP for local fixtures. The sandbox connects directly to a loopback mirror, bypassing its proxy. |

Prefix any of these variables with `DOCKER_`, `SSH_`, `REMOTE_`, `MACOS_SSH_`, or `MACOS_REMOTE_` to override it for that provider. Each unset override inherits the instance value. An empty override clears the inherited option. Provision CA files through the sandbox image or operator-managed read-only mounts outside the checkout.

Checkout ignores the sandbox's system and global Git config, including its proxy, CA and `url.*.insteadOf` settings. Provider-supplied curl proxy variables such as `HTTPS_PROXY`, `https_proxy`, `ALL_PROXY` and `NO_PROXY` still apply as libcurl normally handles them. Git-specific variables such as `GIT_SSL_CAINFO` and `GIT_PROXY_SSL_CAINFO` are cleared. A DNS, proxy, or certificate failure in the run names the cause and the one setting to check.

### What a mirror exposes

A mirror cannot ask the checkout for a login: gespann sends it no credentials, and a mirror that answers with a login request fails the checkout. So the mirror can be protected only by who can reach it on the network, and **every program running in any sandbox that can reach the mirror can read everything the mirror serves**. That includes the code of earlier PRs and of other projects' PRs in sandboxes on the same provider. A direct GitHub checkout does not have this exposure: its token reads one repository and is revoked after the fetch.

- Serve from a mirror only repositories that every project using that sandbox provider may read, for example public repositories or one organisation's code that all its projects share anyway.
- Keep projects with different readers apart: give each provider its own mirror or mirror path with `<PROVIDER>_CHECKOUT_GIT_MIRROR` (for example `DOCKER_CHECKOUT_GIT_MIRROR`), and let the mirror or the network enforce that each provider's sandboxes reach only their own.
- Leave `CHECKOUT_GIT_MIRROR` unset for projects whose code must stay readable only by their own runs; they then use the per-repository GitHub token.

### What these settings do not cover

These settings apply only to the project's clone and fetch. Everything else in the sandbox uses the sandbox's own network setup: the runner install at the start of each job (a `git clone` and `git fetch` of `https://github.com/tobiasosDev/gespann-core.git`, then `npm ci` from the npm registry), Codex, and every recipe command. A sandbox that reaches GitHub or npm only through a proxy, private CA or mirror therefore also needs, in its image or provider environment:

- `HTTPS_PROXY` (and `NO_PROXY` for internal hosts) in the sandbox environment. Git, npm and Codex honour it. Checkout honours it too unless `CHECKOUT_GIT_PROXY` overrides it.
- For Git, install your CA in the image's system certificate store. For the runner's `npm ci`, set `NODE_EXTRA_CA_CERTS=/absolute/path/to/ca.pem` in the sandbox environment before npm starts. Node 24 uses its bundled root certificates by default. To also trust the image's system store, set `NODE_USE_SYSTEM_CA=1` on Node 24.6 or later. [Node.js certificate settings](https://nodejs.org/learn/http/enterprise-network-configuration#certificate-authority-configuration)
- If the sandbox cannot reach github.com at all: a Git `url.<mirror>.insteadOf=https://github.com/tobiasosDev/gespann-core.git` in the image's system or global Git config, with a mirror of gespann-core, and an npm `registry` setting for your registry mirror. Checkout ignores that Git config, so set `CHECKOUT_GIT_MIRROR` as well.

Gespann's GitHub integration currently targets GitHub.com. GitHub Enterprise Server would require configurable UI API (`https://<host>/api/v3`), App setup and OAuth endpoints, and a canonical Git remote and checkout credential scope for that host. Those endpoints are currently fixed. A checkout mirror still uses GitHub.com for the App, PR metadata, and checks.

## Sandboxes

Every project gets a sandbox that keeps its checkout, its recipe and its built images between jobs. A job writes the owner's Codex sign-in into it, runs Codex and the recipe, and deletes the sign-in again. When PRs come in while the project's sandboxes are busy, the project gets another one, so its PRs are tested side by side ([Parallel jobs](#parallel-jobs)). `SANDBOX_PROVIDER` picks where sandboxes live and which isolation they provide. Some users can have their own provider ([Several providers](#several-providers)).

### Run data on reused sandboxes

Once teardown is confirmed and the server has the proof, the sandbox drops its copy of the
proof and bulky logs. It keeps the result and state files for a worker takeover. The next
run removes completed directories whose proof was copied. Completed directories with
uncopied proof are kept for up to seven days and share a 1 GiB budget per reused sandbox.
The current run and directories with unconfirmed teardown are preserved. If this cleanup
fails, the run goes on and the next run tries again. Each background command's log stays
under 16 MiB: past that, gespann keeps its first 256 KiB and its newest output, with a line
that says how much was dropped, so a crash's last lines still reach the run. If the disk
still has less than 128 MiB available after the cleanup, the job log warns and the run goes on.

### Parallel jobs

At startup gespann reads the sandbox host's size and runs as many jobs at once as fit: one per 4 CPUs and 8 GB of memory, whichever allows fewer, at least one. A host with 32 CPUs and 64 GB runs 8. The log says what it chose, e.g. `parallel jobs: 7 (32 CPUs and 61 GB on the sandbox host, 4 CPUs and 8 GB per job)`. `MAX_PARALLEL_JOBS=12` sets the number yourself, e.g. when the host also runs other work or your recipes are lighter. Docker reads the engine's machine, SSH the host; a sandbox service ([Remote](#remote)) says how many it allows; when the size check fails, gespann runs 2. If a reachable host takes more than eight seconds to report its size, gespann starts with one job and adjusts the limit when it answers. An unreachable provider retries with increasing delays, up to three minutes between attempts. A remote provider has up to ten minutes per startup handshake while other providers connect independently.

That number is shared by everyone on the same provider; with [several providers](#several-providers) each counts its own jobs. In Settings → Sandboxes each user sees which of their jobs hold a sandbox now, can run fewer of their own jobs at once (from 1 up to their provider's number, or up to a server module's cap, see [Server module](#server-module)), and sees their sandbox time: from the start to the end of each job of their projects, counted on the UTC day and calendar month the job started.

On providers with multiple slots, jobs of one project and one owner can run side by side, each in its own sandbox with its own checkout. Only a project's setup runs alone. A new sandbox takes over the project's current recipe: when setup generates a recipe or a repair fixes the copy, gespann keeps the recipe directory as `DATA_DIR/projects/<id>/recipe.tgz` and copies it into the project's other sandboxes before their next job. Its first job builds the app's images from scratch unless the host's Docker cache already has them.

Every Codex step uses an access-only sign-in. When a token would expire during the step or its safety margin, the orchestrator asks the official Codex CLI to renew the login on the orchestrator host. Parallel jobs of the same owner share that refresh. If renewal fails, the step stops with the reason. Project sandboxes never write back a login.

| Provider | A sandbox is | Good for |
|---|---|---|
| `docker` | a container from your image, on the local engine or a remote one (`DOCKER_HOST`) | per-sandbox filesystem, process and network namespaces with standard Docker arguments; shared engine and kernel |
| `ssh` | a directory on a Linux machine you already run, used as `HOME` | one trusted owner on a dedicated host; the OS account, processes, network and devices are shared |
| `remote` | whatever a sandbox service of yours makes (a cloud VM, a pod), reached over HTTP ([Remote](#remote)) | isolation, networking and resource limits are the remote service’s responsibility |

Whatever the provider, the machine needs `bash`, `git` (2.20 or newer for GitHub checkout), `curl`, Node.js 22.18 or newer with `npm`, and the `codex` CLI on `PATH` (for OpenRouter a version with the Responses API for custom providers; tested with 0.172), plus what your recipe uses (often Docker). gespann installs itself there on the first job. For UI checks the tester needs a screen: a desktop (`DISPLAY`) with Chrome, and Codex configured with a computer-use or browser tool. Without one it can only test what it reaches with commands. Claude Code, Copilot and Grok get the same tools: gespann copies the `[mcp_servers]` of Codex's `config.toml` into their own config for each step (`env_vars` and header variables read from the sandbox's environment). Their CLIs need no setup: `gespann agent` installs Claude Code (`npm i -g @anthropic-ai/claude-code`), the Copilot CLI (`npm i -g @github/copilot`) or the Grok CLI (`curl -fsSL https://x.ai/cli/install.sh | bash`) into the sandbox's home on first use, so the machine needs to reach npm and x.ai. Every run is recorded as a video of the tester's screen, shown on the run page next to the screenshots and behind the *Watch* button at the top of the PR comment. Each video opens with a short gespann logo and ends with the logo and gespann.app (about 4 seconds in all, `orchestrator/assets/replay`). From the video of the change (else the whole test) the sandbox also makes `change.gif`, about 16 s sped up, which the PR comment shows at its top; GitHub loads it from the instance's public `/proof/` URL, so the instance must be reachable from the internet for it to show. When it cannot be made under 4 MB, the comment has no GIF and the job log says why. Sandboxes record with `ffmpeg` (x11grab) on the sandbox's `DISPLAY`, so the machine needs `ffmpeg` next to its screen. When a run cannot be recorded, the run page says so and the job log names the reason.

### Several providers

One instance can serve different users from different sandbox providers, e.g. a dedicated CI login for one owner and a sandbox service for everyone else:

```bash
-e SANDBOX_PROVIDER=remote -e SANDBOX_REMOTE_URL=http://sandboxes.internal/api -e SANDBOX_REMOTE_TOKEN=… \
-e SANDBOX_PROVIDER_BY_USER="alice=ssh" \
-e SSH_HOST=gespann@ci.example.com -e SSH_PRIVATE_KEY="$(cat gespann_ci)"
```

`SANDBOX_PROVIDER_BY_USER` maps GitHub logins (any case) to a provider, written as for `SANDBOX_PROVIDER`; comma-separated. A user it names gets that provider for their projects' sandboxes and their Codex sign-in; everyone else gets `SANDBOX_PROVIDER`. Without `SANDBOX_PROVIDER`, only the named users get sandboxes and the jobs of everyone else stay queued. Each provider is made once and runs its own number of jobs at once, so a full CI server never holds up the users of the sandbox service. Each of `docker`, `ssh` and `remote` reads its settings from the variables below, so each exists once per instance. The log names every provider, whom it serves and its number, e.g. `sandboxes: ssh (alice), parallel jobs: 7 (…)` and `sandboxes: cloud (everyone else), parallel jobs: 200 (the sandbox service allows 200 at once)`.

When a user moves to another provider, their projects' next jobs get a new sandbox there, which takes over the project's current recipe ([Parallel jobs](#parallel-jobs)) and builds the app from scratch on its first job. Their sandboxes on the old provider stay until you delete them.

### macOS

iOS apps build only with Xcode, so they need a Mac. A project chooses its platform on its Setup page: **Web app** (Linux, the providers above) or **iOS app** (macOS). The second can be chosen once the instance has macOS sandboxes. Native macOS apps are not covered yet: the tester drives the iOS Simulator. A macOS project’s sandboxes come from `SANDBOX_PROVIDER_MACOS`. With SSH, only the trusted owner’s jobs run by default. Projects without an eligible provider wait in the queue. Switching a project's platform resets its environment: Prepare runs again in a sandbox of the new platform.

```bash
# your own Mac (a Mac mini, a macOS VM in Tart) over SSH
-e SANDBOX_PROVIDER_MACOS=ssh -e SANDBOX_TRUSTED_OWNER=alice -e MACOS_SSH_HOST=gespann@mac-mini.internal -e MACOS_SSH_PRIVATE_KEY="$(cat gespann_mac)"
# or a sandbox service that makes Macs (remote-sandboxes.md)
-e SANDBOX_PROVIDER_MACOS=remote -e MACOS_SANDBOX_REMOTE_URL=http://macs.internal/api -e MACOS_SANDBOX_REMOTE_TOKEN=$(openssl rand -hex 32)
```

The macOS provider reads the same variables as its Linux counterpart, with `MACOS_` in front: `MACOS_SSH_HOST`, `MACOS_SSH_PORT`, `MACOS_SSH_KEY_FILE`, `MACOS_SSH_PRIVATE_KEY`, `MACOS_SSH_KNOWN_HOSTS`, `MACOS_SANDBOX_ROOT`, `MACOS_SANDBOX_REMOTE_URL`, `MACOS_SANDBOX_REMOTE_TOKEN`, and `MACOS_MAX_PARALLEL_JOBS` for its number of jobs at once. There is no Docker provider for macOS. Its jobs count apart from the Linux ones, so a full Mac never holds up a web project. If the macOS provider is unavailable at startup, Linux queues can start immediately. The orchestrator retries the Mac provider and resumes its queue when the provider responds. The same applies to Linux providers assigned to individual users. The orchestrator's log names it as `sandboxes: ssh (macOS projects), parallel jobs: …`.


An SSH Mac runs one project job at a time because its sandboxes share the iOS Simulator. The startup log and Settings show a one-job limit, even when `MACOS_MAX_PARALLEL_JOBS` is higher. Dedicate the Mac to one orchestrator and configure it only through `SANDBOX_PROVIDER_MACOS`. Drain existing jobs before upgrading a Mac that ran jobs in parallel. For parallel iOS jobs, use a remote service that gives each sandbox an isolated simulator.

The Mac needs what every sandbox needs (`bash`, `git`, `curl`, Node.js 22.18 or newer, the `codex` CLI) and Xcode with an iOS Simulator runtime. Instead of Chrome the tester drives the app in the iOS Simulator: give Codex an MCP server for the simulator in its `config.toml` (for example [XcodeBuildMCP](https://github.com/getsentry/XcodeBuildMCP)). `gespann shot` saves the booted simulator's screen (`xcrun simctl io booted screenshot`), or the desktop when none is booted. Screen sizes do not apply: the simulator shows the device's own screen. Setup writes a recipe that builds the app with `xcodebuild`, boots a simulator and launches it; its `env.url` is `ios-simulator://<bundle id>`, and the setup check confirms that this app runs in the booted simulator instead of asking a URL; Docker is usually not available on a Mac, so a backend runs natively or as a local fake. Over SSH, runs are not recorded yet (no `DISPLAY` for ffmpeg); a sandbox service can record with its own `POST /sandboxes/:id/recording`.

### Docker

```bash
-e SANDBOX_PROVIDER=docker \
-e SANDBOX_IMAGE=ghcr.io/acme/gespann-sandbox:1 \
-e SANDBOX_COMMAND="sleep infinity" \
-e SANDBOX_DOCKER_ARGS="--cpus 4 --memory 8g" \
-e DOCKER_HOST=ssh://ci@ci.example.com
```

| Variable | |
|---|---|
| `SANDBOX_IMAGE` | image for every sandbox (required) |
| `SANDBOX_COMMAND` | what the container runs; it has to keep running. Leave it out for images that start their own desktop; plain images need `sleep infinity` |
| `SANDBOX_DOCKER_ARGS` | extra `docker run` arguments, quoted like a shell. Standard isolation allows `--cpus`, `--memory`, `--memory-swap`, `--pids-limit`, `--shm-size` and `--env` (including `-m` and `-e`). All other arguments require the trusted-code configuration below |
| `SANDBOX_USER` | user inside the container; default the image's |
| `SANDBOX_HOME` | the sandbox's home directory (default `/home/user`); letters, digits, `. _ - /` only |
| `DOCKER_HOST`, `DOCKER_CONTEXT` | which engine, as for the `docker` CLI. `ssh://user@host` reaches a CI server; the key comes from `~/.ssh` of the user running the orchestrator |

The orchestrator image contains the `docker` CLI. For the local engine, use the socket mount and group from [the quickstart](#run). A stopped container keeps its disk; `docker rm` deletes a sandbox, and gespann makes a new one on the next job.

With standard arguments, each sandbox has a separate writable filesystem, process namespace and bridge network. Limits default to 8 GiB of memory and 1024 processes. Sandboxes share the Docker engine and host kernel. The engine and firewall control access to the host and outbound destinations, including internal services. Use a dedicated engine with the Docker API inaccessible to sandbox code. Use a remote service providing per-sandbox VMs for a separate kernel or stronger network controls.

With custom arguments, including privileged mode, host mounts, engine sockets or custom namespaces and networking, set `SANDBOX_TRUSTED_OWNER`. Fork PRs are blocked by default. See [the fork testing override](#pull-requests-from-forks). Only use these settings for code you trust with everything it can reach on the Docker host. Use one dedicated engine for that owner. Lite applies this trusted-code mode to its single local user automatically.

On upgrade to standard isolation, gespann creates fresh sandboxes in place of older containers. Remove the retired containers from the engine after draining their jobs. If you manually remove a new sandbox container, also remove its dedicated Docker network of the same name.

### Tester model relay

The tester's model calls can leave the sandbox through the orchestrator instead of carrying an API key. The sandbox then gets only the relay's address and a token for one agent step. The orchestrator adds the real key and forwards the call to the provider's API host. PR code that reads the sandbox finds the token, never the key.

The token works only for its job, its step and its provider's model API (for example `POST /responses` on `openrouter.ai`). It stops working when the step ends, or after the step's time limit plus a minute (never more than 12 hours). It is useless at the provider itself. While the step runs, code in the sandbox can use it to make model calls through the relay, as it could with the key.

| Tester | Relayed |
|---|---|
| Codex on OpenRouter (API key) | yes |
| Codex on the instance's own endpoint with `CODEX_API_KEY` (Lite) | yes |
| Claude Code with an Anthropic API key | yes |
| Grok with an xAI API key | yes |
| Claude Code with a Claude subscription token (`claude setup-token`) | no: a subscription sign-in is for the unmodified Claude Code client, so gespann does not route it through a gateway |
| GitHub Copilot | no: its CLI talks to GitHub's own Copilot API |
| Codex or Grok signed in with ChatGPT or xAI | no: the sign-in itself goes into the sandbox |

#### Turning it on

The relay is off until you turn it on, and then only your configuration decides which sandboxes use it:

- **Docker on the orchestrator's machine:** set `MODEL_RELAY_PORT=3741`. At start the orchestrator asks the engine how its containers reach this machine and listens only there: on a Linux engine on the default bridge's gateway address (for example `172.17.0.1`), on Docker Desktop and OrbStack on loopback, which their `host.docker.internal` leads to. No container needs to be recreated. A remote engine (`DOCKER_HOST=ssh://…`) or rootless Docker cannot reach that port: the orchestrator does not start and says to set `MODEL_RELAY_URL` instead.
- **Lite:** set `MODEL_RELAY_PORT=3741` when starting Lite to use its container's address on Docker's default bridge, or set `MODEL_RELAY_URL` to use an HTTPS address. Lite's container must reach a custom `CODEX_BASE_URL` when the relay is on. With both relay settings unset, the key goes into the sandbox as before.
- **SSH, remote sandbox services, Docker on another host, or an orchestrator in a container:** set `MODEL_RELAY_URL` to an HTTPS address that every sandbox reaches, and forward `/model/` with its path and headers to the orchestrator's `MODEL_RELAY_PORT`. The orchestrator listens on loopback, or inside its container on the container's own network; `MODEL_RELAY_BIND` picks another address. Turn off response buffering, caching and short request deadlines; allow a stream to stay open as long as an agent step runs. Several orchestrators behind one address must share the database and `SESSION_SECRET`. A remote sandbox service is relayed only through `MODEL_RELAY_URL`, whatever name it gives itself: `MODEL_RELAY_PORT` alone serves only the Docker engine the orchestrator itself is configured with.

On a Linux host with a firewall (ufw, nftables), allow exactly the sandboxes' bridge to reach the relay's port on its gateway address, and nothing else: the bridge interface, the bridge's subnet, the gateway, TCP 3741. For Docker's default bridge (`docker network inspect bridge` shows its subnet and gateway), for example `sudo iptables -I INPUT -i docker0 -s 172.17.0.0/16 -d 172.17.0.1 -p tcp --dport 3741 -j ACCEPT`, or with ufw `sudo ufw allow in on docker0 from 172.17.0.0/16 to 172.17.0.1 port 3741 proto tcp`. Do not open the port to every private range or to other bridges; a timeout alone does not prove a firewall is the cause.

#### When it fails

Once the relay is on, an API key never goes into a sandbox instead:

- A relay that cannot run (its port taken, no route from the sandboxes, a remote engine) stops the orchestrator at start with the reason.
- A sandbox that cannot reach the relay when a step starts: the run could not test, with the address it tried and the connection error.
- A refused redirect or compressed success response, a credential the relay could not open, or a call interrupted by the relay stopping means the run could not test. The decision survives a takeover. When the listener stops, the orchestrator exits and a restarted worker takes over its jobs.
- A provider connection error, timeout or broken answer means the run could not test if the tester fails or runs out of time. A tester that recovers and succeeds keeps its result.
- If the tester fails or runs out of time with a clean relay record, the sandbox must still reach the relay at the end. If it does, `verify finish` judges the recorded checks, as without the relay: they are kept, checks the tester did not reach stay untested, and the run is BLOCKED because the tester did not finish ([recipe.md](recipe.md)).
- Errors from the provider itself (a refused key, a quota) reach the tester as before.

The only way back to keys in sandboxes is your configuration: unset `MODEL_RELAY_URL` and `MODEL_RELAY_PORT`, or set `MODEL_RELAY_PORT=0`. The orchestrator reads the key once when a step starts and decides on that key: a key replaced in Settings meanwhile counts from the next step. A step whose key went in before the relay was turned on (a run taken over from an older orchestrator) keeps only that earlier write; nothing more goes in.

#### Limits

The relay answers only `GET /model/healthz` and the model routes of a valid token. It does not follow redirects. Each request may be 64 MB; each step may run 16 requests at once and 600 a minute, each owner 32 at once and 1,200 a minute on one orchestrator (counted per orchestrator, not across several). It ends streams that stay silent for 5 minutes. It passes on only the response headers a client needs, in their expected form, and replaces the key wherever it appears in an answer. It never logs a request body, a response body or a key.

These limits bound requests, not money: anyone who copies an active step's token can spend model usage through the relay until the step ends. Set a spending limit at the provider for the keys your testers use. The provider endpoint is trusted with the key; the relay cannot keep a key from a provider that means to leak it.

Settings shows each user what this installation is configured to do with their tester account (out of sandboxes, in, or per platform), and only while a current orchestrator of this version reports it. Each run records what actually went in, at the moment the orchestrator writes a credential into its sandbox: a sentence in the job log and in `runs.credential_note`. The note only grows: every credential any attempt wrote stays in it. `runs.credential_record` = 1 is set when the run's job ends and every write is accounted for; otherwise it stays empty, which means unknown ([Pull requests from forks](access.md#pull-requests-from-forks)). Older orchestrators write no records, and a job one of them held at any point stays unknown: drain them before relying on these records. Settings' promise ends at most a minute after the orchestrator's last report was written, by the server's clock: a worker clock that is off changes nothing.

### SSH

```bash
-e SANDBOX_PROVIDER=ssh \
-e SANDBOX_TRUSTED_OWNER=alice \
-e SSH_HOST=ci@ci.example.com \
-e SSH_PRIVATE_KEY="$(cat gespann_ci_key)" \
-e SSH_KNOWN_HOSTS="$(ssh-keyscan ci.example.com)"
```

| Variable | |
|---|---|
| `SSH_HOST` | `user@host` (required) |
| `SSH_PORT` | default 22 |
| `SSH_PRIVATE_KEY` | the key itself (`\n` for line breaks works too); or `SSH_KEY_FILE` with a path |
| `SSH_KNOWN_HOSTS` | the host's key line; then a changed host key stops gespann. Without it, the first key seen is pinned in `DATA_DIR/ssh/known_hosts` |
| `SANDBOX_ROOT` | directory on the host for the sandboxes (default `~/gespann-sandboxes`); letters, digits, `. _ - /` only |

Each sandbox is a directory under `SANDBOX_ROOT`. Every command gespann runs there has it as `HOME`, so `~/.codex` and gespann's own install stay per sandbox. On a host with a screen (`DISPLAY` set and Xvfb installed), each sandbox gets its own virtual screen while it runs a job, so parallel testers never see each other's browser: gespann starts Xvfb on a free display and sets `DISPLAY` for everything in that sandbox, Codex's browser tool included when its config forwards `DISPLAY` (step 7). When a project picks screen sizes on its Setup page, the run's screen grows to fit them. With one size, the tester sets it with its browser tool's resize (Playwright's MCP server has `browser_resize`). With two or more, `gespann verify prepare` also starts the mirror (`gespann mirror`): a page on `127.0.0.1` that shows the copy at every size side by side and repeats each click, entry, key, scroll and page change of the size the tester drives in the others, so the tester goes through every check once for all sizes. It reaches the copy through a small proxy on the same address, which drops the copy's `X-Frame-Options` and CSP `frame-ancestors` so the copy loads in a frame. The run's screen then fits the mirror, up to 4K. The SSH user's own `~/.codex/config.toml` is linked into every sandbox: give Codex its browser or computer-use tool there (e.g. an MCP server such as Playwright's on an Xvfb display), and export `DISPLAY` at the top of the user's `~/.bashrc` so `gespann shot` sees the same screen. When the mirror is visible, the full screenshot and each size crop come from the same frame. If a screenshot cannot be captured, the previous image and size crops stay available. All projects still share the machine's user, its processes and its Docker engine, and PR code runs with that user's rights: use a dedicated user on a machine that holds no secrets you would not hand to a PR. Use a fresh, dedicated SSH account and host when switching the trusted owner, or when migrating from an account previously used by different owners. SSH fork tests require explicit opt-in ([Pull requests from forks](#pull-requests-from-forks)). Recipes should name their Docker projects and ports after `$GESPANN_RUN` so two projects can run side by side. gespann starts no login shell: check with `ssh ci@ci.example.com 'command -v node npm git codex'` that the tools are on that `PATH`.

### Remote

A sandbox service you reach over HTTP: an adapter of your own that turns gespann's calls into a vendor's API (cloud VMs, a Kubernetes operator, a pool of machines). gespann sends one request per sandbox call; the protocol is in [remote-sandboxes.md](remote-sandboxes.md).

```bash
-e SANDBOX_PROVIDER=remote \
-e SANDBOX_REMOTE_URL=http://sandboxes.internal/api \
-e SANDBOX_REMOTE_TOKEN=$(openssl rand -hex 32)
```

| Variable | |
|---|---|
| `SANDBOX_REMOTE_URL` | the service's base URL (required) |
| `SANDBOX_REMOTE_TOKEN` | bearer token on every request, at least 32 characters (required); the service checks it |

At startup the orchestrator reads the service's `GET /info` (its name for the job logs, the sandboxes' home, how many jobs it allows at once, how often to poll) and waits up to 10 minutes for it. While the service does not accept connections or answers 503, each call tries again for up to 10 minutes, so a deploy of the service pauses running tests instead of failing them. Reach the service directly, not through a proxy that cuts long requests: starting a sandbox can take minutes.

#### Prepare a Debian or Ubuntu host

These steps set up a CI server so the tester can click through the app in a real browser. Run them as an admin on the host; `GESPANN_IP` is the address your gespann server connects from.

1. A user for gespann, with Docker but without sudo. PR code runs as this user.

   ```bash
   sudo useradd -m -s /bin/bash -G docker gespann
   ```

2. Its key, usable only from the gespann server. Generate the key pair anywhere; the private half goes into `SSH_PRIVATE_KEY`.

   ```bash
   ssh-keygen -t ed25519 -N '' -f gespann_ci -C gespann
   sudo install -d -m 700 -o gespann -g gespann /home/gespann/.ssh
   echo "from=\"$GESPANN_IP\",no-agent-forwarding,no-X11-forwarding,no-port-forwarding $(cat gespann_ci.pub)" \
     | sudo tee /home/gespann/.ssh/authorized_keys
   sudo chown gespann:gespann /home/gespann/.ssh/authorized_keys && sudo chmod 600 /home/gespann/.ssh/authorized_keys
   ```

3. SSH reachable from the gespann server. With ufw, and only for that address:

   ```bash
   sudo ufw allow from "$GESPANN_IP" to any port 22 proto tcp comment gespann
   ```

4. Tools for the user: Node.js 22.18 or newer, git, curl and Docker system-wide; Codex, Playwright's MCP server and a matching Chromium in the user's home. Chromium also needs its system libraries (`npx playwright install-deps chromium` as an admin).

   ```bash
   sudo apt-get install -y xvfb imagemagick ffmpeg
   sudo -u gespann -H bash -c 'cd ~ && npm i -g --prefix ~/.local @openai/codex @playwright/mcp \
     && PLAYWRIGHT_BROWSERS_PATH=~/.cache/ms-playwright node ~/.local/lib/node_modules/@playwright/mcp/node_modules/playwright/cli.js install chromium'
   ```

5. A virtual screen for the browser, display `:77`:

   ```bash
   sudo tee /etc/systemd/system/gespann-xvfb.service <<'EOF'
   [Unit]
   Description=Virtual screen :77 for the gespann tester
   [Service]
   User=gespann
   ExecStart=/usr/bin/Xvfb :77 -screen 0 1440x900x24 -nolisten tcp
   Restart=always
   [Install]
   WantedBy=multi-user.target
   EOF
   sudo systemctl daemon-reload && sudo systemctl enable --now gespann-xvfb
   ```

6. The environment every gespann command sees. gespann starts no login shell, so these lines go at the very top of the user's `~/.bashrc`, before its check for interactive shells:

   ```bash
   export PATH=/home/gespann/.local/bin:$PATH DISPLAY=:77 PLAYWRIGHT_BROWSERS_PATH=/home/gespann/.cache/ms-playwright
   ```

7. Codex's browser tool, in `/home/gespann/.codex/config.toml`. gespann links this file into every sandbox. `env_vars` passes the sandbox's own `DISPLAY` to the browser; a fixed `DISPLAY = ":77"` in `env` would put the browsers of parallel jobs on one screen:

   ```toml
   [mcp_servers.browser]
   command = "/home/gespann/.local/bin/playwright-mcp"
   args = ["--browser", "chromium", "--viewport-size", "1440x900"]
   startup_timeout_sec = 60
   env_vars = ["DISPLAY"]
   env = { PLAYWRIGHT_BROWSERS_PATH = "/home/gespann/.cache/ms-playwright" }
   ```

8. Check over SSH from the gespann server (the key works only from there; add your own address to `from=` for a check from elsewhere): `ssh -i gespann_ci gespann@<host> 'command -v node npm git curl docker codex playwright-mcp; echo $DISPLAY'` lists every tool and `:77`. Then set the variables above on the orchestrator and deploy; its log line `sandboxes: ssh` confirms the provider.

Undo: `sudo ufw delete allow from "$GESPANN_IP" to any port 22 proto tcp`, `sudo systemctl disable --now gespann-xvfb`, `sudo userdel -r gespann`.

## Server module

`SERVER_MODULE=/path/to/module.js` loads an ES module whose default export gets the server's environment and returns an object with a `name` (sync or async). Every other part is optional ([src/server/extension.ts](../src/server/extension.ts)):

- `routes(app, { user })` mounts routes on the server's Hono app, before the web app. `user(c)` is the signed-in user (`{ id, login }`) or null. API calls under `/api/` need the header `x-gespann: 1`; your own paths guard themselves against cross-site posts.
- `links` puts links in the sidebar for signed-in users, e.g. `[{ label: "Usage", href: "/usage" }]`.
- `settings(user)` returns sections for the Settings page, listed under *Account & billing* beside the built-in ones, each with its badge text: `{ id, title, description?, badge?, rows }`. A row is text, a meter (`value` of `max`), a button, a number field, a summary (a box with a name, a line, a button and a bar), a table (columns and rows, each row with an optional button), a heading or a note; text, meter, button and number rows that follow each other share one box. A button POSTs to its `action`, or a summary's or table's button opens its `href` (https: or mailto: only). Buttons and fields POST JSON to a path under `/api/` that your `routes` serve; answer `{ redirect: url }` to send the user on (a checkout, say), `{ error }` to show a message, or anything else to reload the section. `/settings#<id>` opens a section. If `settings` throws, only its sections are missing.
- `signIn` adds ways to sign in next to GitHub, e.g. Google, Microsoft or your company's SSO through an identity provider. Each method is `{ id, label, authorizeUrl({ redirectUri, state }), identify({ query, redirectUri }) }`: `label` is its button on the sign-in page, `authorizeUrl` says where the browser signs in, and the provider sends it back to `redirectUri` (`<BASE_URL>/auth/with/<id>/callback`, register it there) with `state` unchanged. gespann checks `state`, then `identify` turns the callback's query into `{ subject, email? }`: the person's stable id at the provider (throw when the sign-in failed). gespann reads repositories through GitHub, so the first sign-in of a `subject` ends with "Connect your GitHub account": the GitHub sign-in links the two. With such methods gespann keeps each user's GitHub token, sealed with `SESSION_SECRET`, and later sign-ins refresh it and re-read the repositories without a trip to GitHub; when the token stopped working, the user reconnects the original GitHub account. Login name changes are supported because the link uses the stable account ID. `ALLOWED_USERS` still decides by GitHub login.
The module runs in the UI; the orchestrator asks it through the UI's internal API.

- `admit(job)` runs before a job takes a sandbox. Return a string and the job fails with `not started: <string>` (a PR gets a neutral check with that text); return null to let it start; return `{ waitMs, reason }` to put it back into the queue for that long (no sandbox time, its log says `waits for a sandbox start: <reason>`, the PR shows it waiting for a sandbox), after which it is asked again. `job` names the job (`jobId`), its `kind`, its project (`projectId`), the project's `owner` (`{ id, login }`), the `platform` its sandbox runs on (`linux` or `macos`), the repository (`repo`, `owner/name`) and whether that repository is `private` on GitHub. For `admit`, gespann asks GitHub for the repository's visibility as the job asks (one call per job, by repository id), so a repository that switched visibility counts as it is now; when GitHub does not answer within 10 s, `private` is true. `jobEnded` gets the value last seen.
- `jobEnded(end)` runs after a job ended and gave its sandbox back, with its status and `seconds` from start to end (the sandbox time Settings shows), once per job. When it throws, the orchestrator tells it again later; it never fails the job.
- `jobCap(owner)` caps how many jobs of an owner's projects run at once: return `{ jobs, reason }` or null for no cap. A job over the cap waits in the queue and starts when one of the owner's jobs ends; it does not fail. The UI asks every 10 s and writes the caps to the database, where the orchestrator reads them when it picks the next job; answer right away from memory, without a network call. Settings → Sandboxes lets the owner choose at most the cap and shows `<reason> allows <jobs> at once`. Without `jobCap`, or when it throws, there is no cap.
- `mayDeleteProject(project)` runs before a project is deleted, alone or with its owner's account. `project` is `{ id, repo, owner }`. Return a string to refuse with that message; nothing is deleted then. An error refuses too. Only check here and change nothing: the deletion may still be refused after it.
- `mayDeleteUser(user)` runs before an account is deleted, before `mayDeleteProject` of the projects it owns. Return a string to refuse, e.g. "Cancel your plan first."; nothing is deleted then. Read-only, like `mayDeleteProject`.
- `projectDeleted(project)` and `userDeleted(user)` run after the deletion committed. Free what your module keeps (warm sandboxes, usage caches, its records of the user, as far as the law lets it) here. When one throws, gespann calls it again every minute, also after a restart, until it returns. gespann records this work only when the module has the hook, and keeps it while the server runs without the module (it logs `deletion work waits for a server module hook` at startup); it is delivered once the module is back. The same holds for the job ends a purge keeps for `jobEnded`.
- `userNotDeleted(user)` runs when `mayDeleteUser` allowed an account deletion that then did not happen (a project's check refused, or the list of projects changed). Let go of what you hold for the deletion, e.g. a stop on new purchases. When it throws, gespann only logs it, so such a hold should also run out on its own.
- `priority(owner)` orders the queue: jobs of owners with a higher number start first (default 0). Among owners of the same priority, the one with fewer running jobs goes first, so one owner's many queued jobs do not hold up everyone else's; then the oldest job. Asked and written to the database like `jobCap`.

The log says `server module: <name>` at startup.

```js
// module.js: e.g. a quota per user
export default (env) => ({
  name: "quota",
  admit: (job) => (overQuota(job.owner.login) ? "the monthly quota is used up" : null),
  jobEnded: (end) => record(end.owner.id, end.seconds),
  jobCap: (owner) => (isSmallTeam(owner.login) ? { jobs: 2, reason: "your quota" } : null),
});
```

```js
// sso.js: sign in through an OpenID Connect provider (Keycloak, Authentik, Okta, …)
export default (env) => ({
  name: "sso",
  signIn: [{
    id: "sso",
    label: "Continue with company SSO",
    authorizeUrl: ({ redirectUri, state }) =>
      `${env.OIDC_ISSUER}/authorize?` + new URLSearchParams({ client_id: env.OIDC_CLIENT_ID, redirect_uri: redirectUri, response_type: "code", scope: "openid email", state }),
    identify: async ({ query, redirectUri }) => {
      const res = await fetch(`${env.OIDC_ISSUER}/token`, {
        method: "POST",
        body: new URLSearchParams({ grant_type: "authorization_code", code: query.code ?? "", redirect_uri: redirectUri, client_id: env.OIDC_CLIENT_ID, client_secret: env.OIDC_CLIENT_SECRET }),
      });
      if (!res.ok) throw new Error(`token endpoint: ${res.status}`);
      const { access_token } = await res.json();
      const me = await (await fetch(`${env.OIDC_ISSUER}/userinfo`, { headers: { Authorization: `Bearer ${access_token}` } })).json();
      return { subject: me.sub, email: me.email };
    },
  }],
});
```

## Mail

gespann mails a project's owner when its jobs keep going wrong. Each user picks in Settings → Mail which kinds they want and after how many in a row:

| Kind | Default | Counts |
|---|---|---|
| A PR could not be tested | on, after 3 | runs that ended without a verdict: sandbox, agent or a server module refused the job |
| The copy of your app could not be built | on, after 1 | failed setups |
| A PR failed its test | off | runs with the verdict FAIL (the PR's check and comment say it already) |
| A test was blocked | off | runs with the verdict BLOCKED |
| Weekly report | on | every Monday (UTC), per project with a run that ended or a PR merged in the week before: the project's [weekly report](measure.md#counted-by-gespann) |

The weekly report has no streak: the UI looks every hour and mails each project's report for the week that ended last, once (`report_mails`); a failed send is tried again an hour later. Each other kind counts the project's ended jobs in a row. Once the count reaches the user's number, one mail goes out; the next only after a job of the same group (runs, or setups) ended otherwise and the trouble started again. Cancelled runs, skipped runs and runs with merge conflicts neither count nor break a streak. The mail names the repository, the last PR, the reason and a link to the run.

The address comes from the sign-in: GitHub's verified primary address (the app needs *Email addresses: Read-only* under *Account permissions*; apps created before it was added need it ticked and each user accepts it at their next sign-in), otherwise the public profile address. Another sign-in of a [server module](#server-module) can bring one too. A sign-in's address never replaces one the user entered. A user without one is asked once, right after signing in, and their address counts once they open the link gespann mails to it (valid for 24 hours). Settings → Mail changes it.

`SMTP_URL` takes any SMTP server or mail service with SMTP (Amazon SES, Mailgun, MailerSend, Postmark, Resend, your own): `smtps://` uses TLS from the start (port 465), `smtp://` upgrades with STARTTLS (port 587) and refuses to send without it, except to a relay on the same machine (`localhost`). Put a user name or password with `@` or `:` in percent-encoded (`%40`, `%3A`). The startup log says `mail: over <host> from <MAIL_FROM>`. Without `SMTP_URL` the instance sends nothing, asks nobody for an address, and writes each mail it would have sent to its log. A refused job alert is logged (`alert mail`). The next job in the same failure streak can trigger another attempt.

## GitHub App

Open `/setup` on your instance, enter `ADMIN_TOKEN` in the sign-in form, and click **Create GitHub App**. A setup session lasts 10 minutes. Scripts can send `Authorization: Bearer <ADMIN_TOKEN>` to `GET /setup`. GitHub creates the app from a manifest (checks write, pull requests write, contents write, commit statuses read, email addresses read, organization members read, and pull request, issue comment, repository, member, membership, organization, check run and status events) and sends you back; gespann stores the credentials. Use `/setup?org=<name>` to create it under an organization. GitHub then opens the app installation page. Install it on the repositories to test. After setup, recreate the UI container with the same volume and session secret, leaving out `-e ADMIN_TOKEN` unless you need the [operator API](#operator-api).

Old setup links using `?token=` redirect to a clean URL and log a deprecation warning for one release. Rotate any administrator token previously used in a URL.

You can configure an existing app through the UI service's environment. Set `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`. These override the stored values. The app's webhook URL is `<BASE_URL>/github/webhook` and its user authorization callback is `<BASE_URL>/auth/github/callback`.

### First tested PR

1. Visit your HTTPS address, sign in and select a tester in **Settings**. Complete the sign-in or provide your own API key. Tester time is charged to that account.
2. Install the GitHub App on a repository you control with an app that can start directly in the sandbox. On **Projects**, add that repository. Wait for the project's environment setup to finish.
3. Check the recipe and target branches on the project page, then click **Start** to enable PR testing.
4. Open a ready-for-review PR from a branch of that repository. Make a small visible change that matches the recipe's triggers and targets an enabled branch. After its CI passes, look for `gespann/verify` on the PR and the run on the project page.

## Operator API

Instance operators can use `Authorization: Bearer <ADMIN_TOKEN>` for these routes. The token has access across all projects. Removing `ADMIN_TOKEN` disables these routes.

| Request | Result |
|---|---|
| `GET /ops/projects` | projects, sandboxes and recent runs |
| `POST /ops/projects/:id/runs` with `{"pr":123}` | queues or joins a run for that PR and returns its run ID |
| `POST /ops/projects/:id/suggest` | queues a recipe suggestion |
| `GET /ops/projects/:id/jobs` | recent jobs for the project |
| `GET /ops/runs/:id` | run state, verdict and job details |

## How a project works

1. A user signs in with GitHub and picks the agent's model provider once in **Settings**:
   - **ChatGPT plan**: `codex login --device-auth` in a short-lived sandbox. gespann keeps the resulting `auth.json` encrypted and deletes the sandbox.
   - **OpenRouter**: the user pastes their own API key (checked with OpenRouter, then kept encrypted) and types any OpenRouter model id that calls tools and reads images, or picks one of a short list: four cheap vision models and two free ones, each with an estimated cost per test. They are suggestions: none is tested through OpenRouter by us (the page says so) (`OPENROUTER_PICKS` and `OPENROUTER_FREE_PICKS` in `src/server/openrouter.ts`). Free models cost nothing but OpenRouter rate-limits them hard, so a run can stop halfway. Every Codex step then runs `codex exec` with OpenRouter as its model provider (`wire_api = "responses"`). The key is written into the sandbox (`~/.gespann-openrouter-key`, mode 600) just before a Codex step, read into `OPENROUTER_API_KEY` and deleted before Codex starts, and `shell_environment_policy.exclude` keeps it out of the commands Codex runs. Like the Codex sign-in, it is still within reach of code running as the sandbox's user while Codex runs (Codex's process environment), so gespann tests a PR from a fork only when a maintainer approved its head ([Pull requests from forks](#pull-requests-from-forks)). Codex knows only OpenAI's models; gespann passes the model's context size from OpenRouter so Codex compacts in time. The user pays OpenRouter per token.
   - **Claude Code**, **GitHub Copilot** or **Grok**: Copilot and Grok can also sign in with a device code, like Codex: the orchestrator runs `copilot login --device-code` or `grok login --device-auth` in a short-lived login sandbox and Settings shows the code. Copilot's login yields a GitHub OAuth token, which gespann keeps as the user's Copilot key. Grok's yields `~/.grok/auth.json`, an access token for 6 hours and a refresh token; gespann keeps the file sealed, refreshes it at xAI's token endpoint before a step when it has less than five hours left or would expire within two hours of the step deadline (one refresh per owner at a time), and gives the sandbox only the access token. An xAI API key, when the user also has one, wins over the sign-in. Instead of signing in the user pastes their key: an Anthropic API key (checked with Anthropic) or the token `claude setup-token` prints for a Claude Pro or Max plan (checked by its form), a GitHub token of an account with Copilot (fine-grained with the permission *Copilot Requests*; classic `ghp_` tokens are refused, Copilot does not take them; checked with GitHub), or an xAI API key (checked with xAI). A model is optional; without one the CLI's default runs, and a project's own model in Setup counts only for Codex and OpenRouter. Each step runs `gespann agent <claude|copilot|grok>` in the repo: the key is written to `~/.gespann-agent-key` (mode 600) just before, and `gespann agent` reads and deletes it before the CLI starts and passes it as `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`, `COPILOT_GITHUB_TOKEN` or `XAI_API_KEY`. Copilot keeps the token out of the commands it runs (`--secret-env-vars`); Claude Code and Grok do not, so as with OpenRouter the key is within reach of code running as the sandbox's user during the step. (Claude Code's own scrub would force every command into its sandbox, without Docker, where the copy cannot run.) Claude Code loads only the user's settings (`--setting-sources user`), so hooks a PR adds under `.claude/` do not run in the tester; Copilot's built-in GitHub tools are off.
2. Adding a repository starts the setup: in the project's own sandbox, Codex reads the repo and writes `verify.yml` (see [recipe.md](recipe.md)), the scripts it calls, `NOTES.md` and `CHECKS.md`. gespann then starts and stops the copy once without Codex to check the recipe.
3. **Start** turns on PR testing. Each matching PR (from a fork only as in [Pull requests from forks](#pull-requests-from-forks)) gets the check `gespann/verify`: the sandbox merges the PR onto its base branch as it is when the run starts (not the older base commit GitHub reports for the PR), brings the copy up, Codex tests it with the sandbox's computer-use tools, and the verdict, screenshots and a recording land on the run page and in a PR comment. A PR that does not merge onto its base is not tested: the run shows *conflict* in grey instead of a verdict, the check stays neutral, and the PR comment and the MCP issue `merge_conflict` name the files and tell the PR's agent to update the branch. gespann never resolves conflicts itself; a push that matches the triggers is tested again, otherwise *Rerun* tests the PR's new head. Without a conflict a PR needs no rebase to catch up with its base: *Rerun* tests the same head on top of the newest base. A PR has one test at a time: a push of a new head stops the test of the old one, and a second start for the head already queued or running (a second webhook, *Rerun*, the MCP tool) joins that run instead of starting another.
4. **Target branches** on the setup page picks which PRs are tested by the branch they go into: *All branches*, or one or more branches such as `main`, or `main` and `develop`. A PR into another branch gets no check and no comment, and the merge gate does not hold it; *Test PR* still tests it by hand. Retargeting a PR (GitHub's *Edit* on the PR) invalidates the old target's result and starts a fresh test if the new target is eligible. Turning a PR into a draft cancels automatic tests. *Test PR* still works on drafts. Narrowing the choice releases held PRs into branches it leaves out. Until a choice is made, the recipe's `trigger.branches` decides; a choice takes its place.

Disconnecting Codex, Copilot or Grok in Settings cancels any pending device-code sign-in. Use the new code if you connect again.

The project sandbox stops after every job, and the Codex sign-in or agent key is only inside it while a job runs. Keys for a project's outside services (Setup → Outside services) are sealed the same way and reach only `gespann verify prepare` of PRs that change that service's code, never of a PR from a fork ([access.md](access.md)).

A sandbox whose cleanup fails stays out of the pool. On Docker and remote providers, the third cleanup attempt deletes a sandbox that still could not stop. Failed deletion stays recorded and retries with the original provider, with at most five minutes of backoff. Once deletion is confirmed, the next job can allocate a replacement.

On SSH, jobs for the affected project wait while the worker retries cleanup. Other projects on the host keep running. On the third attempt, the worker terminates the sandbox's remaining process groups, retries any unconfirmed recipe teardown, and checks that the recorded service ports and the copy's local HTTP port are free. If cleanup still fails, queued and new jobs for that project fail. The run and PR check name the SSH configuration to check. The orchestrator logs the host and sandbox, including at startup if the host is still degraded. Clear leftover processes, containers and occupied ports, and fix any failing recipe teardown on that sandbox. The worker rechecks cleanup in the background. Start a new run once cleanup is confirmed. Removing or replacing the configured SSH host clears its old quarantine on restart. Clean up the old host separately.

### Delete a project or an account

A project's manager (its creator or a GitHub admin of the repository) deletes it at the end of **Project → Setup**, by typing the repository's name. A user deletes their account at **Settings → Delete account**, by typing their GitHub login; the projects they added are deleted in the same step, and the dialog lists them. Deleting an account works only from a browser session, never with an agent's token, and not on a Lite instance (delete its data folder instead). Both are final: gespann keeps no copy. The server logs one line per deletion with ids only (`project deleted`, `account deleted`, then `deleted project removed`).

The server module is asked first and may refuse; then one transaction checks again who may delete what (for an account: that the projects it owns are still the ones the dialog listed) and deletes all of it, or nothing. At once the project leaves every list and page, webhooks for its repository are ignored, nothing new can be queued for it, and weekly reports, alerts, the PR poll and CI restarts skip it. Queued runs and jobs are cancelled. A running test ends through its normal teardown, so its sandbox is stopped and given back (the orchestrator sees the project deleted). Each cancelled run's `gespann/verify` check completes as *Cancelled* with "The project was deleted in gespann", and so does a check that waited for a maintainer (retried every minute until GitHub took it, for up to an hour). The merge gate is switched off, which releases drafts it held. Its stored keys and alert streaks go at once, and published release notes go offline.

The rest goes when nothing runs any more: every minute the server removes deleted projects whose jobs ended and whose sandboxes the orchestrator removed (it retires a deleted project's idle sandboxes like a fork's, and a retired sandbox counts until the provider confirmed its removal). A check still to update on GitHub or a job end the server module has not heard yet holds this for up to an hour; such a job end is then kept on its own, without the project's rows, until the module took it. A sandbox the orchestrator could not remove holds it for up to seven days; then the rows go and the log names the sandbox to remove at the provider by hand. The project's folders go after its rows; one that cannot be removed (a permission error, or a folder on the way that is a symlink or not inside `DATA_DIR`) stays on a list in `deletion_work`, is tried again every minute and is logged until it is gone. Ids of deleted users, projects, runs and jobs are never handed out again: SQLite gives a new row the highest id plus one, so the purge keeps the row that holds a table's highest id, emptied down to its id, and removes it once a newer row exists (`id_holders`). No table is rebuilt, and an older build that inserts rows the same way gets new ids too.

| What | When the project is deleted |
|---|---|
| `projects` row | removed |
| `runs` with verdicts, `jobs` with logs, `run_spans`, `run_clocks`, `run_publications`, `run_check_writes`, `gate_check_writes`, `ratings` of its runs, `webhook_deliveries` that started its runs | removed |
| `holds`, `pulls`, `pr_run_generations`, `pr_observed_times`, `gate_release_requests` | removed |
| `project_access` (stored keys and tester sign-ins), `alert_streaks` | removed at once |
| `report_mails` | removed with the rows (no report is sent meanwhile) |
| `releases` | offline at once, then removed |
| `slots`, and the orchestrator's `slot_cleanup` and `sandbox_creates` of its sandboxes | the orchestrator removes the sandboxes, then the rows go; after seven days the rows go and the log names what is left |
| `ci_check_changes` of its repository | removed |
| The orchestrator's rows of its jobs: `sandbox_intervals`, `job_steps`, `job_procs`, `model_grants`, `credential_writes`, `credential_leases`, `outbox`, `slot_cleanup` | removed |
| `DATA_DIR/runs/<run>/` (screenshots, recordings, verdicts), `DATA_DIR/projects/<id>/` (setup proof, source bundles), `DATA_DIR/releases/<id>/` | removed after the rows; a folder that could not be removed stays listed in `deletion_work` until it is |
| `deletion_work`: the server module's cleanup, checks to cancel, job ends the module has not heard (job, project and owner ids, repository, sandbox time), folders to remove; `hook` names the module hook that owes a line | each line goes once it is done; a line a hook owes stays until that hook returned |
| The `projects`, `runs` or `jobs` row with its table's highest id, and a deleted account's `users` row with the highest id | kept with nothing but its id (and its project, owner and status), listed in `id_holders`, until a newer row exists |
| Other `webhook_deliveries` of the repository | kept until the usual 30-day cleanup |
| The GitHub App installation, checks and comments already posted on GitHub | kept; remove the app on GitHub, and `gespann/verify` from required checks, if gespann should stop for good |

An account deletion removes the user's `sessions`, `api_tokens` (agent tokens and OAuth sign-ins), `oauth_grants`, `identities` (other sign-in methods), `user_repos`, `alert_rules`, `ratings`, `sign_in_starts` and the orchestrator's `login_renewals`, and clears every column of the `users` row: the GitHub token, agent keys and sign-ins, Linear and Jira keys, the mail address and limits. Nothing writes to that row any more, not even a GitHub token refresh or a key check that was still running. Other projects forget that the user approved their key list. The row itself goes at once, or with the last of their projects once that one is removed; until then it has no name, login or key, and signing in again starts a new account. `holds` of other projects keep the GitHub login of whoever approved a test with `/gespann test`, as GitHub keeps that comment.

### Pull requests from forks

Every fork commit waits for approval by a current repository writer or the project creator with repository access. Before approval, its `gespann/verify` check stays pending with *Waiting for a maintainer* and names the exact command for the current head, `/gespann test <full 40-character SHA>`. A person with that access starts it by commenting that command. It approves and tests exactly that commit, and only while it is the PR's head, so a comment GitHub delivers late or again never approves a newer push. If a maintainer sends a bare `/gespann test`, includes extra text, or names a stale SHA, gespann replies with the exact command for the current head. Each waiting commit is scanned first ([access.md](access.md#pull-requests-from-forks)); one whose scan says it looks malicious needs `/gespann test <full SHA> anyway`. The next push from the fork waits again and its check says so. A label never approves fork code, since it stays on the PR across pushes. *Rerun*, the manual start and the MCP tool `rerun` refuse an unapproved fork head with the same message. `/gespann test` (no SHA needed) also works on any other PR and starts or joins a test of its current head, whatever the recipe's triggers say. Webhooks and comments are matched to a project by the repository's id; gespann acts only when the PR it then fetches by name belongs to that same repository; *Test PR*, *Rerun* and the MCP tool `rerun` check the same before they start a run.

A fork run never shares a sandbox: the orchestrator creates a new one for it (outside the project's pool), copies in the project's current recipe, and stops and removes it when the job ends, whether it passed, failed, broke or was cancelled, also after a takeover. If the provider fails to delete it, the sandbox stays marked as a fork's (`slots.fork`) and the cleanup worker retries independently of new jobs. For older fork slots, the sweep first identifies the unique provider that owns the sandbox. SSH slots retain their directories until cleanup verifies the shared host is clear. A repair made during a fork run stays in that sandbox, and its recipe check passes `--fork` too; the project's recipe and its other sandboxes never see it. Every project sandbox gets an access-only copy of the agent's sign-in, built from an allowlist. Codex's `auth.json` keeps `auth_mode`, `tokens.{id_token, access_token, account_id}` and `last_refresh`, with `OPENAI_API_KEY` null and `tokens.refresh_token` the empty string (Codex 0.172.0 refuses the file without that key). Grok's keeps only the selected account's `key`, `create_time` and `expires_at`, and the non-secret `auth_mode`, `user_id`, `email`, `oidc_issuer` and `oidc_client_id` that Grok CLI 1.0.100 needs to read the file. After the step the file is deleted without being read. Before each agent step, a Codex sign-in is refreshed if its access token (JWT `exp`) runs out before the step's own time limit plus 2 hours (the tester's limit grows with its screen sizes), or if it is older than 7 days. The orchestrator runs the official Codex account API in a private temporary directory. The images include Codex. For a native worker, install the Codex CLI on its PATH; a worker without it logs a warning at startup. A restarted step checks the token again before launch. Existing workers can finish during an upgrade. Access-only delivery applies to steps started by the upgraded worker. A Grok sign-in with less than 5 hours left is refreshed at xAI. If a refresh fails while the stored sign-in still lasts the step, the step runs on it, the worker logs a warning and tries that owner's refresh again after an hour. Otherwise the step does not start, and the run says why: OpenAI or xAI did not answer (retry later), the Codex CLI is missing on the worker (the operator installs it), or the vendor no longer accepts the sign-in. Only that last case asks the owner to sign in again, and Settings shows it once. Codex CLI 0.172.0 runs normally on an auth.json without `refresh_token`, and Grok CLI 1.0.100 reads the Grok copy without one. A run job whose fork flag cannot be read fails rather than run as a branch.

A fork run never gets the project's keys for outside services: the orchestrator writes no stored key and passes `--fork` to `gespann verify prepare`, so every service runs as a fake, and the run page, the PR comment and `get_run` say so. The repository is fetched as `refs/pull/<n>/head` from the base repository, so a fork's commits arrive like a branch's.

The orchestrator allows fork runs on Docker with standard isolation settings and on a remote service that provides isolated sandboxes. Shared SSH and custom Docker block forks by default. The UI reports the refusal on the PR and the orchestrator checks the rule again on every job, including after a restart.

`SSH_ALLOW_FORKS=1` allows fork runs for the eligible SSH owner. `SANDBOX_ALLOW_UNSAFE_SHARING=1` also allows forks and multiple owners on shared providers. Both options appear as unsafe overrides in the startup log. Enable them only when all the code and credentials on the host belong to the same trust boundary.

An instance with a shared Codex endpoint key (`CODEX_API_KEY` with `CODEX_BASE_URL` in Lite) refuses fork runs before starting a sandbox.

The remaining risk is the one GitHub Actions has for outside contributors: an approved fork head runs in the project's sandbox while the agent's sign-in is there, so approve only code you have read.

## Agent access (MCP)

Coding agents read runs over MCP at `<BASE_URL>/mcp` (Streamable HTTP, JSON responses, no sessions). An agent signs in with OAuth: it opens gespann in the browser, the user signs in with GitHub and allows it once. Agents without OAuth (CI, scripts) send a personal token from **Settings → Agent access** instead. Either way the agent sees the projects its user sees; `ADMIN_TOKEN` sees all of them. Only hashes of tokens are stored, and every sign-in and token can be revoked under **Settings → Agent access**. Repository grants are rechecked with the user’s sealed GitHub credential after five minutes and before project writes. GitHub removal events drop the affected grants immediately. The next request checks affected memberships again so people who still have access can continue. If GitHub times out or is unavailable, previously confirmed reads continue for up to one hour from the last successful check. If GitHub rate-limits the user's token, the app checks known repositories with its installation credentials. Checks time out after five seconds and retry in the background every minute during grace. Project writes and credential issuance receive no outage grace. Every tool only reads, except `rerun`; none cancels or approves anything:

| Tool | Returns |
|---|---|
| `list_repos` | repositories this account can add through its GitHub App installations |
| `list_projects` | projects with setup state and newest run |
| `list_runs` | runs of a project, optionally of one PR |
| `get_run` | status, verdict, summary, every check, per linked issue (GitHub, Linear or Jira) whether its goal was met, the `issues` to act on and the run's files; `repo` + `pr` gives the newest run of a PR |
| `get_review` | the PR comment as Markdown |
| `get_run_file` | a screenshot as an image; the recording as a link (MCP has no video content); `verdict.json` as text |
| `get_run_log` | the end of the job log |
| `rerun` | starts a new run of the PR at its current head on its base branch as it is now, like *Rerun* on the run page (an agent uses it instead of a rebase when the base changed after a PASS); returns the queued or running run instead of starting one, refuses closed PRs and fork heads nobody approved with `/gespann test <SHA>`, and stops after 3 runs of the same head |

```bash
claude mcp add --transport http gespann https://gespann.example.com/mcp   # then /mcp → gespann → Authenticate
codex mcp add gespann --url https://gespann.example.com/mcp && codex mcp login gespann
```

With a token: `--header "Authorization: Bearer gsp_..."` for Claude Code; for Codex `bearer_token_env_var = "GESPANN_TOKEN"` under `[mcp_servers.gespann]` in `~/.codex/config.toml`.

The OAuth side follows the MCP authorization spec: `401` with `resource_metadata`, protected-resource metadata (RFC 9728) and authorization-server metadata (RFC 8414) under `/.well-known/`, dynamic client registration (RFC 7591) at `/oauth/register`, and the authorization-code flow with PKCE S256 for public clients at `/oauth/authorize` and `/oauth/token`. A client id carries the client's name and redirect URIs, signed with `SESSION_SECRET`, so registration stores nothing; changing `SESSION_SECRET` makes agents register again. Access tokens last an hour; refresh tokens rotate on every use and lapse after 30 days without one. Authorization codes are stored as hashes. They are valid for 5 minutes and can be exchanged once, including after a UI restart with the same database and session secret.

OAuth clients that omit scope use their registered scope, which defaults to `read write`. A client can request `read` to limit access to projects, runs and setup status. Requests for `write` or `read write` also allow reruns and project setup. The browser shows the requested access before you approve it. The account's repository permissions still apply. Existing connections retain their permissions when they refresh unless the client explicitly narrows them.

Request bodies are limited to 16 KiB for OAuth, 256 KiB for the web, operator and MCP APIs, and 4 MiB for GitHub webhooks. Requests over these limits receive HTTP 413.

The Runs page follows PRs as they close and reopen. A periodic sync also repairs missed GitHub events for PRs with runs.

## Merge gate

The gate is a per-project setting (*Merge gate* on the project page), off for new projects, and the only switch that lets a result block a merge. While it is off, every result is reported and the `gespann/verify` check never fails: a FAIL ends neutral, so a branch rule that requires the check still lets the PR merge. Switching it off also neutralizes failed checks on current open PRs and keeps their test verdicts. If GitHub is unavailable, gespann retries the updates, including after a server restart. When it is on, a FAIL fails the check, and a PR with the label `gespann` cannot be merged until gespann's test of its current commit passes. gespann turns the PR into a draft, which GitHub does not merge, and back to ready for review once the test passes. This works on every GitHub plan, also on private repositories without required checks. A current repository writer or the project creator with repository access releases a PR without a passing test by commenting `/gespann approve <full commit SHA>` (needs the `issue_comment` event; apps created before it was added need it ticked under the app's *Permissions & events*), by clicking *Ready for review*, or by removing the label. A new push needs a new pass or approval. Always put the approval command in its own comment with the full SHA. A missing or stale SHA or extra text gets a reply with the exact command for the current head. `/gespann approve <full commit SHA>` works on every PR, also without the label: it ends the commit's `gespann/verify` check as neutral, so a branch rule that requires that check lets the PR merge (a check that already passed stays green). GitHub lets an app switch a PR to draft only with *Contents: Read and write*; apps created before the gate need that permission raised and the installation needs to accept it. Without it, PRs are still tested but not held. Each sandbox checkout gets a [read-only token scoped to its repository](access.md#github-checkout).

Each GitHub request allows up to 20 seconds for the full response, including its body. An action that reads several pages can keep going as each request completes within its own deadline.

A run starts only after the PR's other checks passed (see the recipe docs). CI that reports through check runs (GitHub Actions) is seen with the app's checks permission. CI that reports commit statuses (Buildkite, Jenkins, CircleCI) needs *Commit statuses: Read-only*; apps created before it was added need it ticked under *Permissions & events*, and the installation needs to accept it. Until then those statuses are not waited for.


Subscribe the GitHub App to Repository (repository Metadata: read), Member, Membership and Organization (organization Members: read). Installation and Installation repositories events are automatic. Existing installations may need owner approval of the new permission. Installation changes and repository transfers reconnect the existing project by repository ID, preserving its run history. Signing in also refreshes its installation, name and default branch.

If a PR or comment arrives before a repository move is confirmed, gespann gives the lookup two seconds. If GitHub is unavailable, it uses the stored connection and retries the lookup in the background. If that retry finds a new connection, gespann also retries the PR event when the old connection failed.

An operator can immediately revoke a user’s browser sessions, MCP credentials and stored repository access with `POST /ops/users/<numeric-github-user-id>/revoke` using the operator bearer token. A subsequent sign-in starts again with current GitHub permissions.

## Rotate the instance secret

1. Upgrade every server and worker on the existing key. A rolling deploy keeps
   the existing session format. Rotation and revocation require an operator command.
2. Back up the database with its key. Stop all servers, workers and other SQLite
   clients. Keep them stopped until maintenance succeeds. The command needs
   exclusive database access across every batch. Do not roll back to an older
   binary after migration without restoring its matching backup.
3. Give the maintenance process the normal database path, the new `SESSION_SECRET`
   and the old `SESSION_SECRET_PREVIOUS`. A generated secret lives in
   `.session-secret` beside the database. Run `gespann rotate-secrets`.
   A normal restart respects GitHub App environment overrides. If maintenance
   identifies a dormant unreadable field, restore its matching key or replace
   that stored field on the current key using `gespann repair-github-secret privateKey`
   (also accepts `webhookSecret` and `clientSecret`). Run this with the working
   override while the existing services are still online, then retry maintenance.
4. If interrupted, rerun with the same two keys. Keep both with any intermediate
   backup. The command checks every encrypted row with the active key before
   reporting completion. Restart the upgraded server and workers with the new
   key and remove the previous key. Check a stored tester login and GitHub App.
5. Browser sessions are stored only as SHA-256 hashes of their cookie; every
   start rewrites any stored in plain text by an older version, and they stay
   signed in. To also
   revoke all browser sessions, OAuth codes, access tokens and refresh grants,
   set a fresh `BROWSER_SESSION_REVOCATION_ID` for the maintenance command.
   Personal API tokens remain valid and can be revoked individually in Settings.

For image updates, review the dated Debian snapshot, Docker package revisions and signing-key hash together. The fixture and Lite builders use images built from the current checkout. Supply a manifest digest for an external image override. Run `node scripts/refresh-build-pins.mjs` to refresh the base image digests and npm integrity locks. Review a Grok update by hashing each decompressed executable for the four platforms in `src/verify/toolchain/grok.json`. When updating Playwright, use the locked CLI's `install --dry-run chromium` for Linux x64 and arm64 and update the matching directory, URL and SHA-256 for each archive in `lite/sandbox/toolchain/browser-archives.txt`. Build both Linux image architectures and launch Chromium before deployment.
