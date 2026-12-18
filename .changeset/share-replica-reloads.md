---
'octane': patch
---

Share overlapping reloads of plain reads when the owner can tell that a
request started after the feed event or confirmed write that triggered them.
Reads that select entities and locally published values still reload separately.
