---
'octane': patch
---

`flushSync` no longer renders a transition in a `@try` that shows its `@pending` fallback. The transition keeps its own task, so an update before it can still replace what it would show, and `isPending` and `useFormStatus` stay pending until it renders.
