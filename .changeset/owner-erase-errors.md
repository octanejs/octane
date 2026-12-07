---
'octane': patch
---

Reject a replica's `forget()` when the shared owner's storage refuses the
erase. Both the owner and the replica must be updated to report this failure.
