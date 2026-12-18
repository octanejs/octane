---
"octane": patch
---

Keep effect, Effect Event, imperative-handle and layout-measurement callbacks out of server bundles again, in components and in custom hooks written in plain `.ts` and `.js` modules alike. The server never calls them, so a module they import, such as a Node-only CommonJS package that cannot load in a Cloudflare Worker, no longer ships with the server build. Using these hooks inside `cache()` still throws during server rendering.
