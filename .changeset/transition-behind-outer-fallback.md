---
'octane': patch
---

Keep a transition that changes something behind a fallback. When an outer `@try` showed its `@pending` block and a transition loaded data for an inner `@try`, that update could get lost, so the old content came back, or `isPending` stayed `true` for good. With `setTransitionFallbackTimeout`, such a page could also render again after every timeout and never show its fallback.
