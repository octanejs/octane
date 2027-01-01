---
'octane': patch
---

Keep the server HTML of a split `<Hydrate>` with an `@if`, `@for`, `@switch`, `@try`, `@{ … }`, `<Activity>` or head tag inside, when it stands in a returned fragment or in another component's children. Before this fix the browser built the whole page again when it loaded, so text typed into it was lost.
