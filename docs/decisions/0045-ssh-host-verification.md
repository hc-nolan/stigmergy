# 0045. ssh reaches hostd with a verified host key and a hybrid key exchange

Status: accepted · 2026-12-20

## Context

The hub reaches a remote hostd over an ssh tunnel and presents the hostd token inside it. That token
can run `exec` as the host's user. An ssh client that trusts an unknown host key on first contact
(`StrictHostKeyChecking=accept-new`) hands that token to whatever answered, so a recorded or spoofed
connection is a shell. ADR 0011 left the ssh key exchange as a separate decision.

## Decision

- The ssh child runs with `StrictHostKeyChecking=yes` and ssh's own host-key files, so a host key
  that is not already in `known_hosts`, or has changed, fails the tunnel start. There is no
  trust-on-first-use path and no flag to bypass the check; a new host is set up in the hub user's ssh
  configuration before the hub is pointed at it.
- `KexAlgorithms` is restricted to the hybrid post-quantum key exchanges the local ssh offers,
  preferring `mlkem768x25519-sha256` and falling back only to another hybrid. A local ssh with no
  hybrid exchange is refused instead of being left on a classical exchange.
- The tunnel also runs `BatchMode=yes` and `ExitOnForwardFailure=yes`, so a missing key or a failed
  forward fails the start instead of hanging or leaving a tunnel that forwards nothing.

## Consequences

- A first connection to a host whose key is not in the hub user's `known_hosts` fails with ssh's
  "Host key verification failed" message, which names the host key line to verify. A deploy supplies
  the host keys and ssh configuration alongside the hub's other settings.
- Changing a host's key is an explicit edit to `known_hosts`; a reconnect cannot silently accept a new
  key.
- The checks are in the tunnel's own argument list, so every caller of `SshTunnel` or
  `connectSshHost` gets them, and the tunnel test asserts the arguments.
