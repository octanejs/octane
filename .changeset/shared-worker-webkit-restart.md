---
'octane': patch
---

Fail a `module sharedWorker` call rather than leave it waiting when WebKit stops the worker while a tab connects and starts the worker's code again on that tab's port. The copy it starts never had the tab's calls, so it no longer names the lock the tab watches.
