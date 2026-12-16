---
"octane": patch
---

Keep state and store updates in the same transition consistent with visible server HTML while a Suspense boundary hydrates. A synchronous store update can show the matching boundary's fallback instead of leaving stale content visible.
