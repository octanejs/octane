---
'octane': patch
---

Bound commit-timed layout snapshot feedback across components in the same root. A snapshot-only loop now reports the depth error inside `flushSync`, with a layout hint in development.
