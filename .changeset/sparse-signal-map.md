---
'octane': minor
---

Add `createSignalMap` to Signals for per-key writable signals and synchronous snapshots of defined entries. Membership follows writes, rollback, undo and redo. Empty entries are released after their last connected reader leaves, while existing handles continue to address the same key.
