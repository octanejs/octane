---
'octane': patch
---

Report an unsupported nested Valdi component when a statically known local factory returns the component used in a JSX tag or a named export, including through an optional call. Ordinary JSX helpers and factories returning registered module-level components are still supported. A `var` that redeclares a JSX helper inside a function body is now rejected like any other reassignment.
