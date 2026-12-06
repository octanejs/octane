---
'octane': minor
---

`octane/router`: add the `batchLoaders` router option. It wraps each set of
loader starts (a navigation's, a preload's, a revalidation's) and must call
`start` once, synchronously, so `(start) => batchServerCalls(policy, start)`
sends their same-tick `module server` reads as one request. A call made after
an `await`, such as after `parentData()`, is not in the batch, and `defer`
values start right after it. A server router now ignores `singleFlight` and
runs a posted action itself, so the browser and the server can share one set
of router options.
