---
'octane': patch
---

Keep the server HTML of a split `<Hydrate>` that is inside a `.map()`, a condition such as `{open && …}`, an array, a variable or JSX passed as a prop. Before this fix such a part was drawn again when it hydrated, so text typed into it was lost.
