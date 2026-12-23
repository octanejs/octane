---
'octane': minor
'@octanejs/app-core': patch
'@octanejs/rspack-plugin': patch
---

`compiler.strongImports` now follows functions passed to imported helpers and hooks, and
reports a problem in the function itself when they run it during render or in an effect.
It also reports state and props an imported helper mutates, and a listener, timer, or
observer that an effect acquires through an imported helper and never releases.
