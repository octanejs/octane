---
'octane': patch
---

Speed up spread-bearing host commits and updates by using native object spread in `snapshotSpread`, fusing unchanged-host detection and raw-HTML/style scans into single passes without per-key `propertyIsEnumerable` or `lookupGetter` overhead on compiled snapshots, adding fast paths for validated `data-*` strings and string-to-string spread classes, and skipping `always` child-hole checks when `dangerouslySetInnerHTML` has never been active.
