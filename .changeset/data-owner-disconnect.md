---
'octane': minor
---

Call `owner.disconnect(port)` when a replica loses its port permanently. The
owner releases that replica's reads and feed subscriptions and keeps requests
that other replicas still use. If you implement `DataOwner` yourself, add the
`disconnect` method.
