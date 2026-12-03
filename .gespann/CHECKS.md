Open /, choose Continue with GitHub, and sign in as acceptance-tester with gespann-fixture-password. On /projects confirm acceptance-fixture/gespann-demo is active.
Open /projects/1/runs, enter 42, and click Test PR. Wait for PASS, confirm the passing heading check, and open its screenshot. On revisions with feature flag verdicts, also check the new-welcome off and on results and their screenshots.
From that run, click Pull request and confirm gespann/verify shows success on the local PR #42.
While signed in as acceptance-tester, reproduce the behavior described by the PR diff on the affected Projects (/projects), Setup (/projects/1/setup), Runs (/projects/1/runs), or Settings (/settings) page.
For media retention, use local PRs #54 and #55 to exercise aged closure with unpublished media and closure from a replacement repository.
If Setup or building blocks changed, follow the Building blocks and Prepare checks in NOTES.md.
Use /fixture/restart in the external worker profile to fail PR #51's repair restore or fail one PR #42 job completion write and exercise recovery.
If instance administration changed, open /setup, sign in with `gespann-fixture-admin`, check the change with the connected gespann-fixture GitHub App, then click Open gespann and confirm Projects opens.
Check the closest related flow. Confirm Codex is connected in /settings, or open /projects/new, filter for extra-demo, add it, and wait for Setup to show Recipe ready. In the Rust profile its clean Git checkout uses the fixture HTTPS endpoint and a repository-scoped read token. The offline probe checks anonymous, wrong-repository, and revoked requests, as well as a public checkout.
Use /fixture/github/lifecycle to revoke a linked GitHub token, remove a member's repository access, or remove a repository from its installation.
Use the same page to transfer the demo repository, suspend or delete its installation, and reinstall the App under a new installation ID. Check that the old PR URL redirects to the transferred repository and that suspension or deletion invalidates existing checkout tokens and prevents new issuance.
If a feature flag changed, repeat the affected flow with it on and off. For Merge gate on /projects/1/setup, click Turn on, reload to confirm it, then click Turn off and reload again.
In the offline HTTP sandbox service profile, enable the shared fixture Codex endpoint key at /fixture/restart and test a trusted fork on local PR #42. Check for refusal before sandbox work.
If the CI wait changed, open the local PR #42, click Report pending upstream CI, and test PR #42 again from Runs. Once it shows Waiting for CI, click Mark upstream CI failed on the local PR. Confirm the same run ends SKIP before any sandbox starts and gespann/verify names fixture/ci. Click Reset upstream CI.
If repository permissions changed, follow the reader, writer and pre-upgrade session checks in NOTES.md, including opening and closing the full-screen setup screenshot.
For CI recovery, turn failed upstream CI green on the same head and inspect the retained failure. The local PR also lets you rate limit CI reads. The offline probe checks that a wrong head has no green CI.
