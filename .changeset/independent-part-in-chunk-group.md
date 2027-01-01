---
'octane': patch
---

Stop a Vite build if a chunk group or `codeSplitting: false` puts the code of an independent `<Hydrate>` into a shared file, and say how to avoid it. Until now the build worked, but the part never started in the browser.
