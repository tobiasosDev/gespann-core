# Example recipe for a Next.js app with Postgres

This example tests a Next.js app that keeps its data in PostgreSQL and uses Prisma for migrations. gespann starts the database as a [building block](../kits.md), so the recipe needs no Docker Compose file.

Save [nextjs-postgres.yml](nextjs-postgres.yml) as `.gespann/verify.yml` and adjust it to your app:

| Recipe line | What your app needs |
|---|---|
| `uses: postgres` | The app reads its database address from `DATABASE_URL`. If it uses another name, set `env` on the block (`- postgres: { env: POSTGRES_URL }`). |
| `npx prisma migrate deploy` | Your migration command. Drizzle, Knex or plain SQL work the same way. |
| `npm run db:seed` | A script that creates the demo user from `login` and any data the tester should see. It runs on an empty database for every test. |
| `npx next start … --port 3100` | The app listens on a fixed port inside the sandbox. Each test gets its own sandbox, so two tests never share it. |
| `login` | An account that exists only in the copy. Never a real password. |

Check the recipe from the repository root:

```bash
gespann recipe
```

It prints the plan: the Postgres block, then install, migrate, seed, build, the web service and the environment. Commit the recipe on your default branch. The next PR is tested with it.

- The tester signs in with the `login` account and clicks through the change the PR describes.
- If the app calls a payment provider or another outside service, add a fake under `services` or an `access` entry: [service access](../access.md).
- When a check is BLOCKED because the copy lacks data, gespann may attach a `recipe-patch.diff` with the fix. See [troubleshooting](../troubleshooting.md#a-run-is-blocked).
