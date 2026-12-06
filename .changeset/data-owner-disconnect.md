---
'octane': minor
---

Call `owner.disconnect(port)` when the host knows a replica has permanently lost its port. This releases the replica's reads and feed subscriptions, as does disposing the replica. The owner keeps work that other replicas need. It still processes writes, saves and sign-out requests it already received if they pass the usual account checks.
