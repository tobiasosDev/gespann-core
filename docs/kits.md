# Building blocks: services a copy often needs, ready in gespann

Most apps need the same few things next to them: a database, a cache, somewhere for mail to go, a sign-in provider. Instead of each recipe starting them with scripts of its own, gespann keeps them as building blocks. A recipe names the ones it needs in `uses`:

```yaml
uses:
  - postgres: { version: 16, seed: "$GESPANN_PROJECT/seed.sql" }
  - redis
  - mail
  - oauth
```

Each block of the catalog below runs as a Docker container on the sandbox (Linux sandboxes only). For each run:

1. The blocks start first, before `setup`, so setup steps can already migrate the database.
2. Once a block answers, it appends its addresses to `$GESPANN_ENV`, and every later step sees them as variables (`$DATABASE_URL`, `$SMTP_URL`, …).
3. The tester gets `$GESPANN_WORK/kits.md`: each block, where it runs and how to use it (open the mail inbox, sign in as any user).
4. At the end, after `env.down` and the services, every block's container is removed with its data, also when the run failed. A container that cannot be removed shows as a teardown error.

`gespann recipe` lists the blocks in the run's order.

## The catalog

| Block | Stands in for | Sets | Options |
|---|---|---|---|
| `postgres` | PostgreSQL (the real database) | `DATABASE_URL` | `version` (default 16), `database` (default `app`), `env` (the variable, default `DATABASE_URL`), `seed` (an SQL file loaded once the database answers; a failed seed fails the run) |
| `redis` | Redis (the real cache) | `REDIS_URL` | `version` (default 7), `env` (default `REDIS_URL`) |
| `mail` | a mail provider: Mailpit catches every mail | `SMTP_HOST`, `SMTP_PORT`, `SMTP_URL`, `MAIL_UI` | none |
| `oauth` | an OAuth / OpenID Connect provider (mock-oauth2-server): any user name signs in | `OAUTH_ISSUER`, `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET` | `issuer` (default `default`) |

The database user is `postgres`, its password `gespann`. The OAuth stand-in accepts any client id and secret; `gespann` is set for both.

The addresses are on `127.0.0.1` with a free port per run, so two runs never collide. The blocks listen on `127.0.0.1` only, so an app that runs in a container reaches them with `network_mode: host`.

## Choosing on the Setup page

The project's Setup page lists every block. For each, the owner picks what the setup does:

- **Setup decides** (default): the setup uses the block when the app needs that service.
- **Use**: the setup always uses it.
- **Own setup**: the setup starts that service its own way (a script, a fake of its own), for example when the app needs a database extension the block has not got.

A choice applies the next time the setup runs. The row says when the recipe does not match the choice yet.

## Blocks from the host

Whoever runs gespann can add blocks of their own: stand-ins for outside HTTP services that many of their projects use, such as a payment provider or a parcel carrier. They show up in the catalog and on the Setup page next to gespann's own, and a recipe names them in `uses` the same way. Without any, gespann works exactly as described above. A recipe that names a block this host does not have fails with *unknown building block*.

A host block is a small program instead of a container. gespann runs it behind a server of its own on `127.0.0.1`, on Linux and macOS sandboxes. That server enforces three rules:

- **An uncovered call always fails.** A call the program does not answer, or supports only in part, gets HTTP 400 with an error of type `gespann_uncovered_call`. It is written to `$GESPANN_WORK/misses/<block>.jsonl`.
- **An uncovered call never leaves a PASS.** The run is BLOCKED, with a check that names the call and what to do, even when the app hid the error. A real failure stays FAIL. If no test depends on a call, list it in the block's `ignore` option: `- parcels: { ignore: "POST /v1/usage, GET /v1/stats/*" }`. The call still fails, but does not block the run.
- **Nothing leaves the copy.** A block sends webhooks to local and private addresses only, never to the real service.

The run page, the PR comment and `get_run` name every stand-in a run used, `mail` and `oauth` included. `$GESPANN_WORK/kit-<block>.log` lists each call and webhook without bodies or query strings.

### Adding them

A [server module](self-host.md#server-module) returns them as `blocks`. The runner on its own (a CI runner, your laptop) reads them from the JSON file that `GESPANN_BLOCKS` names, a list of the same objects:

```js
export default () => ({
  name: "blocks",
  blocks: [{
    name: "parcels",                                  // in a recipe: `- parcels`
    about: "Parcel carrier",                          // on the Setup page and in the report
    provides: { PARCELS_URL: "$URL/v1", PARCELS_KEY: "stand-in" },   // $URL: the block's address
    note: "Every parcel ships at once.",              // one line for the tester
    options: { webhook: { about: "where status changes go", kind: "url" } },
    program: `export default (ctx) => async (req) => {
      const { pathname } = new URL(req.url);
      if (req.method !== "POST" || pathname !== "/v1/parcels") return;        // uncovered
      const body = await req.json();
      if (body.insured) return ctx.uncovered("parameter insured");
      const hook = ctx.option("webhook");
      if (hook) void ctx.deliver(hook, { headers: { "content-type": "application/json" }, body: '{"status":"shipped"}' });
      return Response.json({ id: ctx.id("par_") });
    }`,
  }],
});
```

`program` is the source of one ES module without imports of its own files. Its default export gets the context (`url`, `option`, `id`, `uncovered`, `deliver`, `log`, see [blocks.ts](../src/verify/blocks.ts)) and returns a function from `Request` to `Response`, or to nothing for a call it does not know. A `url` option may use `$VAR` from `$GESPANN_ENV`; it is read when the call comes, so `env.up` can still set it.

The code of a pull request runs in the same sandbox and can read a block's program: never put a secret in one.

## When a block is not enough

A block covers the common case. Everything else stays as before: `services` for a fake of your own, `access` for a provider the app should reach with a key ([access.md](access.md)), the recording proxy for HTTP APIs whose answers matter.
