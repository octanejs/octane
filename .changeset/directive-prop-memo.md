---
'octane': patch
---

Fix production crashes when a directive is passed as a component prop. `<List rows={@for (const x of xs; key x) { … }} />` threw `x is not defined`, and an `@if` that guards a value read it before checking the condition.
