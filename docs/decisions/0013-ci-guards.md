# 0013. CI guards: GitHub's secret scanning, and a denylist of literal patterns

Status: accepted · 2026-12-07

## Context

The repository is public from its first commit, so whatever is committed stays in its history
(design §12, G14). Two accidents are worth a CI gate: a secret, and something that names the author's
own machine — a home directory, the directory the checkout lives in, a personal mailbox.

Design §12 leaves both open: secret scanning is "gitleaks, or GitHub push protection plus secret
scanning", and the denylist may be "generic patterns, or a list held in a secret", because the list
must not itself leak what it protects against.

## Decision

**Secret scanning is GitHub's.** Push protection and secret scanning are enabled on the repository
and are the platform's own, so there is nothing to pin, update or license, and a secret is refused at
`git push` rather than reported afterwards. No gitleaks job: it would run the same provider patterns
again.

**The denylist is a literal list in the repository**, in `scripts/denylist.mjs`. It matches shapes
rather than names — a home directory, a personal checkout directory, a personal handle, a consumer
mailbox domain — and names the matches that are fine (placeholder users, a GitHub noreply address)
beside them. The file is exempt from its own scan, since it has to write the patterns down.

Two reasons not to hold the terms in a secret: secrets are not passed to a `pull_request` run from a
fork, so the guard would silently skip exactly the contributions nobody can vouch for; and what this
list encodes is ordinary engineering judgement, not a credential.

**The guard is a job in `check.yml`, not a workflow.** It reads `git ls-files` and is plain Node, so
it needs nothing installed and costs a few seconds; one more workflow file would add nothing.

## Consequences

- Secret scanning is not a status check, so branch protection cannot require it. The block happens
  before the secret lands, which is the half that matters, but it also can't be part of "all checks
  green".
- The denylist only catches the categories someone thought of. It is a backstop for `git add -A`,
  not a review.
- A false positive is fixed by renaming the thing, not by widening the rule: the e2e workflow first
  pointed the container's `HOME` at a user-style directory under `/home`, the guard failed it, and
  the path became a scratch directory under `/tmp`. Only genuinely generic words (a placeholder
  user) belong in the allowed list.
- Personal **hostnames** are covered only through the handle rule. An allowlist of public hosts was
  considered and rejected as more upkeep than the risk is worth now; revisit if a hostname ever gets
  close.
- `pnpm test` runs the rules against this repository too, so a leak in the working tree fails before
  it can be committed.
- The patterns are in the repository, and so is the fact that they matter. That is a deliberate
  trade: they are words, not keys.
