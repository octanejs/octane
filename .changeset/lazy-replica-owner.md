---
'octane': minor
---

Move `createReplica`'s `transport` and `listen` options into `fallbackOwner: () => createDataOwner({ transport, listen })`. Pass `account` up front for fenced owners. Both worker and local owners check it before queued work runs. A denied handshake retires the replica without falling back.
