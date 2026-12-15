---
'octane': patch
---

A `(value) => @{ … }` function passed as a component prop can now be called by that component. `<List row={(x) => @{ <li>{x}</li> }} />` used to throw `Cannot read properties of undefined (reading 'slots')` as soon as `List` called `props.row(x)`. The call now returns the function's JSX, like `(x) => <li>{x}</li>`, on the client, on the server and through hydration. A component that renders the prop instead of calling it keeps the compiled template, including Strong mode's cached literals such as `ref={[a, b]}`. A component that returns JSX and passes a nested `function body() @{ … }` as a prop no longer throws `body is not defined`.
