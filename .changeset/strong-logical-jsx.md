---
'octane': minor
'@octanejs/cli': patch
'@octanejs/mcp-server': patch
---

Strong mode rejects `{cond && <JSX>}` in `.tsrx` template children (`OCTANE_STRONG_LOGICAL_JSX`) in favor of `@if` and attaches a deterministic `--fix` suggestion. Using `@if` routes conditional markup through compiled template branches and prevents falsy numbers like `0` or `NaN` from leaking as text.
