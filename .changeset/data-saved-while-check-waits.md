---
'octane': patch
---

Save a persisted view as stale while it still has to check what the server has. If it was closed, or the page was reloaded, before that check ran, the saved list came back as fresh and could keep missing a record.
