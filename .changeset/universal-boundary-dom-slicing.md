---
'octane': minor
---

A universal root inside a DOM boundary, such as `@octanejs/three`'s `Canvas`, now renders its transition work as a DOM transition. Before, a `startTransition` or `useDeferredValue` update inside the root re-rendered the boundary urgently, so the whole scene rendered in the same microtask as the urgent commit before it. The work now waits for the DOM's transition task, so the urgent commit (a `useTransition` pending flag, for example) can paint first. The scene's render also shares the DOM's ~5 ms time slices, yielding to the browser between components and committing with the DOM render once it finishes. Urgent DOM work that reaches it first restarts it, and an error thrown in a later slice reaches the same DOM `@catch` it did before. A `Canvas` prop change or first mount still renders in one pass.
