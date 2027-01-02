Open /, choose Continue with GitHub, and sign in as acceptance-tester with gespann-fixture-password. On /projects confirm acceptance-fixture/gespann-demo is active.
Open /projects/1/runs, enter 42, and click Test PR. Wait for PASS, confirm the passing heading check, and open its screenshot. On revisions with feature flag verdicts, also check the new-welcome off and on results and their screenshots.
From that run, click Pull request and confirm gespann/verify shows success on the local PR #42.
While signed in as acceptance-tester, reproduce the behavior described by the PR diff on the affected Projects (/projects), Setup (/projects/1/setup), Runs (/projects/1/runs), or Settings (/settings) page.
If quick branch checks (check_branch) changed, follow Quick check of a branch in NOTES.md.
For media retention, use local PRs #54 and #55 to exercise aged closure with unpublished media and closure from a replacement repository.
If Setup or building blocks changed, follow the Building blocks and Prepare checks in NOTES.md.
Use /fixture/restart in the external worker profile to fail PR #51's repair restore or fail one PR #42 job completion write and exercise recovery.
For verdict publication during cleanup, select the HTTP sandbox service at /fixture/profiles. In its /fixture/restart controls choose Hold next proof cleanup, then test demo PR #42. When the controls show Proof cleanup is paused, open the newest GitHub check for that run and its screenshot. Release proof cleanup and confirm the worker finishes the job. The hold releases automatically after 90 seconds.
If instance administration changed, open /setup, sign in with `gespann-fixture-admin`, check the change with the connected gespann-fixture GitHub App, then click Open gespann and confirm Projects opens.
Check the closest related flow. Confirm Codex is connected in /settings, or open /projects/new, filter for extra-demo, add it, and wait for Setup to show Recipe ready. In the Rust profile its clean Git checkout uses the fixture HTTPS endpoint and a repository-scoped read token. The offline probe checks anonymous, wrong-repository, and revoked requests, as well as a public checkout.
If GitHub account or installation lifecycle, shared Codex endpoint fork refusal, or upstream CI wait/recovery changed, follow the corresponding checks in NOTES.md.
If a feature flag changed, repeat the affected flow with it on and off. For Merge gate on /projects/1/setup, click Turn on, reload to confirm it, then click Turn off and reload again.
If repository permissions changed, follow the reader, writer and pre-upgrade session checks in NOTES.md, including opening and closing the full-screen setup screenshot.
