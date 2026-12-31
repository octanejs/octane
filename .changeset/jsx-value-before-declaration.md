---
'octane': patch
---

JSX can read a `let` that is declared further down and changes later, for example in a list that is built before it. That threw "Cannot access … before initialization". The element now reads the variable when it renders, as it already does for a `const`.
