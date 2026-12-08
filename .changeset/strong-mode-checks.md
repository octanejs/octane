---
'octane': minor
'@octanejs/aria': patch
'@octanejs/cli': patch
'@octanejs/mcp-server': patch
'@octanejs/remix-router': patch
'@octanejs/tanstack-router': patch
---

Add Strong mode compiler diagnostics for renderer-mismatched hook imports (`OCTANE_STRONG_WRONG_RENDERER_HOOK`), prop mutation during render (`OCTANE_STRONG_RENDER_PROP_MUTATION`), module-level variable writes during render (`OCTANE_STRONG_RENDER_MODULE_STATE_WRITE`), conditional or post-early-return hooks in React mode (`OCTANE_STRONG_REACT_HOOK_ORDER`), missing captured values in explicit `useMemo` dependency arrays (`OCTANE_STRONG_EXPLICIT_DEPENDENCIES`), component definitions created during render (`OCTANE_STRONG_NESTED_COMPONENT`), and JSX created inside a JavaScript `try/catch` during render (`OCTANE_STRONG_TRY_JSX`), update the CLI and MCP Strong diagnostic catalogs and migration skill, and align `@octanejs/remix-router` and `@octanejs/tanstack-router` Strong modules with the new checks.
