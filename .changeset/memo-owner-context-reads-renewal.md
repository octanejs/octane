---
'octane': patch
---

Keep a rerendering memo owner's context reads instead of walking its skipped list rows.

A memo or armed component that rerendered used to clear the context reads its
subtree had recorded, so every pure-skipped list row was walked to restore
them. Returned JSX arms the component a Provider child renders, so changing one
row of a 1000-row `.map` under a Provider walked all 1000 rows. The owner now
keeps its reads while they are current, and rebuilds them from its live subtree
only when one is stale and not its own, so a Provider change still reaches every
consumer in the skipped rows.
