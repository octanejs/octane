---
'octane': patch
---

Reject a pending page callback when its worker call is aborted, including on the server. The worker can run its cleanup without waiting for the page, and late answers no longer transfer their buffers.
