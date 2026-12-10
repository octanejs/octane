---
'octane': patch
---

Add optional in-process host-binding mutation hooks (`driver.mutations`) and `capabilities.mutableBatches` to the universal renderer core, alongside incremental `StyleBindingSource` caching and epoch-based `flushHostBindingUpdates` deduplication. Local codec-free drivers without a commit transport can apply bound text, prop, and single-key style updates directly without allocating or freezing transient command batches, while falling back cleanly to `prepareBatch` for unhandled updates.
