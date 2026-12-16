---
"octane": patch
---

Release removed Suspense boundaries without waiting for a shared promise to settle. Other readers still retry when it resolves or rejects.
