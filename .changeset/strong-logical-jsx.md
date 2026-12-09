---
'octane': minor
'@octanejs/cli': patch
'@octanejs/codemod': patch
'@octanejs/mcp-server': patch
---

Strong mode rejects `{cond && <JSX>}` in `.tsrx` template children (`OCTANE_STRONG_LOGICAL_JSX`) in favor of `@if` and attaches a deterministic `--fix` suggestion. Using `@if` routes conditional markup through compiled template branches and prevents falsy numbers like `0` or `NaN` from leaking as text. The React codemod also wraps unproven `&&` JSX guards in Strong migrations with `@{ const child = ...; <>{child}</> }` so numeric children, single evaluation, and TypeScript narrowing are preserved.
