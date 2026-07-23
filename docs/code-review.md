# Consolidated Codex review

Sprawl carries a genericized version of Waypoint Chat's consolidated review
system. It runs four specialist reviews in parallel, consolidates their evidence
into one structured result, posts a readable PR summary plus bounded inline
comments, assigns a `codex-merge-safety: <1-5>` label, and publishes the
`Codex Merge Safety Gate` commit status.

## Reviewer tracks

1. Correctness and regressions
2. Security and trust boundaries
3. Reliability, data integrity, and operations
4. Code health and test risk

The prompts are specific to Buzz's Rust/Nostr architecture and the Sprawl
deployment surface: NIP authorization, community isolation, Postgres/Redis/S3,
WebSockets, git hosting, Helm, Kubernetes, and Azure. Waypoint-only React,
Supabase, Linear, Cursor, and autofix behavior is intentionally excluded.

## GitHub configuration

Required repository secrets:

- `AZURE_OPENAI_API_KEY`
- `AZURE_OPENAI_RESPONSES_ENDPOINT`

Required repository variable:

- `AZURE_OPENAI_CODEX_DEPLOYMENT`

The Azure endpoint must include the full `/openai/v1/responses` suffix. The
deployment variable is the Azure deployment name, not necessarily the public
model label.

## Trigger and trust policy

Ready same-repository PRs are reviewed on open, reopen, and synchronize.
The secret-bearing workflow uses `pull_request_target`, so GitHub loads it and
the reusable reviewer only from the trusted base revision. The reviewed head is
checked out explicitly as read-only data. External fork PRs receive a successful
"automated secret-bearing review safely skipped" terminal status and remain
subject to normal human review requirements. Draft PRs can be reviewed manually
from the Actions UI with their PR number.

Each specialist runs with:

- the API key isolated behind `openai/codex-action`
- sudo removed
- Codex's read-only permission profile
- no direct network access
- a same-repository/write-access trigger requirement
- a dedicated `codex-review` GitHub Environment containing only the two Azure
  review credentials

Specialist output moves between jobs as text. The final publishing job checks
out its renderer from the PR's trusted base SHA, so reviewed code is never
executed with PR-write permissions. An always-running trusted finalizer publishes
an overridable failure status if preparation, Azure, consolidation, rendering,
or publication fails before the normal terminal status is written.

## Merge gate

The gate fails only when the consolidated structured payload contains at least
one blocker. A collaborator with `maintain` or `admin` permission can apply the
`codex-review-override` label after a failed gate when a finding is demonstrably
irrelevant. The workflow verifies both the actor permission and current failed
status, publishes success for the current head SHA, and immediately removes the
label. The override is one-shot; a new commit requires another review or
override.

Automated review is bounded to 500 changed files and a 2 MiB diff. Larger PRs
fail closed without invoking the model and require a human review or one-shot
override.

If branch protection is enabled, require `Codex Merge Safety Gate`, not the
entire workflow. This lets a valid one-shot override replace a failed status.

## Local validation

```sh
node --test scripts/review/render-codex-review.test.mjs
```
