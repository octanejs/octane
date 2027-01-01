---
'octane': patch
---

Keep the newest text on screen when a load that was sent after a write reaches the server before it. A field that shows a record directly could lose a letter typed in quick succession. If a feed leaves out your own writes and then brings an event from before one of them, the store now loads that record and the open lists of its type again a second later. Before, the list kept the older row until something else loaded it.
