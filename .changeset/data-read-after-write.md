---
'octane': patch
---

Show a tab its own write in the first read it makes after that write succeeds.

With a shared data owner, equal reads in flight share one request. A tab that
saved a write and then loaded a read for the first time could join a request
another tab had started before the write, and show the old value as current.
Once a write is confirmed, or an uncertain one is settled as applied, the owner
now starts a new request for the next tab that asks. Tabs already waiting keep
the request they joined.
