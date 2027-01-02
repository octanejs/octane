---
'octane': patch
---

Show the right content when a component sets the state while the page renders.
If such a render prepared content for `{open ? <Panel /> : null}` and then took
it back, the content stayed on the page. In other places it was missing after
it had been taken back and shown again.
