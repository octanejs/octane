---
'octane': patch
---

Strong mode now recognizes aliases of platform schedulers such as `setTimeout` when checking for stale state updates and side effects in updaters and reducers. It checks deferred callbacks passed through literal array spreads and no longer treats extra timer arguments as callbacks.
