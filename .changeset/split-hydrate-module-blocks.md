---
'octane': patch
---

Fix the build error "Cannot import from `server`" for a `<Hydrate>` whose content calls a function from a `module server`, `module worker` or `module sharedWorker` block in the same file.
