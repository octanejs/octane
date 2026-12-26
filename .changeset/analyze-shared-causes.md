---
'octane': patch
'@octanejs/cli': patch
---

`octane analyze` lists the calls that reach the same line of another module under that line, instead of repeating the error for each call. With `compiler.strongImports`, those diagnostics also carry a `cause` with the line they reach.
