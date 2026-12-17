---
'octane': patch
---

Keep a value a component builds up to date when its callback reads something setup writes afterwards. In a `"use strong"` module, `const value = { read: () => label }; label = props.label;` passed the first render's callback to a child for good, and so did `data.label = props.label`, a write through an alias or a helper, and a later `var`. A call such as `make(() => label)` had the same problem without `"use strong"`.
