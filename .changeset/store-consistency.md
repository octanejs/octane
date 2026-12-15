---
"octane": patch
---

Keep late store reads consistent with visible state while transitions suspend. Queued action results and their store writes now appear together, and synchronous replacements retry held readers before returning.
