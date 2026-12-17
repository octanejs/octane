---
'@octanejs/mcp-server': patch
---

`octane_engineering_plan` and the `build-octane-software` skill now tell application and library work to typecheck with `tsrx-tsc`, through the project's `typecheck` script when it runs `tsrx-tsc`. Plain `tsc` cannot read `.tsrx`: it reports `.tsrx` imports as missing modules and checks none of their types. Inside the Octane monorepo, every plan's validation commands now include a typecheck: `pnpm typecheck:files` with the changed paths when the full `pnpm typecheck` is not already listed. `octane_validate_plan` leaves out paths that no longer exist, which the script would reject.
