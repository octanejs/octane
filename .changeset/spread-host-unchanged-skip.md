---
'octane': patch
---

Skip the prop diff for a spread-bearing host whose resolved props match its
committed props.

A host with a JSX spread re-resolves its props whenever it renders, for example
when a keyed row receives a fresh row object. When every resolved key and value
is identical to the last commit, the commit now returns the committed props
instead of walking them again. The comparison reads the spread's current
values, so an in-place mutation of the spread object is still applied.
