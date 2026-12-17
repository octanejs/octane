---
'octane': patch
---

In `octane/data` with a shared owner, a reader that subscribes with
`fetch: false` after a write is no longer shown a value from before that write
as current. This happened when another tab's older request answered, or another
tab offered an older server render. A value the write does not affect still
reaches the reader.
