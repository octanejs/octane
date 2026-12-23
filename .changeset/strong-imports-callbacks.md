---
'octane': minor
'@octanejs/app-core': patch
'@octanejs/rspack-plugin': patch
---

`compiler.strongImports` now checks imported functions passed as callbacks that run
during render, such as `items.map(format)`, `useMemo` factories, and state updaters.
It also checks what an imported custom hook returns: a setter, state getter, Effect
Event, or updating function keeps the rules it has when the hook is in the same module.
