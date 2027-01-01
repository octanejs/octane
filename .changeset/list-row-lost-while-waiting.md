---
'octane': patch
---

Keep a new list row when the row after it waits for data. If two rows were added
together and the second one had to load something, the first one was missing from
the page, also after the data had arrived. This happened in `@for` lists inside
`<Suspense>` or `@pending` whose rows are one component without hooks that
chooses what it shows.
