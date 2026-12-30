---
'octane': patch
---

Keep the page when a part fails in a transition and its `@catch` shows something that loads data itself. Without a `@pending` further out, the whole root was removed, even if the failing part was in a hidden `<Activity>`. The old page now stays, with `isPending` set, until the fallback can show. If a fallback throws in a transition, the next `@catch` around it now gets the error. If that one's fallback throws too, `onUncaughtError` gets the later error, not the first one.
