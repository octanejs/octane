---
'octane': minor
---

Read the verified sign-in with `call[accountGrant]` using the symbol from
`octane/data/server`. Stop pending work when the owner sees a newer sign-in,
and preserve cache cleanup if an abort handler closes the replica.
