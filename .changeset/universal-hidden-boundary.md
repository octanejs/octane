---
'octane': patch
---

A transition in a universal root no longer waits for a panel that already shows its `@pending` fallback. It commits as soon as its own data is ready, and the panel's content appears when its data arrives, with the transition's updates. A transition still waits rather than hide content that is on screen.
