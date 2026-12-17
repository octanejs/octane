---
'@octanejs/mcp-server': patch
---

`octane_engineering_plan` and the `build-octane-software` skill now tell application and library work to typecheck with the project's `typecheck` script, which runs `tsrx-tsc`. Plain `tsc` cannot read `.tsrx`: it reports `.tsrx` imports as missing modules and checks none of their types.
