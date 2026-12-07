# Example recipe for an app with Redis and a background worker

This example tests a web app that puts jobs into a Redis queue (BullMQ, Sidekiq, Celery and similar) and a worker process that runs them. gespann starts Postgres and Redis as [building blocks](../kits.md) and runs the web app and the worker as two services.

Save [redis-worker.yml](redis-worker.yml) as `.gespann/verify.yml` and adjust it:

| Recipe line | What your app needs |
|---|---|
| `uses: postgres, redis` | The app reads `DATABASE_URL` and `REDIS_URL`. Rename with `env` on the block if needed. |
| `services: web` | Starts the web app on port 3100 and waits until it answers. |
| `services: worker` | Starts the worker. Its `ready` command waits for a line the worker prints once it listens. Change `worker ready` to your worker's line. |
| `env.readiness` | A health address that must return 2xx before the tester starts. Remove it if your app has none. |
| `seeds` | A data state the tester may load, here 50 queued jobs. |
| `prompt` | A short note for the tester, see below. |

Create `.gespann/verify.md` with what the tester should know, for example:

```markdown
Jobs run in the background. After an action that queues a job, wait up to a minute and reload
the page before you judge the result. The worker's output is in $GESPANN_WORK/worker.log.
```

Check the recipe from the repository root:

```bash
gespann recipe
```

It lists Postgres and Redis, the setup steps, both services and the environment. Commit the recipe and `verify.md` on your default branch.

- If the worker is killed or exits with an error before it is ready or before the test starts, the run says which service exited and shows its last log lines. A clean exit (code 0) is not reported, and gespann does not watch for exits during the test.
- A worker that needs an outside API (mail, payments, a model) gets a fake or an `access` entry: [service access](../access.md).
