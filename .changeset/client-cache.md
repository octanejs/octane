---
'octane': minor
---

Add `cache(fn)` to share client requests across transition preloads, renders
and Suspense retries. `cacheSignal()` returns `null`. The server wrapper
passes calls through without caching them.

A synchronous `startTransition` in a submit handler now leaves
`useFormStatus().pending` unchanged when it schedules no update.
This also applies to forms that never call `cache()`.
