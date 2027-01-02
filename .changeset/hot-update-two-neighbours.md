---
'octane': patch
---

Fix a hot update that failed with "The child can not be found in the parent." It happened with components of one file that stand side by side and have a single element each, if the one that stands later is defined first, or if one of them is on the page twice.
