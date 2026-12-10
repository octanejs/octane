---
'octane': patch
---

Point the CommonJS build's relative dynamic `import()` calls at the `.cjs` modules it emits. `dist/cjs/runtime.server.cjs` imported `./server/streamed-signals.js`, which the CommonJS tree does not have, so a server render given `streamedSignals` through `require('octane/server')` failed with `ERR_MODULE_NOT_FOUND`, and esbuild and rspack could not bundle a `require()` of `octane/server` or `octane/data/octane/server`. The published-package check now resolves the CommonJS tree's imports too, so a missing module there fails the build.
