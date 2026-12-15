---
'octane': patch
---

Fix hydration of a `(value) => @{ … }` render function that can `return`, such as `if (!value) return null`, when a component calls it directly. The server now returns the same value the client's call returns, so hydration adopts the server's nodes instead of silently rebuilding them, and the output renders where the component places it, inside any provider around that spot.
