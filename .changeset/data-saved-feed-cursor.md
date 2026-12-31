---
'octane': patch
---

With `persist`, a shared worker and a feed whose source sends cursors, a tab that starts listening later no longer keeps old data. It could resume from a cursor another tab had saved after this tab loaded its reads, and never saw the changes in between, even with `refreshOnConnect`. It now reloads the reads the feed covers whose values are older than that cursor.
