---
'octane': minor
---

`module worker` calls can take callbacks. A function the page passes as an argument stays on the page, and the worker gets a function that calls it back there and returns a promise of its result, so a worker can `await keep(row)`. The page's function may return its result or a promise of it, and a throw rejects in the worker. Arguments and results are structured clones. A callback works while its call runs, rejects once the call has returned or the page has aborted it, and runs in-process during server rendering. A function inside an object or array still cannot be copied.
