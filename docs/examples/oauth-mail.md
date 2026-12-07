# Example recipe for an app with sign-in and mail

This example tests an app where users sign in with an OAuth or OpenID Connect provider (Google, GitHub, Auth0 and similar) and get mail (magic links, invitations, receipts). gespann starts three [building blocks](../kits.md):

| Block | Stands in for | What the tester can do |
|---|---|---|
| `postgres` | your database | nothing to do: the app reads `DATABASE_URL` |
| `oauth` | your sign-in provider | sign in as any user name, no password |
| `mail` | your mail provider | open the inbox at `$MAIL_UI` and follow links in the mails |

No real account and no real mail leave the sandbox.

Save [oauth-mail.yml](oauth-mail.yml) as `.gespann/verify.yml`. The `web` service maps the blocks' variables to the names your app reads. The example uses the names Auth.js (NextAuth v5) reads for a provider with the id `oidc` and an email provider, and sets `AUTH_SECRET` to a random value made in the sandbox. Change the right side to your app's names:

| Block sets | Example app reads |
|---|---|
| `OAUTH_ISSUER` | `AUTH_OIDC_ISSUER` |
| `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET` | `AUTH_OIDC_ID`, `AUTH_OIDC_SECRET` |
| `SMTP_URL` | `EMAIL_SERVER` |

Auth.js reads the sign-in variables by itself. The mail provider needs its server passed in, and it reads it when the app is built too, so the recipe sets `EMAIL_SERVER` and `EMAIL_FROM` for the build step and for the service:

```ts
Nodemailer({ server: process.env.EMAIL_SERVER, from: process.env.EMAIL_FROM })
```

Your app must let the provider be configured by its issuer URL. An app that only knows a hard-wired provider (for example "Sign in with Google" without a custom issuer) needs a test-only provider switch first.

Check the recipe from the repository root:

```bash
gespann recipe
```

It lists the three blocks first, then setup, the web service and the environment. Commit the recipe on your default branch.

- The tester gets a short guide to each block in the sandbox, including how to open the inbox.
- To test the real provider for PRs that change sign-in code, store a key and add an `access` entry: [service access](../access.md).
