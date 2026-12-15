---
'octane': patch
---

Write the `octane/data` worker's source map for the code in its one file. Under `build.sourcemap: true` or `'hidden'`, a Vite build could write `_octane/data-worker.js.map` for the worker's code before it was bundled into one file, so its errors pointed at the wrong source, or write no map at all though the worker named one. The worker also follows an output's own `sourcemap` option when it overrides `build.sourcemap`.
