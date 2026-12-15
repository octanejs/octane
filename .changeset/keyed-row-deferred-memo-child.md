---
'octane': patch
---

Remove a keyed `@for` row's DOM when the row is removed after its only child, a component, finished mounting in a later slice of a time-sliced render. The row used to keep a detached placeholder as its boundary, so removing it left the child's element in the list, and each later insert added another copy.
