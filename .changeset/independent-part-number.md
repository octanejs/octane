---
'octane': patch
---

Start each `<Hydrate independent>` with its own code in a Vite production build. In a file with eleven or more `<Hydrate>` blocks, the second one could get the code and CSS of the eleventh or a later one. The page then showed the wrong content, without an error.
