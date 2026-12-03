# Accessibility allowlist

CI compares the PR's [allowlist](allowlist.tsv) with its merge base. Each exemption identifies
one element by its full path, page, width, theme and rule. A new path requires
a fresh reason, even when the tag and label match a removed exemption. For an
explicitly reviewed exception, add or replace the first line of the TSV with
`# allow-a11y-exemption: <reason>`. Give a reason for all new exemptions so
reviewers can see it in the diff. CI accepts the marker only when it changes
in the PR. The browser suite still checks every row against actual violations.
