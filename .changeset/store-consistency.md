---
"octane": patch
---

Keep store reads consistent when a transition suspends or a reader mounts late. Replacing a pending promise can now reveal the newer value and its companion updates without waiting for the obsolete promise.
