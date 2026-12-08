---
'octane': patch
---

Coalesce hidden `<Activity>` descendant re-hides on `RootRenderTransaction` instead of queueing one commit op per descendant render.

This removes redundant per-row commit ops and ensures newly inserted DOM under a
hidden `<Activity>` is still re-hidden if a later commit op stops the commit
loop early.
