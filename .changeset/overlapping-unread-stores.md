---
"octane": patch
---

Keep the first read of two stores consistent when a later update overlaps a suspended transition, even if it repeats the pending value.
