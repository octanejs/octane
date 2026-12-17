---
'octane': minor
---

Use `createOwnerPort(account, port)` from `octane/data` to bind an
app-supplied port to an account before passing it to `createReplica`.
The replica queues work until the owner replies and retires if the
connection times out before confirmation.
With `fence: 'explicit'`, the owner checks the account before comparing
builds, so a rejected account's queued requests cannot run locally.
