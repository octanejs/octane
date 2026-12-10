---
'octane': patch
---

Fix the universal renderer's in-process host mutation hooks (`driver.mutations`). After `commitStyleEntry` updated a bound style, the host record kept the old style, so a later render to an equal static value sent no update and the host kept the bound value. A style object rendered by two roots also shared that state, so the second root stopped receiving updates. The record's style now follows each style entry, and each root diffs against its own record. `resetAfterCommit()` now runs for direct mutations when a later step of the same flush fails, and the flush's own error is still the one reported. A write that a style-entry hook makes to a binding already read in that flush is no longer lost. `universal-core.ts` loses a byte-order mark and gets back the characters that #3471 garbled, including the em dash in the "scheduler did not stabilize" error.
