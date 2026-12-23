---
'octane': minor
---

Replace a lost app-supplied connection with `replica.reconnect(next)`.
Pass a promise for a verified port bound to the same account. The replica
keeps confirmed values and resumes reads and feeds without replaying writes.
Use `onOwnerLost` to start replacement when Octane detects a failed heartbeat.
