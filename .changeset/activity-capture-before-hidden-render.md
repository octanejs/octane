---
'octane': patch
---

Withhold a suspended hidden `<Activity>` subtree's insertion effects when that subtree holds the app's first effect hook. A sliced transition that suspended there used to run them before the content resolved.
