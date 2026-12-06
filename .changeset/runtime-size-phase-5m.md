---
'octane': patch
---

Hoist remaining optional capability flags above the minifier's constant-folding barrier, remove eager `focusEntry` coupling from non-keyed `childSlot` array reconciliation while gating keyed-list reorder branches inside `reconcileKeyed`, and break self-recursion in `promoteMemoAncestry` and `markerlessBranchRoots` so context-free and branch-free client bundles drop focus preservation, LIS reordering, subtree traversal, and branch retargeting cleanly.
