---
'octane': patch
---

Release WebSocket and pub/sub feed abort listeners when their iterators end,
including when connection setup fails. Skip connections whose signal is already
aborted.
