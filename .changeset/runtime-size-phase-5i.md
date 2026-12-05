---
'octane': patch
---

Propagate same-file `memo(...)` void-component, void-root, and warm-plan proofs in the `.tsrx` compiler so memoized void components emit `componentSlotVoid`, specialize void roots, and skip unused warm-plan registrations when their wrapped target cannot suspend.
