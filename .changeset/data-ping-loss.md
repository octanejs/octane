---
'octane': patch
---

Handle a failed ping on a custom replica port as a lost owner connection.
Keep checking the connection if a subscriber throws during a synchronous reply.
