# Building blocks: services a copy often needs, ready in gespann

Most apps need the same few things next to them: a database, a cache, somewhere for mail to go, a sign-in provider. Instead of each recipe starting them with scripts of its own, gespann keeps them as building blocks. A recipe names the ones it needs in `uses`:

```yaml
uses:
  - postgres: { version: 16, seed: "$GESPANN_PROJECT/seed.sql" }
  - redis
  - mail
  - oauth
```

Each block runs as a Docker container on the sandbox (Linux sandboxes only). For each run:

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

## When a block is not enough

A block covers the common case. Everything else stays as before: `services` for a fake of your own, `access` for a provider the app should reach with a key ([access.md](access.md)), the recording proxy for HTTP APIs whose answers matter.
