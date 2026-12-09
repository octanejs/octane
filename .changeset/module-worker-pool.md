---
'octane': minor
---

`module worker` exports can now run in parallel. Wrap an export in `pooled` from `octane/worker`, as in `export const resize = pooled((image) => …)`, and calls started together run on separate workers: the least busy one, or a new one while all are busy, up to one per spare core and at most four. Exports that are not pooled still run on one worker, where a block's module state exists once per page.
