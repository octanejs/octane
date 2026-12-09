---
'octane': patch
---

Universal renderers now render a suspended transition's retry in a later host
task once its data settles, as they already render transition work, instead of
on the microtask. `flushUniversalSync` and `act` still render a waiting retry at
once. An urgent Suspense reveal keeps the microtask, including one a transition
retry carries.
