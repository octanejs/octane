---
'octane': patch
---

Keep the stale marks of every open tab when tabs save to the same storage without a shared worker. The last tab to save erased the others' marks, and an old value could then show as up to date after a restart. `store.forget()` now also deletes the read's own mark, which holds its name and input.
