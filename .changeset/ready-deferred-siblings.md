---
'octane': patch
---

When a transition mounts a component that suspends on the initial value of
`useDeferredValue`, Octane can now show the final content as soon as it is
ready without waiting for the initial content to load.
