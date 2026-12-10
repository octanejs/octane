---
'octane': minor
---

Add `useReadSnapshot(handle)` to the Octane and React Data bindings for live, non-suspending reads. Replace the deprecated `useRead(handle, { suspend: false })` overload with `useReadSnapshot(handle)` and keep any `fetch` option. `useRead(handle)` still returns the live value and suspends while pending.
