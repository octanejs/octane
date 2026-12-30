---
'octane': patch
---

Give an error to the `@catch` around the part that failed. In a transition, or while a `@try` or a hidden `<Activity>` waited for data, the `@catch` around a part that was updated at the same time could take it. The page then lost its content, and without an outer `@catch` the error was never reported. A fallback with state now also shows after a transition that renders in several steps. A fallback inside a hidden `<Activity>` no longer shows on the visible page.
