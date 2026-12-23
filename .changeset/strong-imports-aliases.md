---
'octane': minor
'@octanejs/cli': minor
'@octanejs/rspack-plugin': minor
---

`compiler.strongImports` now follows imports that an alias resolves to application
source, such as `@/format`. Vite, Rspack, and Rsbuild builds use the bundler's own
resolver, and `octane analyze` reads `paths` from `tsconfig.json`.
