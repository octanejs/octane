---
'octane': patch
---

Give a hook called inside a `.tsrx` template expression its own hook slot on the client, for example `<div ref={useCallback((el) => observe(el))} />`. A hook in an attribute, a text hole, a component prop or `key`, an `@if`, `@for`, `@switch` or `<Activity mode>` head, or a JSX ternary's test used to compile without a slot and threw "was called without a hook slot" on the first render. The server already slotted these sites.
