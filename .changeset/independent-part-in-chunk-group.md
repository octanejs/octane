---
'octane': patch
---

Warn if a Vite build puts the code of an independent `<Hydrate>` into a shared file, as a chunk group or `codeSplitting: false` can do, and say how to avoid it. If a server renders such a part, it never reacts in the browser.
