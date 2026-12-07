---
'octane': patch
---

In `octane/data`, skip local reads cancelled before the transport starts. A replica still asks its owner for fresh data when it replaces a read.
