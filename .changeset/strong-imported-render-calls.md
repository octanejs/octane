---
'octane': minor
'@octanejs/app-core': minor
'@octanejs/cli': minor
'@octanejs/vite-plugin': minor
'@octanejs/rspack-plugin': minor
'@octanejs/rsbuild-plugin': minor
---

Add `compiler.strongImports`, which checks imported functions that a Strong
component or hook calls during render. A call that reaches a clock, randomness,
or a browser global in application source is reported at the call, with the line
it reaches. Packages stay trusted. It is off by default and does not change compiled
output.
