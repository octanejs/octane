---
'octane': patch
---

Keep Strong callback refs in an array attached when an unrelated render follows
a change to a captured ref's `current` value. Cleanup now reads the latest value
when the ref detaches instead of running early.
