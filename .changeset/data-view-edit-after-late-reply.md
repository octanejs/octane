---
'octane': patch
---

`octane/data`: keep a confirmed edit in a view when another write's older reply arrives late.

A write's reply can bring views the server read before a second write changed one
of their records. If the first reply arrived last, the old record came back, a
record the second write added was dropped, and the view reported itself as
current. The store now compares when the reply's write was sent with when the
record was changed, and keeps the newer one. Where the late write's own
`invalidates` tags reach the view, the write may have changed that record too, so
the view asks the server once if the two disagree. Replies and values from other
tabs are ordered the same way.
