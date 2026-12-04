---
'@octanejs/base-ui': patch
---

Make NumberField's root and input Strong-ready. Whether typing owns the input text is now state read through its getter, and the text is linked to the formatted value instead of being re-synced by a layout effect after every commit. The iOS input mode comes from an external store with a server snapshot, the paste caret restore runs when the text changes, and the hidden form input drops its no-op `suppressHydrationWarning`. `NumberField.ScrubArea` keeps its `flushSync` until Strong has a synchronous commit (octanejs/octane#3268). NumberField's contexts, data attributes, and utilities join the Strong declaration.
