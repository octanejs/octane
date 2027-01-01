---
'octane': patch
---

Keep the newest text on screen when a load that was sent after a write reaches the server before it. A field that shows a record directly could lose a letter typed in quick succession. If a feed's event for a record you've just written may be older than your write, the store now loads the record again a second later, so a list no longer keeps the older row for good.
