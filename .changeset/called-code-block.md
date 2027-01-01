---
'octane': patch
---

Let code call a `@{ … }` function in more places. These calls threw "Cannot read properties of undefined (reading 'slots')": `{price(total)}` when `price` comes from another file or only the inside of a `<Hydrate>` calls it, a function that's called at once, a method of an object literal, and `<List>{(row) => @{ … }}</List>` when `List` calls its child. Hooks in such a function also work when a component calls it as a render prop. A function from another file needs a name that starts with a lower-case letter.
