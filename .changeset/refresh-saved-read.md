---
'octane': patch
---

When an explicit refresh first restores a saved read, fetch the live value and
wait for the reply even if the read has no subscribers.
