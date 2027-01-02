---
'octane': patch
---

Show clicks and other updates again while the `@catch` of a failed transition loads data.

If the `@try` also had a `@pending`, the page stayed as it was until that data was there, and `isPending` was already `false`. Now updates show at once, and `isPending` stays `true` until the `@catch` shows, as in React.
