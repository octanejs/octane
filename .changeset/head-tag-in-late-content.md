---
'octane': patch
---

Fix pages that crashed when a component showed content with a `<title>`, `<meta>` or `<link>` later. It happened when the component put the content into a new element, such as `@if (open) { <section>{children}</section> }`.
