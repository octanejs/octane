---
'octane': patch
---

Split keyed list reconciliation (`reconcileKeyed`) behind the `KEYED_RECONCILER` driver with a compact positional `reconcileUnkeyed` fallback for unkeyed `childSlot` arrays; gate `mountItem`'s single-root/detached-root path and `updateSurvivor`/`deferSurvivor`'s `pure`/`lite` (`renderLiteListItem`) branches on `FOR_BLOCK_USED || MAP_SLOTS_USED`; and gate `ownListKey`, `singleDeoptKey`, `appendScopedDeoptKey`, `prepareDeoptList`, and `descNeedsBlocks` recursion in `runtime/deopt.ts` on active list/host/portal capabilities.
