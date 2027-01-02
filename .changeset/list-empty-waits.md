---
'octane': patch
---

Fix the `@empty` part of a list staying on the page beside the list's rows. It
happened when that part had to wait for data the first time it was shown, such as
suggestions that load when a search finds nothing. Once the list had rows again,
the suggestions, or the elements around them, were not removed.
