---
'octane': patch
---

Reading a signal directly in the children of a context provider or an inline `<Hydrate>` no longer runs out of stack in returned JSX, as in `<Theme value={name}>{total$.get()}</Theme>`. A component that hands its own children to the provider around it, so that only they are shown, can read signals in them too.
