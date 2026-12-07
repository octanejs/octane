---
'octane': patch
---

Attribute `CompilerMemoRegion`, `JOURNAL_BAG` (binding bags, effects, and delegated event bundles), and disjoint sibling `@try`/`@catch` (`errorSlotSlot`) and `@try`/`@pending` (`trySlotSlot`) journal records to their owning `Block` so parent-owned `useTransition` paused-work reuse works across real compiled `.tsrx` parents with `useEffect`, dynamic event handlers, and sibling error/Suspense boundaries.
