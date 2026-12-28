---
'octane': patch
---

In universal renderers, keep a component up to date when an `@if`, `@switch`, `@for` or `@try` body reads a store or signal and a transition finishes rendering that body in a later task. The component used to miss every later change. Writing a store or signal during that part of the render now throws, as it already did when the transition rendered in one task.
