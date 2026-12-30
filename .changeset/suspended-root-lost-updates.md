---
'octane': patch
---

Fix lost updates next to a component that waits for data without a `@try` around it. The other updates of the same render stayed off the page, and some of them never came back: neither when the data arrived nor when the component no longer needed it. They show now.
