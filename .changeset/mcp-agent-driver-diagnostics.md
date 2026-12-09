---
'octane': minor
'@octanejs/mcp-server': minor
---

Extend the MCP agent driver (`@octanejs/mcp-server`) and runtime devtools hook (`octane/agent`, `__OCTANE_DEVTOOLS__`) with:

- `.tsrx` source locations (`file:line` and owning components) in `octane_app_tree` (via `sourceFor`).
- Active signal keys, kinds (`signal$`, `derived$`, `query$`), status, and values in `octane_app_state` (via `__OCTANE_DEVTOOLS__.getSignals()`).
- Per-component render count deltas and DOM mutation counts since the last call via `octane_app_perf` (reading from `__OCTANE_PROFILER__`).
- Structured hydration mismatch reports (`kind`, `component`, `expected`, `actual`, `source`, `message`) via `octane_app_hydration` (reading from `__OCTANE_DEVTOOLS__.getHydrationMismatches()`).
