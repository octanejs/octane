---
'octane': patch
---

Reading a signal directly in the children of a context provider or an inline `<Hydrate>` no longer runs out of stack in returned JSX, as in `<Theme value={name}>{total$.get()}</Theme>`.
