---
'octane': patch
---

In universal renderers, keep a component up to date when an `@if`, `@switch`, `@for` or `@try` body reads a store or signal and a transition finishes rendering that body in a later task. The component used to miss every later change. Writing a store or signal during that part of the render now throws, as it already did when the transition rendered in one task.

Also keep a `memo` component subscribed to the stores and signals it reads when an update around it leaves its props equal. A transition, such as a write to another store, used to end those subscriptions.
