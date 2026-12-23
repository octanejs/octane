---
'octane': minor
---

Report `replica_live` through a replica’s internal `onDataEvent` callback on remote
admission and each accepted heartbeat reply. Callers counting local fallback
requests should check for `owner_local_requested`.
