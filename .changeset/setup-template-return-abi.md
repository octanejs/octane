---
'octane': patch
---

Fix a crash when a component calls a `(value) => @{ … }` render function that was declared in setup and can `return`, such as `if (!value) return null`. The call now returns its output, as the same function written inline as the prop already did. A `{() => @{ … }}` child that returns a non-null value now switches cleanly between that value and its template.
