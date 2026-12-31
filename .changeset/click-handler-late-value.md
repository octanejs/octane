---
'octane': patch
---

Fix event handlers such as `onClick={() => save(text)}` that passed the value `text` had in the last render instead of its value at the click. This affected variables, props and parameters that are assigned again without a render, imported variables that their own module changes, and globals such as `location.href` or `document.title`.
