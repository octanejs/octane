---
'octane': patch
---

A handler inside a directive arm now reads a component local's current value
when another function writes it, or when setup declares it after the arm. This
covers `@if`/`@else`, `@switch`, `@try`, `@for` rows and `@empty`, Activity,
`.map` rows, and callback-owned arms. Before, these handlers read the value the
local had when the arm rendered. The same applies to closures passed to an
auto-memoized child and to a Strong keyed `Fragment`.
