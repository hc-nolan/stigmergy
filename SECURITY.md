# Security

Stigmergy runs agent sessions on the machines you point it at, and a harness runs shell commands, so a
hub is remote code execution by design. Its authentication and the network it sits on are the whole of
the boundary. It is **pre-1.0 and not ready to be exposed**: run it where only you can reach it, or
behind a reverse proxy with sign-in through an OIDC provider configured (ADR 0044), and never on a network you would not hand a terminal to.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting on this repository — **Security** tab → _Report a
vulnerability_ — rather than a public issue. If that is unavailable, open an issue that asks for a
private channel and says nothing about the details.

Include what you did, what happened, the version (a tag, or the commit hash), and the smallest
reproduction you have. Please don't test against a hub that isn't yours.

## What is in scope

- The hub, hostd, the relay, and the packages published from this repository.
- Anything that turns unauthenticated network access into a shell, or a session token into the
  console's authority.
- A redaction miss: tool output is redacted before it is written to the event log, and a secret that
  survives that is a bug here.

Out of scope: a harness's own behaviour (report it upstream, though tell us if Stigmergy is what
triggered it), and a hub deliberately exposed without authentication.

## Supported versions

Pre-1.0: the latest release only. There are no backports, and no security branch.
