---
'octane': patch
---

Show the `@catch` fallback of a `@try` with its own `@pending` after a transition failed, also if the fallback loads data and doesn't render at once. The `@pending` showed instead, and when the data was there, it stayed, or the old content came back and the update was lost. If a transition fails after its first step, its error now always goes to the `@catch` around the part that failed. It could go to the wrong one, or to none.
