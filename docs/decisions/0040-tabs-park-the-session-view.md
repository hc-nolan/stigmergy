# 0040. Tabs park the session view, and only the tab in front is followed

Status: accepted · 2026-12-14

## Context

The client showed one session at a time. Switching rebuilt the view, so the transcript's scroll
position, the composer's draft and anything typed into a card were lost, and a return followed the
session from the tail page's cursor again.

The design keeps v0.1's tabs, now as parked component state: a session the operator is not looking
at keeps what it had, and coming back to it must not read its history again (G1).

## Decision

- The client's store keeps the open tabs in order (`tabs`, at most `TABS_MAX` = 4) and which one is
  in front (`opened`), next to the one transcript per session it already held.
- The page mounts one `SessionPane` per tab, keyed by session id, and parks the ones not in front
  with `visibility: hidden` and `inert` in the same box. The DOM stays laid out, so the transcript's
  scroll offset is kept without saving and restoring it, and the composer and cards keep their own
  state because their components are never destroyed.
- Only the tab in front is followed. Opening another sends `unfollow` for the previous tab, so a
  session nobody is looking at can still go unread (ADR 0029). The next `follow` starts after the
  newest `seq` this client holds, not after the tail page's cursor, so the hub sends only what
  landed while the tab was parked.
- A `read` flag on the transcript records that its newest page has been read once. An empty session
  is not asked for its page again on return.
- `park()` stops showing the session in front without closing its tab (the phone's way back to the
  list). `closeTab` unfollows the tab if it is in front and falls back to the newest tab left.

## Consequences

- Up to four session views stay mounted; a fifth open drops the oldest tab's state.
- A parked tab does not receive live events until it is switched back to; the follow catches it up
  from the log on return, in `seq` order.
- The hub still sees every open tab's session as watched only while that tab is in front, so unread
  and idle-close keep their meaning.
