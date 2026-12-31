---
'@octanejs/app-core': patch
---

Start pages in production when an app has a `<Hydrate independent>` but uses no signals. With the Vite plugin, no page of such an app reacted to clicks, and the console said "Streamed signals reached a client build that compiled none".
