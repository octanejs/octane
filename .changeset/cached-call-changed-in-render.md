---
'octane': patch
---

Stop caching a value that the render computing it then changes. `const rows = build(props.items); rows.push('extra');` reused the first render's array, so every later render added another `'extra'`. It happened with and without `"use strong"`, in development and production. The same applied to sorting the value, writing or deleting a property, passing it to a helper whose result is unused, changing one of its parts in a loop, and changing it through an alias. A change made in an event handler or an effect still keeps the cached value.
