---
'octane': minor
'@octanejs/cli': patch
'@octanejs/mcp-server': patch
---

Strong mode rejects a static `id` on an element that every row of an `@for` renders (`OCTANE_STRONG_FOR_STATIC_ID`). Such a list puts duplicate IDs in the document, and a label or ARIA attribute that points at one finds only the first row. Call `useId()` in the row, or derive the ID from the row's key.

Strong mode also checks code in an `@for` row that depends on the item, such as `{item ? ref.current : null}`. It treated the item as always `undefined` and skipped that code.
