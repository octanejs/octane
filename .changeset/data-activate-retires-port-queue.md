---
'octane': patch
---

With `fence: 'explicit'`, `owner.activate(account)` now ends the current grant
as soon as it is called. Before, a read, write or feed that a connected port
had already delivered could still run before activation finished. If the host
had switched its transport to the next account first, that request went out
with the next account's credentials. The work is now dropped, and the
replica that sent it is retired.

An activation started from inside the app's `persist` callback or its cache
key no longer leaves the previous account's cache open for the next account's
replicas.
