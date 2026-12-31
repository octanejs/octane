---
'octane': patch
---

Fix lists that failed with "row is not defined". It happened in `@for` and `.map()` rows with a function that assigns a variable of the component, such as `onDragStart={() => { dragged = row; }}`, or reads one that is assigned later. If such a row had an `@if`, `@for`, `@switch` or ternary that reads `row`, the page failed while rendering. Handlers with several statements failed on click. If the module declared or imported a `row` too, the row used that one. If the list was in a `@try`, its `@catch` content appeared. In a split `<Hydrate>`, a function in the row that uses a prop was enough.
