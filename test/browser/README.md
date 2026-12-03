# Accessibility allowlist

CI compares the PR's [allowlist](allowlist.tsv) with its merge base. When an existing element
moves, update its ancestor path one for one. Its page, width, theme, rule,
tag and label must match the original exemption. For an explicitly reviewed
exception, add or replace the first line of the TSV with
`# allow-a11y-exemption: <reason>`. Give a reason for all new exemptions so
reviewers can see it in the diff. CI accepts the marker only when it changes
in the PR. The browser suite still checks every row against actual violations.
