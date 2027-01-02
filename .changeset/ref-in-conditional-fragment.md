---
'octane': patch
---

Render a page with a `ref` on an element in a fragment inside a condition: `<label>{open ? <>{long ? <textarea ref={box} /> : <input />}</> : null}</label>` in an `@{ … }` body, or in the returned JSX of a component without hooks. The whole page failed at its first render with "Cannot read properties of undefined (reading 'disposed')".
