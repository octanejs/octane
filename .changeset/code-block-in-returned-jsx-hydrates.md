---
'octane': patch
---

A page now keeps its server HTML when it hydrates returned JSX with a `@{ … }` block in an element below a component, such as `<Box><section>@{ <p>{name}</p> }</section></Box>`. Before, the browser threw the HTML away and built it again.
