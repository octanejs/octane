---
'octane': patch
---

Keep the server HTML of a split `<Hydrate>` when one of its own components renders only another component, such as `function Panel() @{ <Card /> }` or a context provider around the content. The part was drawn again in the browser, so typed text and the click that woke it were lost.
