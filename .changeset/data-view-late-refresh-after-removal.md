---
'octane': patch
---

In `octane/data`, a deleted record no longer returns to a view when a value read
before the deletion arrives after it. The value can be a refresh, the lists in
another write's reply, a value another tab loaded, or a server render's seed.
The view takes the rest of that value, then reloads once, in case the record was
added back.
