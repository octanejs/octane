---
'octane': patch
---

Keep updating a component after `startTransition` and then `flushSync` update it and the `flushSync` update waits for data. Before, the component could ignore every later update.
