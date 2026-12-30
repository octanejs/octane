---
'octane': patch
---

Fix universal `@try` blocks taking over another block's state. When a `@try` with different arms takes another one's place, it now starts fresh. Before, it could rethrow the first block's caught error although it has no `@catch`, or hold a transition open until its own promise resolved instead of showing `@pending`.
