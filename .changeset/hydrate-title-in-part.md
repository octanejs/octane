---
'octane': patch
---

Keep the server HTML of a `<Hydrate>` whose children contain a `<title>`. The browser expected other markup than the server had written, so it threw the HTML away and rendered it again.
