---
'octane': patch
---

Show the error of a failing `@pending` in the `@catch` beside it, and report it to `onCaughtError`. If the `@pending` failed in an effect, a ref or an update, the error went past that `@catch`: to the next one further out, or the whole page was removed. If it failed in its first render, the `@catch` showed the error, but nothing reported it. The same goes for the outermost `@try` of a hydrated page without markers, such as the document in a TanStack Start app with a `shellComponent`.
