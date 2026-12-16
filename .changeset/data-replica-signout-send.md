---
'octane': patch
---

A shared-worker replica now finishes signing out and shutting down when its port
fails. `retire()` and `dispose()` end the tab even if a final save, the sign-out,
the disconnect or closing the port throws, then rethrow the error, so a queued
edit is never sent afterwards. The tab that signs out rejects its pending writes
with `DataRetiredError` at once instead of waiting on a worker that may be gone.
It stops asking for the sign-out once the owner confirms it, even during the
request, and keeps asking after a request fails. A write whose send to the
worker throws rejects as uncertain and is never sent again.
