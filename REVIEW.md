# Reviewing Open Artifacts

Check the PR against each issue acceptance criterion at the current head SHA.
Block on reproducible failures, including any of the following.

- A user can see another tenant's data, read past an ACL, or bypass authorization on a write.
- A disabled or missing feature flag exposes a guarded route, tool or UI.
- A response, log, build artifact or committed file exposes a secret.
- A migration destroys data or removes a column or table that released code still uses.
- UI proof is missing for hosted (`HOSTED=1`) or self-hosted mode. Follow the
  reviewer instructions in [AGENTS.md](AGENTS.md) for designs, states and screenshots.

Cite `file:line` for every behavioral claim. Give the trigger, observed result,
expected result and impact. Search for the same bug across the repo and list
all occurrences in one finding. Link the evidence for missing proof.

Skip lockfiles, generated files and lint or format checks covered by CI.
Limit nits to five total per PR. Use two rounds at most. Report all findings
in the first, then verify fixes and check for regressions. If blockers remain,
leave the PR blocked and escalate to the lead.
