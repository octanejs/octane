---
'octane': patch
---

Run the layout effects and attach the refs of a `@catch` that shows because a ref or its cleanup threw in a `flushSync` update. They never ran, although the content was on the page.

Also report the error of an effect cleanup that fails because its content gets hidden, by a `@pending` further out or a hidden `<Activity>`. The `@catch` showed the error, but `onCaughtError` never got it.

In both cases, `act()` in tests could also give up with "scheduler did not stabilize".
