---
'octane': patch
---

A universal `@for` list whose rows are proven to render only from their item, index and closed-over values now keeps all of its rows without visiting them when its items and those values are unchanged, so a render of its component for unrelated state no longer costs a step per row.
