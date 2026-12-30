---
'octane': patch
---

Fix "Too many re-renders" from a transition in hidden content that waits for data. It happened when the transition updated a component that sets its own state while rendering, inside a hidden `<Activity>` or behind a `@pending` fallback. If nothing caught the error, the whole page was removed. The transition now renders and shows with the rest of the content. A component that never settles still throws.
