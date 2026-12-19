# 0044. Sign-in through an OIDC provider, and no token over HTTP once it is on

Status: accepted · 2026-12-18 · M2

## Context

The hub's only credential is a token it mints at start. A page reads it from `GET /token`, which
answers loopback peers only, and presents it in its `hello`. A browser on another device cannot get
it, so reaching the hub from a phone has meant a reverse proxy that authenticates on the hub's
behalf. The hub then cannot tell who is connected, and every request the proxy forwards arrives
from loopback, so `/token` gives the token to anyone the proxy lets through.

The architecture calls for "token, plus generic OIDC", with an allowlist for any hub that someone
other than its operator can reach.

## Decision

1. **The hub is a confidential OIDC client.** It uses the authorization code flow with PKCE (S256),
   reads the provider's endpoints from its discovery document, and authenticates to the token
   endpoint with `client_secret_basic`. It is configured with `--oidc-issuer`, `--oidc-client-id`,
   `--public-origin` and one or more `--oidc-allow`. The secret is read from
   `STIGMERGY_OIDC_CLIENT_SECRET` so it stays out of the process list. Giving some of these and not
   others is an error at start.
2. **The subject is read from the ID token, unsigned.** The token comes straight from the token
   endpoint over a connection the hub opened, which OpenID Connect Core 3.1.3.7 allows in place of
   checking the signature. The hub checks `iss`, `aud` (and `azp` when there are several audiences),
   `exp` and `nonce`. No JOSE dependency is needed for that.
3. **Access is an allowlist of `sub` values, and it is never empty.** Sign-in refuses to start with
   no allowed subject, so a hub is never open to everyone the provider knows. The list is checked on
   every use of a session, not only at sign-in.
4. **A sign-in is an HttpOnly, SameSite=Lax cookie** holding a random token. SQLite stores only its
   SHA-256 hash, the subject and an expiry (30 days). The cookie is `Secure` whenever the public
   origin is https, and an http public origin is refused unless it is loopback. A sign-in waiting
   on the provider (state, verifier, nonce, return path) is stored in SQLite as well, and its state
   must match a short-lived cookie scoped to the callback path, so a code can only finish a sign-in
   in the browser that started it. The return path must be a path on the hub, with no control
   characters, whitespace or backslashes.
5. **The cookie stands in for the token on the socket.** A WebSocket upgrade whose `Origin` is the
   public origin and whose cookie names a live session is authorised, and its `hello` needs no
   token. Any other upgrade still needs the token. Every message on a signed-in socket checks the
   sign-in again, so signing out, expiring or leaving the allowlist closes it at its next message.
6. **With sign-in on, `/token` never returns the token.** A reverse proxy on the hub's machine is a
   loopback peer, and one that rewrites `Host` and adds no forwarding headers looks local in every
   respect, so no rule over the request can tell it from a local page. A signed-in browser gets 204;
   anyone else gets 401 with the login address on the public origin, and the page goes there with
   `?next=<this page>`. Using the public origin keeps the state cookie on the host the provider
   returns to, whichever host the page was opened at. Without sign-in, `/token` behaves as before.
7. **Routes:** `GET /auth/login`, `GET /auth/callback` and `POST /auth/logout`. Logout requires the
   public origin as `Origin`. These routes do not exist when sign-in is not configured.

## Consequences

- Sign-in is off by default, so a fresh machine runs exactly as before: loopback, token, no
  configuration.
- With sign-in on, a browser on the hub's own machine signs in too, and lands on the public origin.
- TLS stays with the reverse proxy in front of the hub. The hub still binds loopback.
- A socket that has gone quiet stays open after its sign-in ends, until it next sends something.
- There is no sign-out control in the client yet; the route exists for one.
- Groups, email claims and "sign in with GitHub" are not supported. Each would be another way to
  fill the allowlist, not a different flow.
