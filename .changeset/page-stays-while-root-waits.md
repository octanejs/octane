---
'@octanejs/tanstack-router': patch
---

Keep a page from the server while something in the root route waits, as React's router does. A search in the header of a TanStack Start app, for example, left the whole page blank while it loaded, reset its state and never showed its result. If the header waited on the server already, the page stayed blank.

With a `shellComponent`, the root route's `pendingComponent` now shows inside the shell. A root route that renders the document itself keeps its content while its loader or `beforeLoad` runs, for the same address or a new one, and can be used meanwhile.
