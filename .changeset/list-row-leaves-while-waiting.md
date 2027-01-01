---
'octane': patch
---

Let a list row leave while the row before it waits for data. If a row had just
started to load, for example after a click on "Show price", and the next row was
then removed, Octane threw "The child can not be found in the parent." and showed
hidden rows next to the `<Suspense>` fallback. Lists from `.map()` were affected,
and `@for` lists whose rows are one component.
