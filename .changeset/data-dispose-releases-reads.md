---
'octane': patch
---

Stop a disposed replica's pending reads in the shared data owner.

Disposing a replica rejected its pending reads in the tab, but the owner kept
their requests running. A replica created afterwards on the same worker, such
as the same account signing back in, joined such a request and showed the
previous session's answer. The owner now lets go of every read a disposed
replica was waiting on, and aborts the request once no other replica waits on
it, so a later replica makes its own request. Reads another open tab still
waits on keep running and are shared as before.
