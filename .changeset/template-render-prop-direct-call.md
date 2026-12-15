---
'octane': patch
---

A `(value) => @{ … }` function passed to a component prop can now be called by that component. `<List row={(x) => @{ <li>{x}</li> }} />` used to throw `Cannot read properties of undefined (reading 'slots')` as soon as `List` called `props.row(x)`. Such a function now returns its JSX, like `(x) => <li>{x}</li>`, on the client, on the server and through hydration. A component that renders the prop instead of calling it still works. For output a component only renders, pass the block itself, `content={@{ … }}`, which compiles to a template value.
