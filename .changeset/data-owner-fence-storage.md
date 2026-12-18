---
'octane': minor
---

Pass `fenceStorage: createMemoryFenceStorage()` to a fenced data owner to
manage accounts in a single host without IndexedDB or BroadcastChannel.
Hosts can also supply their own `FenceStorage`. Browser defaults stay the same.
