---
'octane': patch
---

Build a `<Hydrate>` inside another `<Hydrate>` in a `.tsx` file with Vite. `vite build` stopped with "Failed to detect the lang of …/Page.tsx?octane-hydrate=0.0", because Vite took the `.0` in the name of the inner part for a file extension. `.tsrx` files and the development server weren't affected.
