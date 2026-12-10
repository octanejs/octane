---
'octane': patch
---

Fix a transition that suspends in a later time slice with no Suspense or `@try` boundary above it. If a component rendered past the 5 ms slice budget and a later sibling then called `use()` on a pending promise, the root kept its committed screen and retried once the data resolved. That retry rendered the committed state, so the transition's update, and any transition held with it, never committed, and `isPending` stayed `true`. An update to the holding component did not bring it back either. Such a transition now commits once its data resolves, as one that suspends in its first slice already did.
