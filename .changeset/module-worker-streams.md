---
'octane': minor
---

`module worker` generators now stream their values to the page. Calling a `function*` or `async function*` export returns an async iterator at once, so the page can `for await` over it. The worker runs the generator to its next `yield` only when the page asks for a value. `break`, `return()` and `throw()` reach the worker's generator and run its `finally` blocks, and aborting the call's signal stops it the same way. Yielded values are structured clones, `transfer` works on each, and pooled generators run on the pool. Editors and `octane-tsc` type such a call as an async iterator.
