---
'octane': patch
---

Group refreshes behind a read already in progress so each caller waits for a request sent after its call. Reads can opt into ordered feed markers to keep delayed events from undoing newer snapshots.
