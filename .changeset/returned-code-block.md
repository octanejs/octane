---
'octane': patch
---

Build a `@{ … }` block that an arrow function with a body, a function expression, a method, `memo(…)` or a condition returns. It stopped with "Not implemented: JSXCodeBlock". Also fix a function declaration that returns `@{ <>Name: {label as string}</> }`, which threw "label is not defined" in the browser.
