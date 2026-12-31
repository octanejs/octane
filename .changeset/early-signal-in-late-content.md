---
'octane': patch
---

Show what the visitor typed when new content reads its signal first. If the input was still waiting in a `<Hydrate>`, a new list row could show the signal's old value until that `<Hydrate>` woke up.
