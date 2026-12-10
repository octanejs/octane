---
'octane': minor
---

Remove the `useRead(handle, { suspend: false })` overload in `octane/data/octane` and `octane/data/react`. Import `useReadSnapshot` from the same binding for non-suspending reads. Drop `suspend` and keep any `fetch` option, for example `useReadSnapshot(handle, { fetch: canFetch })`. Passing an options object to `useRead` now throws. `useRead(handle)` still returns the live value and suspends while pending.
