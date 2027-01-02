---
'octane': patch
---

Keep the state of the parts around one that fails in a transition if their `@pending` already shows, and show the error.

If the `@catch` of an outer `@try` had to load data, the content started again from the beginning once that data was there, without the error.
