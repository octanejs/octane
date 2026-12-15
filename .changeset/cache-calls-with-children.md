---
'octane': patch
---

Skip re-rendering a component whose children have not changed. A pure wrapper such as `<SidePanel><Leaf title="side" /></SidePanel>` used to re-run on every parent render, because its children reached it as a fresh function. Production builds now cache that call the way they cache a call without children, so `SidePanel` and `Leaf` re-render only when a value the call or its children read changes.

The children must be provably pure: every component they name must already qualify for the same cache. Otherwise the call re-renders as before.
