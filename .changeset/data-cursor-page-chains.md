---
'octane': patch
---

Keep `octane/data` cursor lists on one chain of pages. `loadMore()` joins a
page's retry instead of restarting it, and joins a refresh even from the
notification that starts it. When a replacement page fails and the page before
it then names another, the list follows the new cursor. A snapshot read before
the list has followed a new cursor no longer mixes the old pages with the new,
and a page whose entity selector throws during a refresh no longer leaves the
list refreshing forever.
