---
'octane': patch
---

Show the right content when a component sets the state while the page renders
and that gives an element a list for its children for the first time. If such a
render took the list back, its rows stayed on the page. If it changed the list,
the page could fail with "Cannot read properties of null". If the content failed
after that, its error boundary didn't show the fallback.
