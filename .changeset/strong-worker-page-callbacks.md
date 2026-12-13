---
'octane': patch
---

Avoid suggesting a worker move when a Strong module uses a page callback
synchronously, for example as a filter predicate or an `Array.from` mapper.
In a worker the callback returns a promise. Slow calls still warn, and the
warning can still suggest moving a separate part that reads only data.
