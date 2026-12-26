---
'octane': minor
'@octanejs/cli': patch
'@octanejs/stylex': patch
---

`compiler.strongImports` now also reports in editors, `tsrx-tsc`, and TypeScript 7 with
`@tsrx/content-mapper`. When `octane.config.ts` sets `strongImports: true`, they check
imported calls in `.tsrx` files and apply `strong: true`, including its JSX types, to
modules without a `"use strong"` directive. Write both settings as literal values. Other
projects see no change.
