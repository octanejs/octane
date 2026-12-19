---
'octane': patch
---

Handle a failed ping on a custom replica port as a lost owner connection.
Require fresh owner confirmation after a page freeze before using a local fallback.
Keep checking the connection if a subscriber throws during a synchronous reply.
