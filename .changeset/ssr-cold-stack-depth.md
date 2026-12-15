---
'octane': patch
---

Server rendering nests about twice as deep before the call stack runs out. A fresh Node process with the default stack used to overflow at about 1,000 nested components that return their child, and at about 500 that render it from an `@if` arm, an `@for` row or `createElement`. Each nesting level now keeps fewer and smaller stack frames, so those trees reach past 2,000, 1,000, 850 and 1,000 levels respectively.

A render that still overflows now fails with a `RangeError` that names the nesting depth it reached and keeps the engine's error as its `cause`. Previously it failed with a bare "Maximum call stack size exceeded". React resumes such a subtree in a fresh task and Octane does not, as `docs/differences-from-react.md` now documents.
