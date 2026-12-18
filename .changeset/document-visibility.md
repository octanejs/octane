---
'octane': minor
---

Add `useDocumentVisibility()` to `octane/dom`. Read `'visible'` or `'hidden'`
for the current document. The value is `null` on the server, during initial
hydration or when document visibility is unavailable.
