# 0046. A release is a signed annotated tag, and a deploy verifies it

Status: accepted · 2026-12-20

## Context

A deployment pins a version, and hosts identify installed bundles by content hash ([0011](0011-content-hash.md)).
Both are identifiers, not signatures: a hash proves two bytes are equal, and a pin says nothing about
who produced the bytes. A private deployment repo could silently follow a branch or a rewritten tag,
and nobody could tell which commit was deployed.

## Decision

- **A release is an annotated Git tag named `v<major>.<minor>.<patch>`** (with a pre-release suffix
  when needed), signed with the release key. The annotated tag object carries the signature over
  the commit; a deployment verifies the tag and checks out the commit that verification resolved,
  so a rewritten tag cannot change what is deployed.
- **A deployment pins the tag name and verifies the signature before checkout.** The deploy repo
  carries the allowed public key; the job refuses a missing, lightweight or badly signed tag and
  checks out the commit that verification resolved. Moving or force-pushing a release tag is not
  how a release changes; a new version is a new tag.
- **Packages published to npm come from a tagged release and use npm provenance.** Publishing runs
  from the public repository's CI with a GitHub OIDC token and `npm publish --provenance`, so the
  registry records the source repository, commit and workflow. This applies when a publishable
  package exists; an unpublished deploy checkout still relies on the signed tag.
- **The private deploy repo is the only place that names the pinned release.** The public repo does
  not carry deployment hostnames or environment.

## Consequences

- The deploy job needs the release public key (private repo) and a Git implementation with `gpg`;
  local deploys use the same check.
- Rotating the release key adds a new allowed key rather than rewriting old tags; old tags remain
  verifiable with the old key until it is removed.
- A signed tag authenticates who released the commit, not that the build is reproducible. npm
  provenance is a separate attestation about the published package's build.
- No release artifact workflow exists until there is a package to publish; the signed tag and its
  verification do not depend on one.
