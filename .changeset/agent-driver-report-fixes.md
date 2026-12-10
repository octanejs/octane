---
'octane': patch
'@octanejs/mcp-server': patch
---

Fix three reports of the MCP agent driver. `octane_app_hydration` now names the component that rendered a mismatch. Before, it named the dev HMR wrapper (`wrapper`) of an exported component, the parent of a hookless child, or a generated body such as `__then$3` for a mismatch inside `@if`, `@try` or `<Suspense>`, and an attribute or markup mismatch had no `source`. `octane_app_state` reports a `derived$` or `query$` whose inputs changed since it last ran as `stale`, where it showed the old value as `ready`. `octane_app_tree` puts its source locations in a second YAML document with quoted entries, so the whole output parses as YAML. The devtools hook's `sourceFor()` no longer throws when a component's `displayName` getter throws; that component is named `Unknown`.
