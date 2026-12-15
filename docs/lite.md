# gespann lite: local, for individuals

gespann lite runs gespann on your own machine for one person: no GitHub App or GitHub API required for local tests. Your coding agent (Claude Code, Codex) commits a change on a branch and asks gespann over MCP to verify it. gespann tests the branch tip merged onto its base branch in a local sandbox folder inside one container, with the same tester, recipe, self-healing, screenshots and recording as the hosted service, and the agent reads the verdict over MCP.

It is for developers who cannot install a GitHub App (company policy, another code host, no remote at all) or want everything to stay on their dev VM or laptop. For teams and pull requests, use [app.gespann.app](https://app.gespann.app).

You need Docker Engine 25 or later (including Docker Desktop or OrbStack), the engine’s local Docker builder, and Node ≥ 22.18 for the launcher. Building the image needs network access to the image and package registries, and to GitHub when using the default source. Once built, Lite includes its matching runner and recipe documentation and can test without GitHub access. Your recipe, container image pulls and model provider can still require network access.

## Start

Install the [CLI](../README.md#cli), then run:

```bash
gespann lite start
```

`start` builds one image (`gespann-lite`) the first time (several minutes). It contains the web app, MCP, orchestrator, bundled runner, Codex, Playwright/Chromium, Xvfb and the Docker CLI. Then it runs one container (`gespann-lite`) with `--network host` and no `--privileged`, binding the UI and MCP to `127.0.0.1:3737` only. It reports success once the UI answers and the orchestrator is connected. Tester sign-in is a separate step.

| Option | Default | |
|---|---|---|
| `--root <folder>` | your home folder | Use a Docker-shareable folder containing your repositories and their Git metadata. Lite mounts it read-only at the same absolute path. |
| `--sandboxes <folder>` | `~/.gespann-lite/sandboxes` | Where each project's sandbox directory lives on the host. Created before `docker create` and mounted read-write at the same absolute path, so `docker compose` bind mounts resolve on the host engine. |
| `--port <n>` | 3737 | The port on 127.0.0.1 (the orchestrator health endpoint uses `port + 1`). |
| `--source <dir or git URL>` | `https://github.com/tobiasosDev/gespann-core.git#main` | Where the image is built from: a gespann-core checkout, or a git URL docker can build from (`<url>#<ref>`). |
| `--build` | off | Build the image again, e.g. after an update. |

```bash
gespann lite status          # is it running, and on which port
gespann lite logs --follow   # the container's log
gespann lite stop            # removes the container; data and sandboxes stay
```

Your data (database, recipes, results) lives in the Docker volume `gespann-lite-data`, and project sandboxes live under `--sandboxes`. Your app's containers run directly on the machine's own Docker engine through the mounted socket, so recipes should name compose projects and host ports after `$GESPANN_RUN` to avoid clashing with your own running services. A new `start` keeps the volume and sandboxes. To free the port and database for the replacement, it stops the previous container and restores it if the new one fails to start. If a start is interrupted, run `gespann lite start` again. It restores any interrupted replacement before starting, or finishes cleanup if the replacement was already ready. `gespann lite stop` also removes containers from an interrupted replacement. Start and stop use loopback UDP port 3737 to prevent overlapping changes.

## Connect your coding agent

```bash
claude mcp add --transport http gespann http://localhost:3737/mcp
codex mcp add gespann --url http://localhost:3737/mcp
```

No sign-in and no token: lite answers only on 127.0.0.1, and every request is the one local user.

The agent calls the tool `verify`:

| Argument | | |
|---|---|---|
| `path` | required | Absolute path of the git repository (under `--root`). |
| `summary` | required | What changed and how a person would see it, like a PR description. The first line is the title. The tester reads it as the PR text. |
| `branch` | optional | Default: the checked-out branch. |
| `base` | optional | The branch the change goes into. Default: `origin`'s default branch, else `main`, else `master`. |

A linked Git worktree needs both its checkout and the main repository’s Git directory under `--root`. The sandbox receives a bundle of committed branches. It cannot read the mounted host repository directly. Only commits are tested. `verify` says when the work tree has uncommitted or untracked files, and refuses a branch that has no commits its base lacks. It answers a `run_id`; the agent follows it with `get_run`, reads the review with `get_review`, screenshots and the recording with `get_run_file` and the log with `get_run_log`. A call for a commit that is already queued or running joins that run; a newer commit replaces an older run of the same branch. `rerun` tests a run's branch again as it is now. `verify` and `rerun` stop after 3 runs of the same commit.

The first `verify` of a repository creates its project (`local/<folder>`). If the merged branch contains a committed `.gespann/verify.yml`, lite validates it and uses it immediately. An invalid recipe fails the run with the validation error. Without a committed or saved recipe, the agent writes one before testing. The web app at `http://localhost:3737` shows projects, runs, screenshots and recordings, and lets you set checks and screen sizes per project. The sandbox sizes its display for those settings so screenshots and video can include the full browser. With no sizes configured, Lite uses its default 1440 × 900 display.

## Model

Codex runs the tester. Two ways:

- **Your ChatGPT plan:** open Settings in the web app and connect it once (device code sign-in).
- **Your own endpoint:** any OpenAI **Responses API** endpoint (Codex does not speak chat completions). Set the variables when you start:

  ```bash
  CODEX_BASE_URL=https://llm.example.com/v1 CODEX_API_KEY=… CODEX_MODEL=… gespann lite start
  ```

  `CODEX_API_KEY` and `CODEX_MODEL` are optional. The launcher passes the variables to the container by name, so the key does not appear on a command line. Settings then shows Codex as connected ("own endpoint"). A model set on a project or in Settings takes precedence over `CODEX_MODEL`.

  Set `MODEL_RELAY_PORT=3741` or `MODEL_RELAY_URL` when starting Lite to enable the [tester model relay](self-host.md#tester-model-relay). With the relay on, Lite's container must reach the endpoint, and the sandbox gets a step token for supported API keys. With the relay off, the API key goes into the sandbox as before.

  Put the endpoint's credential in `CODEX_API_KEY`. Lite refuses a `CODEX_BASE_URL` that includes a user name or password.

Because the container runs with `--network host`, services on your machine are directly reachable on `127.0.0.1` from the sandbox and from `CODEX_BASE_URL`. Containers started by a recipe's `docker compose` run on your machine's own Docker engine and can reach host services the usual way for your engine (`host.docker.internal` or host networking).

Set `GESPANN_REF` when starting Lite to run a different version of the runner instead of the bundled one. Jobs fetch the requested ref from GitHub and may install npm dependencies.

## Jira

Connect Jira once in Settings → Jira: Jira Cloud (email + API token) or Jira Server / Data Center (a personal access token, or a username with password), also inside your company network. Each local run then reads the issues it names, like a pull request does: a key in the branch name (`feature/RAP-123-pay`), in the first line of the `verify` summary, or after a closing word further down (`Fixes RAP-123`). A bare mention (`see RAP-123`) does not count. The tester checks the branch against each issue's description and its images; on Jira Cloud also against up to three Confluence pages the issue links. Every Jira project and Confluence space the connected account can read counts, as nothing is published. When Jira does not answer, the run goes on with the summary alone and says why.

## What lite does not have

- No pull request check and no PR comment: results are in MCP and the local web app only. No merge gate, no waiting for CI.
- No team: one local user, no roles, no SSO, no shared history.
- No Linear: a local run reads Jira issues only.
- No setup tools over MCP (`setup_status`, `add_project`, `connect_tester`, …): `verify` creates the project and prepares it on its first run, and the ChatGPT sign-in is in Settings.
- One test at a time, and no pre-warmed sandboxes: the first run of a repository builds its sandbox.
- No recipe templates learned across repositories.
- Screenshots and recordings are kept until you delete the volume (there is no PR that closes).

## Security

- PR code and the tester run as root inside the `gespann-lite` container, which mounts the host's Docker socket. Anything that runs in a test controls Docker on that machine. Use gespann lite only for your own code on your own dev VM or laptop.
- Within the container, the tester and recipe commands share a Unix account, so the branch's code can read the tester's credential (an access-only sign-in, an API key, or only a step token for an API key on the [model relay](self-host.md#tester-model-relay)) and the run's evidence. Test only branches you trust with those ([what a credential in the sandbox reaches](access.md#pull-requests-from-forks)).
- `--root` is mounted read-only: gespann reads your repositories (git bundle of the local branches) and never writes to them. Git runs on them inside the `gespann-lite` container, so a filter set in a repository's own `.git/config` runs there too: test only repositories you trust. `--sandboxes` is mounted read-write.
- The container uses `--network host` and binds the web app, MCP, health endpoint and (when enabled) model relay to `127.0.0.1` only. The web app and MCP refuse requests for any other host name, so a web page cannot reach them through DNS rebinding.
