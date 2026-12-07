---
'octane': patch
---

Reject `forget()` if closing a replica prevents it from sending the erase to
the shared owner or receiving the owner's reply. An erase already sent to the
owner may still take effect.
