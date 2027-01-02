---
'octane': patch
---

Fix list rows that stay on the page after they were removed, or show up in the
wrong place. It happened when a transition added a row whose component chooses
what it shows, such as `row.open ? <Details /> : <Summary />` or an `@if`, and
the transition was long enough to be split into slices.
