---
'octane': patch
---

Fix two cases where an interrupted time-sliced transition misbehaved.

- A universal root inside a DOM boundary, such as `@octanejs/three`'s `Canvas`, no longer renders its scene over and over while a DOM sibling in the same transition is suspended. The scene's transition now waits with that DOM transition and renders once the sibling's promise settles.
- A catch-only `@try` that catches an error thrown during a time-sliced transition now also drops the work that render had deferred inside it. Before, that work ran later outside the `@try`. An error it threw, such as one from a later slice of a `Canvas` scene, went to the root's uncaught-error handler and unmounted the app instead of showing the `@catch`.
