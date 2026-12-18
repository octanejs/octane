---
'octane': minor
---

Use `createOwnerPort(account, port)` from `octane/data` to bind an
app-supplied port to an account before passing it to `createReplica`.
Pass the port directly or through a promise. It supplies the account for
both the handshake and any fallback owner. With `fence: 'explicit'`, a
rejected account can no longer set the build for later replicas.
